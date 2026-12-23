package ai_research

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/hmacauth"
)

// ReleaseTriggerPayload 为审批通过或回滚后发送至 CI Webhook / 安全事件的载荷。
// 严禁包含任何直推主干或 Docker Socket 操作凭证。
type ReleaseTriggerPayload struct {
	EventType            string `json:"event_type"`
	ProposalID           string `json:"proposal_id"`
	RoundID              string `json:"round_id"`
	TargetService        string `json:"target_service"`
	ProposalType         string `json:"proposal_type"`
	TargetArtifactDigest string `json:"target_artifact_digest"`
	GitBranch            string `json:"git_branch"`
	TargetCommitSHA      string `json:"target_commit_sha,omitempty"`
	PrevCommitSHA        string `json:"prev_commit_sha,omitempty"`
	DeployedImageTag     string `json:"deployed_image_tag,omitempty"`
	Actor                string `json:"actor"`
	Reason               string `json:"reason,omitempty"`
	TriggeredAtMs        int64  `json:"triggered_at_ms"`
}

// ReleaseDispatcher 负责在提案审批通过或回滚时安全通知外部 CI/部署流水线。
type ReleaseDispatcher interface {
	Dispatch(ctx context.Context, payload ReleaseTriggerPayload) error
}

// WebhookDispatcher 通过带 HMAC 签名的 HTTP POST 触发外部 CI Webhook，或通过 MQ 发布安全事件。
type WebhookDispatcher struct {
	webhookURL      string
	webhookSecret   []byte
	httpClient      *http.Client
	publisher       mq.Publisher
	releaseSubject  string
	rollbackSubject string
	nowFn           func() time.Time
}

// NewWebhookDispatcher 构造安全发布通知器（可同时或单独启用 Webhook 与 MQ 事件）。
func NewWebhookDispatcher(cfg Config, publisher mq.Publisher, httpClient *http.Client, nowFn func() time.Time) *WebhookDispatcher {
	if httpClient == nil {
		timeout := cfg.WebhookTimeout
		if timeout <= 0 {
			timeout = DefaultWebhookTimeout
		}
		httpClient = &http.Client{Timeout: timeout}
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	secret := cfg.CIWebhookSecret
	if len(secret) == 0 {
		secret = cfg.HMACSecret
	}
	return &WebhookDispatcher{
		webhookURL:      strings.TrimSpace(cfg.CIWebhookURL),
		webhookSecret:   secret,
		httpClient:      httpClient,
		publisher:       publisher,
		releaseSubject:  cfg.EventSubjectRelease,
		rollbackSubject: cfg.EventSubjectRollback,
		nowFn:           nowFn,
	}
}

// Enabled 报告当前是否至少配置了 CI Webhook URL 或 MQ Publisher。
func (d *WebhookDispatcher) Enabled() bool {
	if d == nil {
		return false
	}
	return d.webhookURL != "" || d.publisher != nil
}

// Dispatch 发送签名 CI Webhook 或安全 MQ 事件；两者均未配置时安全空操作。
func (d *WebhookDispatcher) Dispatch(ctx context.Context, payload ReleaseTriggerPayload) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal release trigger payload: %w", err)
	}

	if d.webhookURL != "" {
		if err = d.postWebhook(ctx, body); err != nil {
			return err
		}
	}

	if d.publisher != nil {
		subject := d.releaseSubject
		if payload.EventType == "rollback" {
			subject = d.rollbackSubject
		}
		msgID := fmt.Sprintf("research-%s-%s-%d", payload.EventType, payload.ProposalID, payload.TriggeredAtMs)
		if err = d.publisher.Publish(ctx, subject, msgID, body); err != nil {
			return fmt.Errorf("publish release event to %s: %w", subject, err)
		}
	}

	return nil
}

func (d *WebhookDispatcher) postWebhook(ctx context.Context, body []byte) (retErr error) {
	parsedURL, err := url.Parse(d.webhookURL)
	if err != nil || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") || parsedURL.Host == "" {
		return fmt.Errorf("%w: invalid ci webhook url %q", ErrInvalidConfig, d.webhookURL)
	}

	if parsedURL.Path == "" {
		parsedURL.Path = "/"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, parsedURL.String(), bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build ci webhook request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if len(d.webhookSecret) > 0 {
		hmacauth.SignRequest(req, d.webhookSecret, body, d.nowFn())
	}

	resp, err := d.httpClient.Do(req) //nolint:gosec // URL 已在构造与请求前强校验 http/https scheme
	if err != nil {
		return fmt.Errorf("send ci webhook: %w", err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close ci webhook response: %w", closeErr)
		}
	}()
	if _, drainErr := io.Copy(io.Discard, io.LimitReader(resp.Body, 4096)); drainErr != nil {
		return fmt.Errorf("drain ci webhook response: %w", drainErr)
	}

	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return fmt.Errorf("ci webhook rejected with status %d", resp.StatusCode)
	}
	return nil
}
