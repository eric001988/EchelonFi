package controller

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"echelonfi/internal/model/pg"
)

const (
	telegramMaxMessageLen = 4000
	defaultWebhookTimeout = 5 * time.Second
)

var (
	alertJWTPattern = regexp.MustCompile(`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`)
	alertAESPattern = regexp.MustCompile(`aes256gcm:[^\s"']+`)
	alertHexPattern = regexp.MustCompile(`(?i)\b0x[0-9a-f]{64}\b`)
)

// AlertDedupStore 抽象告警防风暴冷却窗口（由 valkey.Client 直接实现）。
type AlertDedupStore interface {
	AllowAlertDedup(ctx context.Context, dedupKey string, cooldown time.Duration) (bool, error)
}

// AlertEventStore 抽象告警账本持久化接口（由 pg.Store 直接实现）。
type AlertEventStore interface {
	UpsertAlertEvent(ctx context.Context, arg pg.UpsertAlertEventParams) (pg.OpsAlertEvent, error)
	BumpAlertEvent(ctx context.Context, dedupKey string, suppressed bool) (pg.OpsAlertEvent, error)
	ResolveAlertEvent(ctx context.Context, dedupKey string) (pg.OpsAlertEvent, error)
}

// AlertPayload 描述一次告警发送输入。
type AlertPayload struct {
	DedupKey      string
	Severity      string // P0 / P1 / P2 / P3
	SourceService string
	Category      string
	Title         string
	Summary       string
	TraceID       string
	Labels        map[string]string
}

// AlerterConfig 配置 Telegram 与飞书脱敏 Webhook 告警器。
type AlerterConfig struct {
	TelegramBotToken string
	TelegramChatID   string
	TelegramAPIBase  string // 默认 https://api.telegram.org
	FeishuWebhookURL string
	FeishuSecret     string
	HTTPClient       *http.Client
	Dedup            AlertDedupStore
	Events           AlertEventStore
	Logger           *slog.Logger
	Now              func() time.Time
}

// Alerter 提供防风暴去重（Valkey + PG 双保险）的 Telegram / 飞书脱敏 Webhook 发送器。
type Alerter struct {
	cfg AlerterConfig
}

// NewAlerter 创建告警发送器。
func NewAlerter(cfg AlerterConfig) *Alerter {
	if cfg.TelegramAPIBase == "" {
		cfg.TelegramAPIBase = "https://api.telegram.org"
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: defaultWebhookTimeout}
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Alerter{cfg: cfg}
}

// Fire 触发告警：执行强制脱敏 -> Valkey 冷却防风暴 -> PG 账本记账 -> 异步/受控超时投递 Webhook。
// 返回 sent=true 表示本次真正发送了外呼通知，sent=false 表示命中冷却抑制窗口。
func (a *Alerter) Fire(ctx context.Context, p AlertPayload) (sent bool, event pg.OpsAlertEvent, err error) {
	severity := normalizeSeverity(p.Severity)
	cleanTitle := sanitizeAlertText(p.Title)
	cleanSummary := sanitizeAlertText(p.Summary)
	dedupKey := strings.TrimSpace(p.DedupKey)
	if dedupKey == "" {
		dedupKey = fmt.Sprintf("%s:%s:%s", p.Category, p.SourceService, cleanTitle)
	}

	cooldown := severityCooldown(severity)
	allowed := true
	if a.cfg.Dedup != nil {
		var dedupErr error
		allowed, dedupErr = a.cfg.Dedup.AllowAlertDedup(ctx, dedupKey, cooldown)
		if dedupErr != nil {
			a.cfg.Logger.Warn("alert dedup unavailable, proceeding without suppression",
				slog.String("dedup_key", dedupKey),
				slog.String("error", dedupErr.Error()),
			)
			allowed = true
		}
	}

	if a.cfg.Events != nil {
		labelsJSON, marshalErr := json.Marshal(p.Labels)
		if marshalErr != nil {
			labelsJSON = []byte("{}")
		}
		if allowed {
			ev, upErr := a.cfg.Events.UpsertAlertEvent(ctx, pg.UpsertAlertEventParams{
				DedupKey:      dedupKey,
				Severity:      severity,
				SourceService: p.SourceService,
				Category:      p.Category,
				Title:         cleanTitle,
				Summary:       cleanSummary,
				LabelsJSON:    labelsJSON,
			})
			if upErr != nil {
				a.cfg.Logger.Warn("upsert alert event failed", slog.String("error", upErr.Error()))
			} else {
				event = ev
			}
		} else {
			ev, bumpErr := a.cfg.Events.BumpAlertEvent(ctx, dedupKey, true)
			if bumpErr != nil {
				a.cfg.Logger.Warn("bump alert event failed", slog.String("error", bumpErr.Error()))
			} else {
				event = ev
			}
		}
	}

	if !allowed {
		return false, event, nil
	}

	// 仅在非冷却窗口时投递 Webhook，避免雪崩被 Telegram/飞书 429 封禁。
	var sendErrs []error
	nowUTC := a.cfg.Now().UTC()
	if a.cfg.TelegramBotToken != "" && a.cfg.TelegramChatID != "" && severity != "P3" {
		if tgErr := a.sendTelegram(ctx, severity, p.SourceService, cleanTitle, cleanSummary, dedupKey, p.TraceID, event, nowUTC); tgErr != nil {
			sendErrs = append(sendErrs, tgErr)
		}
	}
	if a.cfg.FeishuWebhookURL != "" {
		if fsErr := a.sendFeishu(ctx, severity, p.SourceService, cleanTitle, cleanSummary, dedupKey, p.TraceID, event, nowUTC); fsErr != nil {
			sendErrs = append(sendErrs, fsErr)
		}
	}
	if len(sendErrs) > 0 {
		for _, se := range sendErrs {
			a.cfg.Logger.Warn("webhook alert delivery failed", slog.String("dedup_key", dedupKey), slog.String("error", se.Error()))
		}
		return true, event, sendErrs[0]
	}
	return true, event, nil
}

