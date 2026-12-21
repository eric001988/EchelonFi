package decision_worker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"echelonfi/internal/platform/logging"
)

const maxGeminiResponseBytes = 2 * 1024 * 1024

// GeminiHTTPClient 实现调用真实 Gemini REST API 的客户端（通过 x-goog-api-key 传密钥，绝不进 URL）。
type GeminiHTTPClient struct {
	baseURL        string
	modelName      string
	apiKey         logging.SecretBytes
	httpClient     *http.Client
	maxRetries     int
	retryBaseDelay time.Duration
}

// NewGeminiHTTPClient 构造 Gemini HTTP 客户端（无毫秒级硬延迟限制）。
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

type geminiGenerateRequest struct {
	Contents         []geminiContent        `json:"contents"`
	GenerationConfig geminiGenerationConfig `json:"generationConfig"`
}

type geminiContent struct {
	Role  string       `json:"role"`
	Parts []geminiPart `json:"parts"`
}

type geminiPart struct {
	Text string `json:"text"`
}

type geminiGenerationConfig struct {
	Temperature      float64             `json:"temperature"`
	ResponseMimeType string              `json:"responseMimeType"`
	ResponseSchema   geminiResponseSchema `json:"responseSchema"`
}

type geminiResponseSchema struct {
	Type       string                      `json:"type"`
	Properties map[string]geminiSchemaProp `json:"properties"`
	Required   []string                    `json:"required"`
}

type geminiSchemaProp struct {
	Type string   `json:"type"`
	Enum []string `json:"enum,omitempty"`
}

type geminiGenerateResponse struct {
	Candidates []struct {
		Content struct {
			Parts []struct {
				Text string `json:"text"`
			} `json:"parts"`
		} `json:"content"`
	} `json:"candidates"`
	UsageMetadata json.RawMessage `json:"usageMetadata"`
}

type compactCachedResponse struct {
	Answers json.RawMessage `json:"answers"`
	Usage   json.RawMessage `json:"usage,omitempty"`
}

// Evaluate 调用 Gemini generateContent 接口并返回精简 JSON 响应及耗时。
func (c *GeminiHTTPClient) Evaluate(ctx context.Context, req GeminiRequest) (GeminiResponse, error) {
	if c.apiKey.Len() == 0 {
		return GeminiResponse{}, ErrEmptyAPIKey
	}

	payload := geminiGenerateRequest{
		Contents: []geminiContent{
			{
				Role: "user",
				Parts: []geminiPart{
					{Text: req.Prompt},
				},
			},
		},
		GenerationConfig: geminiGenerationConfig{
			Temperature:      0,
			ResponseMimeType: "application/json",
			ResponseSchema: geminiResponseSchema{
				Type: "OBJECT",
				Properties: map[string]geminiSchemaProp{
					"slippage_option": {
						Type: "STRING",
						Enum: []string{SlippageOptionA, SlippageOptionB, SlippageOptionC, SlippageOptionD},
					},
					"slippage_band": {
						Type: "STRING",
						Enum: []string{SlippageBandStrict50, SlippageBandNormal100, SlippageBandLoose150, SlippageBandReject},
					},
					"size_multiplier":   {Type: "NUMBER"},
					"confidence":        {Type: "NUMBER"},
					"risk_score_1_to_5": {Type: "INTEGER"},
					"reasoning":         {Type: "STRING"},
				},
				Required: []string{"slippage_option", "slippage_band", "size_multiplier", "reasoning"},
			},
		},
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return GeminiResponse{}, fmt.Errorf("marshal gemini request: %w", err)
	}

	endpoint := fmt.Sprintf("%s/v1beta/models/%s:generateContent", c.baseURL, c.modelName)
	start := time.Now()
	attempts := 1 + c.maxRetries
	var lastErr error

	for attempt := range attempts {
		resp, callErr := c.doOnce(ctx, endpoint, bodyBytes)
		if callErr == nil {
			resp.LatencyMs = float64(time.Since(start).Microseconds()) / 1000.0
			return resp, nil
		}
		lastErr = callErr
		if !errors.Is(callErr, ErrRetryableGemini) || ctx.Err() != nil || attempt == attempts-1 {
			break
		}
		delay := c.retryBaseDelay * time.Duration(1<<attempt)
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

func (c *GeminiHTTPClient) doOnce(ctx context.Context, endpoint string, bodyBytes []byte) (res GeminiResponse, retErr error) {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return GeminiResponse{}, fmt.Errorf("build gemini http request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if revealErr := c.apiKey.Reveal(func(b []byte) error {
		httpReq.Header.Set("x-goog-api-key", string(b))
		return nil
	}); revealErr != nil {
		return GeminiResponse{}, fmt.Errorf("set gemini auth header: %w", revealErr)
	}

	httpResp, err := c.httpClient.Do(httpReq) //nolint:gosec // 端点由服务端受控配置注入，且请求已携带 ctx 超时
	if err != nil {
		if ctx.Err() != nil {
			return GeminiResponse{}, fmt.Errorf("gemini http context done: %w", ctx.Err())
		}
		return GeminiResponse{}, fmt.Errorf("%w: transport error: %w", ErrRetryableGemini, err)
	}
	defer func() {
		if closeErr := httpResp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close gemini response body: %w", closeErr)
		}
	}()

	rawBody, err := io.ReadAll(io.LimitReader(httpResp.Body, maxGeminiResponseBytes))
	if err != nil {
		return GeminiResponse{}, fmt.Errorf("%w: read gemini response body: %w", ErrRetryableGemini, err)
	}

	if httpResp.StatusCode == http.StatusTooManyRequests || httpResp.StatusCode >= http.StatusInternalServerError {
		return GeminiResponse{}, fmt.Errorf("%w: status=%d body=%s", ErrRetryableGemini, httpResp.StatusCode, sanitizeErrorBody(rawBody))
	}
	if httpResp.StatusCode < 200 || httpResp.StatusCode >= 300 {
		return GeminiResponse{}, fmt.Errorf("gemini rejected request: status=%d body=%s", httpResp.StatusCode, sanitizeErrorBody(rawBody))
	}

	var parsed geminiGenerateResponse
	if unmarshalErr := json.Unmarshal(rawBody, &parsed); unmarshalErr != nil {
		return GeminiResponse{}, fmt.Errorf("unmarshal gemini api envelope: %w", unmarshalErr)
	}
	if len(parsed.Candidates) == 0 || len(parsed.Candidates[0].Content.Parts) == 0 {
		return GeminiResponse{}, errors.New("gemini response contained no candidate content")
	}
	text := strings.TrimSpace(parsed.Candidates[0].Content.Parts[0].Text)
	if text == "" {
		return GeminiResponse{}, errors.New("gemini response candidate text is empty")
	}
	if !json.Valid([]byte(text)) {
		return GeminiResponse{}, fmt.Errorf("gemini candidate text is not valid json: %s", sanitizeErrorBody([]byte(text)))
	}

	compact := compactCachedResponse{
		Answers: json.RawMessage(text),
	}
	if len(parsed.UsageMetadata) > 0 && string(parsed.UsageMetadata) != "null" {
		compact.Usage = parsed.UsageMetadata
	}
	compactBytes, err := json.Marshal(compact)
	if err != nil {
		return GeminiResponse{}, fmt.Errorf("marshal compact gemini cache payload: %w", err)
	}
	return GeminiResponse{
		RawText:      text,
		ResponseJSON: compactBytes,
	}, nil
}

func sanitizeErrorBody(raw []byte) string {
	s := strings.TrimSpace(string(raw))
	if len(s) > 256 {
		return s[:256]
	}
	return s
}
