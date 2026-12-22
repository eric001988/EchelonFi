package decision_worker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"echelonfi/internal/platform/logging"
	"echelonfi/pkg/decisionproto"
)

const (
	maxGeminiResponseBytes = 2 * 1024 * 1024
	decisionsAPIPath       = "/v1beta/decisions"
)

var retryInDelayRe = regexp.MustCompile(`retry in ([0-9]+(?:\.[0-9]+)?)s`)

// GeminiHTTPClient 实现调用真实 Gemini Decisions API（POST /v1beta/decisions）的客户端。
// 密钥仅通过 x-goog-api-key 请求头传递，绝不进入 URL 或日志。
type GeminiHTTPClient struct {
	baseURL        string
	modelName      string
	apiKey         logging.SecretBytes
	httpClient     *http.Client
	maxRetries     int
	retryBaseDelay time.Duration
}

// NewGeminiHTTPClient 构造 Gemini Decisions API 客户端（无毫秒级硬延迟限制）。
func NewGeminiHTTPClient(cfg Config, httpClient *http.Client) *GeminiHTTPClient {
	cfg = cfg.withDefaults()
	client := httpClient
	if client == nil {
		client = &http.Client{Timeout: cfg.RequestTimeout}
	}
	return &GeminiHTTPClient{
		baseURL:        strings.TrimRight(cfg.GeminiBaseURL, "/"),
		modelName:      cfg.ModelName,
		apiKey:         cfg.GeminiAPIKey,
		httpClient:     client,
		maxRetries:     cfg.MaxRetries,
		retryBaseDelay: cfg.RetryBaseDelay,
	}
}

type geminiDecisionsRequest struct {
	Model     string         `json:"model"`
	Input     string         `json:"input"`
	Questions map[string]any `json:"questions"`
}

type geminiDecisionAnswer struct {
	Type          string             `json:"type"`
	Noul          *float64           `json:"noul,omitempty"`
	Score         *float64           `json:"score,omitempty"`
	Choice        string             `json:"choice,omitempty"`
	Confidence    *float64           `json:"confidence,omitempty"`
	Probabilities map[string]float64 `json:"probabilities,omitempty"`
}

type geminiDecisionsResponse struct {
	Answers map[string]geminiDecisionAnswer `json:"answers"`
	Usage   json.RawMessage                 `json:"usage"`
}

type compactCachedResponse struct {
	Answers json.RawMessage `json:"answers"`
	Usage   json.RawMessage `json:"usage,omitempty"`
}

// DefaultChampionQuestions 返回经跨多窗实证选出的共享单问尾险评估结构（0..4）。
func DefaultChampionQuestions() map[string]any {
	return decisionproto.DefaultQuestions()
}