func (a *Alerter) sendTelegram(
	ctx context.Context,
	severity, source, title, summary, dedupKey, traceID string,
	event pg.OpsAlertEvent,
	nowUTC time.Time,
) error {
	text := fmt.Sprintf(
		"<b>[%s] %s</b>\nService: <code>%s</code>\nDedupKey: <code>%s</code>\nCount: %d (suppressed: %d)\nTraceID: <code>%s</code>\nTime(UTC): %s\n\n%s",
		html.EscapeString(severity),
		html.EscapeString(title),
		html.EscapeString(source),
		html.EscapeString(dedupKey),
		max(event.OccurrenceCount, 1),
		event.SuppressedCount,
		html.EscapeString(traceID),
		nowUTC.Format(time.RFC3339),
		html.EscapeString(summary),
	)
	if len(text) > telegramMaxMessageLen {
		text = text[:telegramMaxMessageLen]
	}
	body, err := json.Marshal(map[string]string{
		"chat_id":    a.cfg.TelegramChatID,
		"text":       text,
		"parse_mode": "HTML",
	})
	if err != nil {
		return fmt.Errorf("marshal telegram payload: %w", err)
	}
	endpoint := strings.TrimRight(a.cfg.TelegramAPIBase, "/") + "/bot" + a.cfg.TelegramBotToken + "/sendMessage"
	return a.postJSON(ctx, endpoint, body)
}

func (a *Alerter) sendFeishu(
	ctx context.Context,
	severity, source, title, summary, dedupKey, traceID string,
	event pg.OpsAlertEvent,
	nowUTC time.Time,
) error {
	var color string
	switch severity {
	case "P0":
		color = "red"
	case "P1":
		color = "orange"
	case "P2":
		color = "yellow"
	default:
		color = "blue"
	}

	content := fmt.Sprintf(
		"**服务**: %s\n**指纹**: %s\n**触发/抑制**: %d / %d\n**TraceID**: %s\n**时间(UTC)**: %s\n\n%s",
		source, dedupKey, max(event.OccurrenceCount, 1), event.SuppressedCount, traceID, nowUTC.Format(time.RFC3339), summary,
	)
	payload := map[string]any{
		"msg_type": "interactive",
		"card": map[string]any{
			"header": map[string]any{
				"template": color,
				"title": map[string]string{
					"tag":     "plain_text",
					"content": fmt.Sprintf("[%s] %s", severity, title),
				},
			},
			"elements": []map[string]any{
				{
					"tag": "markdown",
					"content": content,
				},
			},
		},
	}
	if a.cfg.FeishuSecret != "" {
		ts := strconv.FormatInt(nowUTC.Unix(), 10)
		payload["timestamp"] = ts
		payload["sign"] = signFeishu(ts, a.cfg.FeishuSecret)
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal feishu payload: %w", err)
	}
	return a.postJSON(ctx, a.cfg.FeishuWebhookURL, body)
}

func (a *Alerter) postJSON(ctx context.Context, rawURL string, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, rawURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build webhook request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.cfg.HTTPClient.Do(req)
	if err != nil {
		var uErr *url.Error
		if errors.As(err, &uErr) {
			return fmt.Errorf("send webhook request: %w", uErr.Err)
		}
		return fmt.Errorf("send webhook request: %w", err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil {
			a.cfg.Logger.Warn("close webhook response body failed", slog.String("error", closeErr.Error()))
		}
	}()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("webhook returned status %d", resp.StatusCode)
	}
	// 飞书 webhook 签名/限流失败常返回 HTTP 200 + {"code": <nonzero>}。
	if strings.Contains(strings.ToLower(rawURL), "feishu") || strings.Contains(strings.ToLower(rawURL), "larksuite") {
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if readErr == nil && len(bytes.TrimSpace(respBytes)) > 0 {
			var fsResp struct {
				Code *int   `json:"code"`
				Msg  string `json:"msg"`
			}
			if json.Unmarshal(respBytes, &fsResp) == nil && fsResp.Code != nil && *fsResp.Code != 0 {
				return fmt.Errorf("feishu webhook rejected: code=%d msg=%s", *fsResp.Code, fsResp.Msg)
			}
		}
	}
	return nil
}

func signFeishu(timestamp, secret string) string {
	stringToSign := timestamp + "\n" + secret
	mac := hmac.New(sha256.New, []byte(stringToSign))
	_, _ = mac.Write(nil)
	return base64.StdEncoding.EncodeToString(mac.Sum(nil))
}

func normalizeSeverity(raw string) string {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case "P0", "CRITICAL":
		return "P0"
	case "P1", "HIGH":
		return "P1"
	case "P2", "WARNING":
		return "P2"
	default:
		return "P3"
	}
}

func severityCooldown(severity string) time.Duration {
	switch severity {
	case "P0":
		return 2 * time.Minute
	case "P1":
		return 10 * time.Minute
	case "P2":
		return 30 * time.Minute
	default:
		return 60 * time.Minute
	}
}

func sanitizeAlertText(raw string) string {
	out := alertJWTPattern.ReplaceAllString(raw, "[REDACTED_JWT]")
	out = alertAESPattern.ReplaceAllString(out, "aes256gcm:[REDACTED]")
	out = alertHexPattern.ReplaceAllString(out, "[REDACTED_HEX64]")
	return strings.TrimSpace(out)
}