// Evaluate 调用 Gemini Decisions API（POST /v1beta/decisions）并返回标准化精简 JSON 与耗时。
func (c *GeminiHTTPClient) Evaluate(ctx context.Context, req GeminiRequest) (GeminiResponse, error) {
	if c.apiKey.Len() == 0 {
		return GeminiResponse{}, ErrEmptyAPIKey
	}

	questions := DefaultChampionQuestions()
	if trimmed := strings.TrimSpace(req.QuestionsJSON); trimmed != "" && trimmed != "{}" {
		var custom map[string]any
		if err := json.Unmarshal([]byte(trimmed), &custom); err == nil {
			if _, hasTail := custom["tail_loss_risk"]; hasTail {
				questions = custom
			}
		}
	}

	payload := geminiDecisionsRequest{
		Model:     c.modelName,
		Input:     req.Prompt,
		Questions: questions,
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return GeminiResponse{}, fmt.Errorf("marshal gemini decisions request: %w", err)
	}

	endpoint := c.baseURL + decisionsAPIPath
	start := time.Now()
	attempts := 1 + c.maxRetries
	var lastErr error

	for attempt := range attempts {
		resp, retryHint, callErr := c.doOnce(ctx, endpoint, bodyBytes)
		if callErr == nil {
			resp.LatencyMs = float64(time.Since(start).Microseconds()) / 1000.0
			return resp, nil
		}
		lastErr = callErr
		if !errors.Is(callErr, ErrRetryableGemini) || ctx.Err() != nil || attempt == attempts-1 {
			break
		}
		delay := c.retryBaseDelay * time.Duration(1<<attempt)
		if retryHint > delay {
			delay = retryHint
		}
		if deadline, ok := ctx.Deadline(); ok && delay >= time.Until(deadline) {
			return GeminiResponse{}, fmt.Errorf("%w: retry_after=%s exceeds remaining=%s (%w)", ErrRateLimitedGemini, delay, time.Until(deadline).Round(time.Millisecond), lastErr)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return GeminiResponse{}, fmt.Errorf("gemini retry canceled: %w (last error: %w)", ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
	return GeminiResponse{}, fmt.Errorf("gemini request failed after %d attempts: %w", attempts, lastErr)
}

func (c *GeminiHTTPClient) doOnce(ctx context.Context, endpoint string, bodyBytes []byte) (res GeminiResponse, retryHint time.Duration, retErr error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return GeminiResponse{}, 0, fmt.Errorf("build gemini http request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if revealErr := c.apiKey.Reveal(func(b []byte) error {
		httpReq.Header.Set("x-goog-api-key", string(b))
		return nil
	}); revealErr != nil {
		return GeminiResponse{}, 0, fmt.Errorf("set gemini auth header: %w", revealErr)
	}

	httpResp, err := c.httpClient.Do(httpReq) //nolint:gosec // 端点由服务端受控配置注入，且请求已携带 ctx 超时
	if err != nil {
		if ctx.Err() != nil {
			return GeminiResponse{}, 0, fmt.Errorf("gemini http context done: %w", ctx.Err())
		}
		return GeminiResponse{}, 0, fmt.Errorf("%w: transport error: %w", ErrRetryableGemini, err)
	}
	defer func() {
		if closeErr := httpResp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close gemini response body: %w", closeErr)
		}
	}()

	rawBody, err := io.ReadAll(io.LimitReader(httpResp.Body, maxGeminiResponseBytes))
	if err != nil {
		return GeminiResponse{}, 0, fmt.Errorf("%w: read gemini response body: %w", ErrRetryableGemini, err)
	}

	if httpResp.StatusCode == http.StatusTooManyRequests || httpResp.StatusCode >= http.StatusInternalServerError {
		if m := retryInDelayRe.FindStringSubmatch(string(rawBody)); len(m) == 2 {
			if sec, pErr := strconv.ParseFloat(m[1], 64); pErr == nil && sec > 0 && sec <= 120 {
				retryHint = time.Duration((sec + 1.0) * float64(time.Second))
			}
		}
		return GeminiResponse{}, retryHint, fmt.Errorf("%w: status=%d body=%s", ErrRetryableGemini, httpResp.StatusCode, sanitizeErrorBody(rawBody))
	}
	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return GeminiResponse{}, 0, fmt.Errorf("gemini rejected request: status=%d body=%s", httpResp.StatusCode, sanitizeErrorBody(rawBody))
	}

	var parsed geminiDecisionsResponse
	if unmarshalErr := json.Unmarshal(rawBody, &parsed); unmarshalErr != nil {
		return GeminiResponse{}, 0, fmt.Errorf("unmarshal gemini decisions envelope: %w", unmarshalErr)
	}
	if len(parsed.Answers) == 0 {
		return GeminiResponse{}, 0, errors.New("gemini decisions response contained no answers")
	}

	mappedBytes, err := mapDecisionsAnswersToStandardJSON(parsed.Answers)
	if err != nil {
		return GeminiResponse{}, 0, err
	}

	compact := compactCachedResponse{
		Answers: json.RawMessage(mappedBytes),
	}
	if len(parsed.Usage) > 0 && string(parsed.Usage) != "null" {
		compact.Usage = parsed.Usage
	}
	compactBytes, err := json.Marshal(compact)
	if err != nil {
		return GeminiResponse{}, 0, fmt.Errorf("marshal compact gemini cache payload: %w", err)
	}
	return GeminiResponse{
		RawText:      string(mappedBytes),
		ResponseJSON: compactBytes,
	}, 0, nil
}

// mapDecisionsAnswersToStandardJSON 将 Decisions API 真实 0-indexed score（0.0..4.0）映射为标准 4 档 JSON。
func mapDecisionsAnswersToStandardJSON(answers map[string]geminiDecisionAnswer) ([]byte, error) {
	// 优先读取冠军单问 tail_loss_risk（0.0..4.0），若不存在则尝试兼容旧键 risk_severity。
	riskZeroBased := 2.0
	hasRisk := false
	conf := 0.5
	if a, ok := answers["tail_loss_risk"]; ok && a.Score != nil {
		riskZeroBased = *a.Score
		hasRisk = true
		if a.Confidence != nil {
			conf = *a.Confidence
		}
	} else if a, ok := answers["risk_severity"]; ok && a.Score != nil {
		riskZeroBased = *a.Score
		hasRisk = true
		if a.Confidence != nil {
			conf = *a.Confidence
		}
	}
	if !hasRisk {
		return nil, errors.New("gemini decisions response missing tail_loss_risk/risk_severity score")
	}
	return decisionproto.MapScoreToStandardJSON(riskZeroBased, conf)
}

func sanitizeErrorBody(raw []byte) string {
	s := strings.TrimSpace(string(raw))
	if len(s) > 256 {
		return s[:256]
	}
	return s
}
