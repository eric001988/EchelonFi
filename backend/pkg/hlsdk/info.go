package hlsdk

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"echelonfi/pkg/netpool"
)

const (
	// DefaultHTTPTimeout 为 InfoClient 默认请求超时。
	DefaultHTTPTimeout = 15 * time.Second
	// DefaultMaxRetries 为瞬时故障默认最大重试次数（共 3 次尝试）。
	DefaultMaxRetries = 2
	// DefaultBaseRetryDelay 为指数退避初始延迟。
	DefaultBaseRetryDelay = 300 * time.Millisecond
	// DefaultMaxRetryDelay 为指数退避最大延迟。
	DefaultMaxRetryDelay = 3 * time.Second

	maxCandleWindowMs = int64(3 * 24 * 60 * 60 * 1000)
	fillsPageLimit    = 2000
	defaultMaxFills   = 10_000
)

var (
	// ErrInfoAPI 表示 Hyperliquid Info 接口返回了非 2xx HTTP 状态码。
	ErrInfoAPI = errors.New("hlsdk: info API error")

	transientPatterns = []string{
		"502", "503", "504", "429",
		"bad gateway", "service unavailable", "gateway timeout", "too many requests",
		"<!doctype", "<html",
		"econnreset", "etimedout", "econnrefused",
		"connection reset", "broken pipe", "timeout", "eof",
	}
)

// RetryPolicy 描述指数退避重试参数。
type RetryPolicy struct {
	MaxRetries int
	BaseDelay  time.Duration
	MaxDelay   time.Duration
}

// InfoConfig 描述 REST InfoClient 配置。
type InfoConfig struct {
	APIURL         string
	HTTPClient     *http.Client
	Retry          RetryPolicy
	RequestsPerSec float64
	Burst          int
	CooldownOn429  time.Duration
}

// InfoAPIError 表示 Info 接口返回的具体 HTTP 错误。
type InfoAPIError struct {
	StatusCode int
	Body       string
	RetryAfter time.Duration
}

// Error 实现 error 接口。
func (e *InfoAPIError) Error() string {
	return fmt.Sprintf("%s: status=%d body=%s", ErrInfoAPI.Error(), e.StatusCode, e.Body)
}

// Unwrap 支持 errors.Is(err, ErrInfoAPI)。
func (e *InfoAPIError) Unwrap() error {
	return ErrInfoAPI
}

// IsTransientError 判断错误是否属于临时网络/网关抖动（业务参数错误不重试）。
func IsTransientError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var apiErr *InfoAPIError
	if errors.As(err, &apiErr) {
		if apiErr.StatusCode == http.StatusTooManyRequests ||
			apiErr.StatusCode == http.StatusBadGateway ||
			apiErr.StatusCode == http.StatusServiceUnavailable ||
			apiErr.StatusCode == http.StatusGatewayTimeout {
			return true
		}
		if apiErr.StatusCode >= 400 && apiErr.StatusCode < 500 {
			return false
		}
	}
	lower := strings.ToLower(err.Error())
	for _, p := range transientPatterns {
		if strings.Contains(lower, p) {
			return true
		}
	}
	return false
}

// InfoClient 为 Hyperliquid /info REST 只读查询客户端（内置令牌桶限速、429 共享冷却与指数退避重试）。
type InfoClient struct {
	infoURL    string
	httpClient *http.Client
	retry      RetryPolicy

	rlMu          sync.Mutex
	tokens        float64
	lastRefill    time.Time
	cooldownUntil time.Time
	reqPerSec     float64
	burst         float64
	cooldownOn429 time.Duration
}

// NewInfoClient 创建 InfoClient。
func NewInfoClient(cfg InfoConfig) *InfoClient {
	apiURL := strings.TrimSuffix(strings.TrimRight(strings.TrimSpace(cfg.APIURL), "/"), "/info")
	apiURL = strings.TrimRight(apiURL, "/")
	if apiURL == "" {
		apiURL = TestnetAPIURL
	}
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: DefaultHTTPTimeout}
	}
	retry := cfg.Retry
	if retry.MaxRetries < 0 {
		retry.MaxRetries = 0
	}
	if retry.BaseDelay <= 0 {
		retry.BaseDelay = DefaultBaseRetryDelay
	}
	if retry.MaxDelay <= 0 {
		retry.MaxDelay = DefaultMaxRetryDelay
	}
	if cfg.Retry.MaxRetries == 0 && cfg.Retry.BaseDelay == 0 && cfg.Retry.MaxDelay == 0 {
		retry.MaxRetries = DefaultMaxRetries
	}
	var burst float64
	if cfg.RequestsPerSec > 0 {
		if cfg.Burst > 0 {
			burst = float64(cfg.Burst)
		} else {
			burst = float64(max(int(math.Ceil(cfg.RequestsPerSec)), 1))
		}
	}
	return &InfoClient{
		infoURL:       apiURL + "/info",
		httpClient:    hc,
		retry:         retry,
		tokens:        burst,
		lastRefill:    time.Now(),
		reqPerSec:     cfg.RequestsPerSec,
		burst:         burst,
		cooldownOn429: cfg.CooldownOn429,
	}
}

type poolRateLimiter interface {
	AllInCooldown() bool
	Acquire(ctx context.Context, weight float64) (context.Context, error)
}

func (c *InfoClient) poolManagedLimiter() (poolRateLimiter, bool) {
	if c == nil || c.httpClient == nil || c.httpClient.Transport == nil {
		return nil, false
	}
	rl, ok := c.httpClient.Transport.(poolRateLimiter)
	return rl, ok
}

func infoPayloadWeight(payload any) float64 {
	m, ok := payload.(map[string]any)
	if !ok {
		return 20
	}
	typ, _ := m["type"].(string)
	switch typ {
	case "l2Book", "allMids", "clearinghouseState", "orderStatus", "spotClearinghouseState", "exchangeStatus":
		return 2
	case "userRole":
		return 60
	default:
		return 20
	}
}

// InRateLimitCooldown 返回当前客户端是否仍处于 HTTP 429 共享冷却窗口。
// 当底层 Transport 由 netpool 管理时，仅在全部出口均冷却时返回 true。
func (c *InfoClient) InRateLimitCooldown() bool {
	if c == nil {
		return false
	}
	if rl, ok := c.poolManagedLimiter(); ok {
		return rl.AllInCooldown()
	}
	c.rlMu.Lock()
	inCooldown := !c.cooldownUntil.IsZero() && time.Now().Before(c.cooldownUntil)
	c.rlMu.Unlock()
	return inCooldown
}

func (c *InfoClient) noteRateLimit429(retryAfter time.Duration) {
	dur := max(c.cooldownOn429, retryAfter)
	if dur <= 0 {
		return
	}
	until := time.Now().Add(dur)
	c.rlMu.Lock()
	if until.After(c.cooldownUntil) {
		c.cooldownUntil = until
	}
	c.rlMu.Unlock()
}

func (c *InfoClient) waitRateLimit(ctx context.Context) error {
	for {
		c.rlMu.Lock()
		now := time.Now()
		var wait time.Duration
		if !c.cooldownUntil.IsZero() && now.Before(c.cooldownUntil) {
			wait = c.cooldownUntil.Sub(now)
		} else if c.reqPerSec > 0 {
			if !c.cooldownUntil.IsZero() {
				// 冷却刚结束：重置为 1 个令牌防止多协程瞬间满额 burst 再次撞 429。
				c.cooldownUntil = time.Time{}
				c.tokens = 1.0
				c.lastRefill = now
			}
			elapsed := now.Sub(c.lastRefill).Seconds()
			if elapsed > 0 {
				c.tokens = min(c.burst, c.tokens+elapsed*c.reqPerSec)
				c.lastRefill = now
			}
			if c.tokens >= 1.0 {
				c.tokens -= 1.0
				c.rlMu.Unlock()
				return nil
			}
			deficit := 1.0 - c.tokens
			wait = time.Duration(deficit / c.reqPerSec * float64(time.Second))
			if wait < time.Millisecond {
				wait = time.Millisecond
			}
		} else {
			c.rlMu.Unlock()
			return nil
		}
		c.rlMu.Unlock()

		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("hlsdk: rate limit wait cancelled: %w", ctx.Err())
		case <-timer.C:
		}
	}
}

func isConnResetOrEOF(err error) bool {
	if err == nil {
		return false
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "eof") ||
		strings.Contains(lower, "connection reset") ||
		strings.Contains(lower, "broken pipe")
}

// PerpAssetMeta 描述单个永续合约币种元数据。
type PerpAssetMeta struct {
	Name         string `json:"name"`
	SzDecimals   int32  `json:"szDecimals"`
	MaxLeverage  int    `json:"maxLeverage"`
	OnlyIsolated bool   `json:"onlyIsolated,omitempty"`
	IsDelisted   bool   `json:"isDelisted,omitempty"`
}

// PerpMeta 描述某个永续 DEX 的 universe 元数据。
type PerpMeta struct {
	Universe []PerpAssetMeta `json:"universe"`
}

// AssetCtx 描述单个永续资产的实时上下文。
type AssetCtx struct {
	Funding      string `json:"funding"`
	OpenInterest string `json:"openInterest"`
	PrevDayPx    string `json:"prevDayPx"`
	DayNtlVlm    string `json:"dayNtlVlm"`
	Premium      string `json:"premium,omitempty"`
	OraclePx     string `json:"oraclePx"`
	MarkPx       string `json:"markPx"`
	MidPx        string `json:"midPx,omitempty"`
	ImpactPxs    any    `json:"impactPxs,omitempty"`
}

// MetaAndAssetCtxsResponse 描述 metaAndAssetCtxs 二元数组响应 [meta, assetCtxs]。
type MetaAndAssetCtxsResponse struct {
	Meta      PerpMeta
	AssetCtxs []AssetCtx
}

// UnmarshalJSON 解析 [meta, assetCtxs] 结构。
func (r *MetaAndAssetCtxsResponse) UnmarshalJSON(data []byte) error {
	var raw [2]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("hlsdk: decode metaAndAssetCtxs tuple: %w", err)
	}
	if err := json.Unmarshal(raw[0], &r.Meta); err != nil {
		return fmt.Errorf("hlsdk: decode metaAndAssetCtxs meta: %w", err)
	}
	if err := json.Unmarshal(raw[1], &r.AssetCtxs); err != nil {
		return fmt.Errorf("hlsdk: decode metaAndAssetCtxs ctxs: %w", err)
	}
	return nil
}

// PerpDexMeta 描述 perpDexs 接口中的单个 DEX（首项为 nil，代表原生主永续 DEX）。
type PerpDexMeta struct {
	Name                string `json:"name"`
	FullName            string `json:"fullName"`
	Deployer            string `json:"deployer"`
	OracleUpdater       string `json:"oracleUpdater,omitempty"`
	FeeRecipient        string `json:"feeRecipient,omitempty"`
	AssetToStreamingOi  any    `json:"assetToStreamingOiCap,omitempty"`
	SubDeployers        any    `json:"subDeployers,omitempty"`
}

// SpotToken 描述现货代币元数据。
type SpotToken struct {
	Name        string `json:"name"`
	SzDecimals  int32  `json:"szDecimals"`
	WeiDecimals int32  `json:"weiDecimals"`
	Index       int    `json:"index"`
	TokenID     string `json:"tokenId"`
	IsCanonical bool   `json:"isCanonical,omitempty"`
}

// SpotMetaResponse 描述 spotMeta 响应。
type SpotMetaResponse struct {
	Tokens   []SpotToken `json:"tokens"`
	Universe []any       `json:"universe"`
}

// L2BookLevel 描述盘口单档。
type L2BookLevel struct {
	Px string `json:"px"`
	Sz string `json:"sz"`
	N  int    `json:"n"`
}

// L2BookResponse 描述 l2Book 响应。
type L2BookResponse struct {
	Coin   string           `json:"coin"`
	Time   int64            `json:"time"`
	Levels [2][]L2BookLevel `json:"levels"`
}

// MarginSummary 描述账户保证金摘要。
type MarginSummary struct {
	AccountValue    string `json:"accountValue"`
	TotalNtlPos     string `json:"totalNtlPos"`
	TotalRawUSD     string `json:"totalRawUsd"`
	TotalMarginUsed string `json:"totalMarginUsed"`
}

// PositionDetail 描述单个永续持仓明细。
type PositionDetail struct {
	Coin           string `json:"coin"`
	Szi            string `json:"szi"`
	EntryPx        string `json:"entryPx"`
	PositionValue  string `json:"positionValue"`
	UnrealizedPnl  string `json:"unrealizedPnl"`
	ReturnOnEquity string `json:"returnOnEquity"`
	LiquidationPx  string `json:"liquidationPx"`
	MarginUsed     string `json:"marginUsed"`
	MaxLeverage    int    `json:"maxLeverage"`
	Leverage       struct {
		Type   string `json:"type"`
		Value  int    `json:"value"`
		RawUSD string `json:"rawUsd,omitempty"`
	} `json:"leverage"`
}

// AssetPositionWrapper 包装单个持仓条目。
type AssetPositionWrapper struct {
	Type     string         `json:"type"`
	Position PositionDetail `json:"position"`
}

// ClearinghouseStateResponse 描述 clearinghouseState 响应。
type ClearinghouseStateResponse struct {
	MarginSummary              MarginSummary          `json:"marginSummary"`
	CrossMarginSummary         MarginSummary          `json:"crossMarginSummary"`
	CrossMaintenanceMarginUsed string                 `json:"crossMaintenanceMarginUsed"`
	Withdrawable               string                 `json:"withdrawable"`
	AssetPositions             []AssetPositionWrapper `json:"assetPositions"`
	Time                       int64                  `json:"time"`
}

// SpotBalance 描述单个现货余额。
type SpotBalance struct {
	Coin     string `json:"coin"`
	Token    int    `json:"token"`
	Hold     string `json:"hold"`
	Total    string `json:"total"`
	EntryNtl string `json:"entryNtl,omitempty"`
}

// SpotClearinghouseStateResponse 描述 spotClearinghouseState 响应。
type SpotClearinghouseStateResponse struct {
	Balances []SpotBalance `json:"balances"`
}

// OpenOrder 描述基础挂单信息。
type OpenOrder struct {
	Coin      string `json:"coin"`
	Side      string `json:"side"`
	LimitPx   string `json:"limitPx"`
	Sz        string `json:"sz"`
	OID       uint64 `json:"oid"`
	Timestamp int64  `json:"timestamp"`
	OrigSz    string `json:"origSz"`
	Cloid     string `json:"cloid,omitempty"`
}

// FrontendOpenOrder 描述前端扩展挂单信息（含触发价与止盈止损类型）。
type FrontendOpenOrder struct {
	Coin             string `json:"coin"`
	Side             string `json:"side"`
	LimitPx          string `json:"limitPx"`
	Sz               string `json:"sz"`
	OID              uint64 `json:"oid"`
	Timestamp        int64  `json:"timestamp"`
	OrigSz           string `json:"origSz"`
	Cloid            string `json:"cloid,omitempty"`
	IsTrigger        bool   `json:"isTrigger"`
	TriggerPx        string `json:"triggerPx,omitempty"`
	TriggerCondition string `json:"triggerCondition,omitempty"`
	IsPositionTpsl   bool   `json:"isPositionTpsl"`
	OrderType        string `json:"orderType,omitempty"`
	ReduceOnly       bool   `json:"reduceOnly"`
}

// UserFill 描述用户成交明细。
type UserFill struct {
	Coin          string `json:"coin"`
	Px            string `json:"px"`
	Sz            string `json:"sz"`
	Side          string `json:"side"`
	Time          int64  `json:"time"`
	StartPosition string `json:"startPosition"`
	Dir           string `json:"dir"`
	ClosedPnl     string `json:"closedPnl"`
	Hash          string `json:"hash"`
	OID           uint64 `json:"oid"`
	Crossed       bool   `json:"crossed"`
	Fee           string `json:"fee"`
	FeeToken      string `json:"feeToken,omitempty"`
	TID           uint64 `json:"tid"`
	Cloid         string `json:"cloid,omitempty"`
}

// Candle 描述单根 K 线。
type Candle struct {
	T int64  `json:"t"`
	TClose int64  `json:"T"`
	S string `json:"s"`
	I string `json:"i"`
	O string `json:"o"`
	C string `json:"c"`
	H string `json:"h"`
	L string `json:"l"`
	V string `json:"v"`
	N int64  `json:"n"`
}

// ExtraAgent 描述已授权的 API Agent 钱包。
type ExtraAgent struct {
	Name       string `json:"name"`
	Address    string `json:"address"`
	ValidUntil int64  `json:"validUntil"`
}

// CandleSnapshotParams 描述 K 线查询参数。
type CandleSnapshotParams struct {
	Coin      string `json:"coin"`
	Interval  string `json:"interval"`
	StartTime int64  `json:"startTime"`
	EndTime   int64  `json:"endTime"`
}

// PaginatedCandleParams 描述分页 K 线查询参数。
type PaginatedCandleParams struct {
	Coin      string
	Interval  string
	StartTime int64
	EndTime   int64
	WindowMs  int64
}

// UserFillsByTimeParams 描述按时间窗口查询用户成交参数。
type UserFillsByTimeParams struct {
	User            string `json:"user"`
	StartTime       int64  `json:"startTime"`
	EndTime         int64  `json:"endTime,omitempty"`
	AggregateByTime bool   `json:"aggregateByTime,omitempty"`
}

// PaginatedUserFillsParams 描述分页成交查询参数。
type PaginatedUserFillsParams struct {
	User            string
	StartTime       int64
	EndTime         int64
	AggregateByTime bool
	MaxFills        int
}

// OrderStatusResponse 描述 orderStatus 查询结果。
type OrderStatusResponse struct {
	Status string          `json:"status"`
	Order  json.RawMessage `json:"order,omitempty"`
}

// Ping 通过只读 allMids 验证 Hyperliquid Testnet/Mainnet REST 连通性。
func (c *InfoClient) Ping(ctx context.Context) error {
	_, err := c.AllMids(ctx, "")
	return err
}

// MetaAndAssetCtxs 查询指定 DEX（"" 为原生主永续 DEX）的元数据与实时资产上下文。
func (c *InfoClient) MetaAndAssetCtxs(ctx context.Context, dex string) (MetaAndAssetCtxsResponse, error) {
	payload := map[string]any{"type": "metaAndAssetCtxs"}
	if dex != "" {
		payload["dex"] = dex
	}
	var out MetaAndAssetCtxsResponse
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return MetaAndAssetCtxsResponse{}, err
	}
	return out, nil
}

// PerpDexs 查询全量永续 DEX 列表（第 0 项为 nil 代表原生主永续 DEX，后续为 HIP-3 DEX）。
func (c *InfoClient) PerpDexs(ctx context.Context) ([]*PerpDexMeta, error) {
	var out []*PerpDexMeta
	if err := c.postInfo(ctx, map[string]any{"type": "perpDexs"}, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ResolveAllPerpAssets 拉取原生 + 全部 HIP-3 perpDexs 的全量永续币种元数据并计算精确 assetIndex。
func (c *InfoClient) ResolveAllPerpAssets(ctx context.Context) ([]ResolvedPerpAsset, error) {
	dexs, err := c.PerpDexs(ctx)
	if err != nil {
		return nil, err
	}
	if len(dexs) == 0 {
		dexs = []*PerpDexMeta{nil}
	}

	var assets []ResolvedPerpAsset
	for i, d := range dexs {
		dexName := ""
		if d != nil {
			dexName = d.Name
		}
		metaResp, errMeta := c.MetaAndAssetCtxs(ctx, dexName)
		if errMeta != nil {
			return nil, fmt.Errorf("hlsdk: fetch meta for dex %q: %w", dexName, errMeta)
		}
		for localIdx, item := range metaResp.Meta.Universe {
			pxDec := max(6-item.SzDecimals, 0)
			assets = append(assets, ResolvedPerpAsset{
				Coin:        item.Name,
				Dex:         dexName,
				AssetIndex:  ComputeHIP3AssetIndex(uint64(i), uint64(localIdx)), //nolint:gosec // i/localIdx 为切片下标必非负
				SzDecimals:  item.SzDecimals,
				PxDecimals:  pxDec,
				MaxLeverage: item.MaxLeverage,
				IsDelisted:  item.IsDelisted,
			})
		}
	}
	return assets, nil
}

// SpotMeta 查询现货代币与交易对元数据。
func (c *InfoClient) SpotMeta(ctx context.Context) (SpotMetaResponse, error) {
	var out SpotMetaResponse
	if err := c.postInfo(ctx, map[string]any{"type": "spotMeta"}, &out); err != nil {
		return SpotMetaResponse{}, err
	}
	return out, nil
}

// AllMids 查询所有币种中间价（dex="" 为原生主永续）。
func (c *InfoClient) AllMids(ctx context.Context, dex string) (map[string]string, error) {
	payload := map[string]any{"type": "allMids"}
	if dex != "" {
		payload["dex"] = dex
	}
	var out map[string]string
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// L2Book 查询指定币种的 L2 订单簿快照。
func (c *InfoClient) L2Book(ctx context.Context, coin string) (*L2BookResponse, error) {
	var out *L2BookResponse
	if err := c.postInfo(ctx, map[string]any{"type": "l2Book", "coin": coin}, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ClearinghouseState 查询用户永续账户持仓与保证金状态。
func (c *InfoClient) ClearinghouseState(ctx context.Context, user, dex string) (ClearinghouseStateResponse, error) {
	payload := map[string]any{"type": "clearinghouseState", "user": user}
	if dex != "" {
		payload["dex"] = dex
	}
	var out ClearinghouseStateResponse
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return ClearinghouseStateResponse{}, err
	}
	return out, nil
}

// SpotClearinghouseState 查询用户现货余额状态。
func (c *InfoClient) SpotClearinghouseState(ctx context.Context, user string) (SpotClearinghouseStateResponse, error) {
	var out SpotClearinghouseStateResponse
	if err := c.postInfo(ctx, map[string]any{"type": "spotClearinghouseState", "user": user}, &out); err != nil {
		return SpotClearinghouseStateResponse{}, err
	}
	return out, nil
}

// OpenOrders 查询用户当前挂单。
func (c *InfoClient) OpenOrders(ctx context.Context, user, dex string) ([]OpenOrder, error) {
	payload := map[string]any{"type": "openOrders", "user": user}
	if dex != "" {
		payload["dex"] = dex
	}
	var out []OpenOrder
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// FrontendOpenOrders 查询用户前端扩展挂单（包含触发单/止损单）。
func (c *InfoClient) FrontendOpenOrders(ctx context.Context, user, dex string) ([]FrontendOpenOrder, error) {
	payload := map[string]any{"type": "frontendOpenOrders", "user": user}
	if dex != "" {
		payload["dex"] = dex
	}
	var out []FrontendOpenOrder
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UserFills 查询用户最近成交。
func (c *InfoClient) UserFills(ctx context.Context, user string, aggregateByTime bool) ([]UserFill, error) {
	payload := map[string]any{
		"type":            "userFills",
		"user":            user,
		"aggregateByTime": aggregateByTime,
	}
	var out []UserFill
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UserFillsByTime 按毫秒时间区间查询用户成交（单次最多 2000 条）。
func (c *InfoClient) UserFillsByTime(ctx context.Context, params UserFillsByTimeParams) ([]UserFill, error) {
	payload := map[string]any{
		"type":      "userFillsByTime",
		"user":      params.User,
		"startTime": params.StartTime,
	}
	if params.EndTime > 0 {
		payload["endTime"] = params.EndTime
	}
	if params.AggregateByTime {
		payload["aggregateByTime"] = true
	}
	var out []UserFill
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UserFillsPaginated 分页拉取时间区间内的用户成交（按 tid 去重并升序排列）。
func (c *InfoClient) UserFillsPaginated(ctx context.Context, params PaginatedUserFillsParams) ([]UserFill, error) {
	endTime := params.EndTime
	if endTime <= 0 {
		endTime = time.Now().UnixMilli()
	}
	maxFills := params.MaxFills
	if maxFills <= 0 {
		maxFills = defaultMaxFills
	}

	byTID := make(map[uint64]UserFill)
	cursor := params.StartTime
	for cursor <= endTime && len(byTID) < maxFills {
		batch, err := c.UserFillsByTime(ctx, UserFillsByTimeParams{
			User:            params.User,
			StartTime:       cursor,
			EndTime:         endTime,
			AggregateByTime: params.AggregateByTime,
		})
		if err != nil {
			return nil, err
		}
		if len(batch) == 0 {
			break
		}
		maxTime := cursor
		for _, f := range batch {
			byTID[f.TID] = f
			if f.Time > maxTime {
				maxTime = f.Time
			}
		}
		if len(batch) < fillsPageLimit || maxTime+1 <= cursor {
			break
		}
		cursor = maxTime + 1
	}

	result := make([]UserFill, 0, len(byTID))
	for _, f := range byTID {
		result = append(result, f)
	}
	slices.SortFunc(result, func(a, b UserFill) int {
		if a.Time != b.Time {
			if a.Time < b.Time {
				return -1
			}
			return 1
		}
		if a.TID < b.TID {
			return -1
		}
		if a.TID > b.TID {
			return 1
		}
		return 0
	})
	if len(result) > maxFills {
		result = result[:maxFills]
	}
	return result, nil
}

// CandleSnapshot 查询 K 线快照。
func (c *InfoClient) CandleSnapshot(ctx context.Context, params CandleSnapshotParams) ([]Candle, error) {
	payload := map[string]any{
		"type": "candleSnapshot",
		"req":  params,
	}
	var out []Candle
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CandleSnapshotPaginated 按 <=3 天窗口切片拉取 K 线并按开盘时间去重升序拼接。
func (c *InfoClient) CandleSnapshotPaginated(ctx context.Context, params PaginatedCandleParams) ([]Candle, error) {
	endTime := params.EndTime
	if endTime <= 0 {
		endTime = time.Now().UnixMilli()
	}
	if params.StartTime >= endTime {
		return nil, nil
	}
	windowMs := params.WindowMs
	if windowMs <= 0 || windowMs > maxCandleWindowMs {
		windowMs = maxCandleWindowMs
	}

	byTS := make(map[int64]Candle)
	cursor := params.StartTime
	for cursor < endTime {
		sliceEnd := min(cursor+windowMs, endTime)
		batch, err := c.CandleSnapshot(ctx, CandleSnapshotParams{
			Coin:      params.Coin,
			Interval:  params.Interval,
			StartTime: cursor,
			EndTime:   sliceEnd,
		})
		if err != nil {
			return nil, err
		}
		for _, candle := range batch {
			byTS[candle.T] = candle
		}
		if sliceEnd >= endTime {
			break
		}
		cursor = sliceEnd
	}

	result := make([]Candle, 0, len(byTS))
	for _, candle := range byTS {
		result = append(result, candle)
	}
	slices.SortFunc(result, func(a, b Candle) int {
		if a.T < b.T {
			return -1
		}
		if a.T > b.T {
			return 1
		}
		return 0
	})
	return result, nil
}

// FundingHistoryParams 描述全网合约资金费率历史查询参数。
type FundingHistoryParams struct {
	Coin      string
	StartTime int64
	EndTime   int64
}

// FundingHistoryRecord 描述单条合约资金费率历史记录。
type FundingHistoryRecord struct {
	Coin        string `json:"coin"`
	FundingRate string `json:"fundingRate"`
	Premium     string `json:"premium"`
	Time        int64  `json:"time"`
}

// UserFundingDelta 描述交易者单条资金费收支明细。
type UserFundingDelta struct {
	Type        string `json:"type"`
	Coin        string `json:"coin"`
	USDC        string `json:"usdc"`
	Szi         string `json:"szi"`
	FundingRate string `json:"fundingRate"`
	NSamples    int    `json:"nSamples"`
}

// UserFundingRecord 描述交易者资金费收支记录。
type UserFundingRecord struct {
	Time  int64            `json:"time"`
	Hash  string           `json:"hash"`
	Delta UserFundingDelta `json:"delta"`
}

// UserLedgerUpdate 描述交易者非资金费账本事件（出入金/划转/强平）。
type UserLedgerUpdate struct {
	Time  int64           `json:"time"`
	Hash  string          `json:"hash"`
	Delta json.RawMessage `json:"delta"`
}

// ParsedDelta 提取多类型账本事件的通用核心字段（缺失时返回安全零值字符串）。
func (u UserLedgerUpdate) ParsedDelta() (deltaType, token, amount, usdcValue, fee string) {
	var m map[string]any
	if err := json.Unmarshal(u.Delta, &m); err != nil {
		return "unknown", "USDC", "0", "0", "0"
	}
	strField := func(keys ...string) string {
		for _, k := range keys {
			if raw, ok := m[k]; ok && raw != nil {
				switch v := raw.(type) {
				case string:
					if strings.TrimSpace(v) != "" {
						return strings.TrimSpace(v)
					}
				case float64:
					return fmt.Sprintf("%g", v)
				}
			}
		}
		return ""
	}
	deltaType = strField("type")
	if deltaType == "" {
		deltaType = "unknown"
	}
	token = strField("token")
	if token == "" {
		token = "USDC"
	}
	amount = strField("amount", "usdc", "usdcValue")
	if amount == "" {
		amount = "0"
	}
	usdcValue = strField("usdcValue", "usdc", "amount")
	if usdcValue == "" {
		usdcValue = "0"
	}
	fee = strField("fee")
	if fee == "" {
		fee = "0"
	}
	return deltaType, token, amount, usdcValue, fee
}

// FundingHistory 查询指定币种在时间窗内的资金费率历史（单页最多 500 条）。
func (c *InfoClient) FundingHistory(ctx context.Context, params FundingHistoryParams) ([]FundingHistoryRecord, error) {
	payload := map[string]any{
		"type":      "fundingHistory",
		"coin":      params.Coin,
		"startTime": params.StartTime,
	}
	if params.EndTime > 0 {
		payload["endTime"] = params.EndTime
	}
	var out []FundingHistoryRecord
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// FundingHistoryPaginated 分页拉取并按时间去重升序返回全网资金费率历史。
func (c *InfoClient) FundingHistoryPaginated(ctx context.Context, coin string, startMs, endMs int64, maxPages int) ([]FundingHistoryRecord, error) {
	if maxPages <= 0 {
		maxPages = 10
	}
	const pageLimit = 500
	byTS := make(map[int64]FundingHistoryRecord)
	cursor := startMs
	for range maxPages {
		if endMs > 0 && cursor >= endMs {
			break
		}
		batch, err := c.FundingHistory(ctx, FundingHistoryParams{Coin: coin, StartTime: cursor, EndTime: endMs})
		if err != nil {
			return nil, err
		}
		if len(batch) == 0 {
			break
		}
		var maxTS int64
		for _, rec := range batch {
			if endMs > 0 && rec.Time > endMs {
				continue
			}
			byTS[rec.Time] = rec
			if rec.Time > maxTS {
				maxTS = rec.Time
			}
		}
		if len(batch) < pageLimit || maxTS <= cursor {
			break
		}
		cursor = maxTS + 1
	}
	out := make([]FundingHistoryRecord, 0, len(byTS))
	for _, r := range byTS {
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b FundingHistoryRecord) int {
		switch {
		case a.Time < b.Time:
			return -1
		case a.Time > b.Time:
			return 1
		default:
			return 0
		}
	})
	return out, nil
}

// UserFunding 查询指定交易者在时间窗内的个人资金费收支明细。
func (c *InfoClient) UserFunding(ctx context.Context, user string, startMs, endMs int64) ([]UserFundingRecord, error) {
	payload := map[string]any{
		"type":      "userFunding",
		"user":      strings.ToLower(strings.TrimSpace(user)),
		"startTime": startMs,
	}
	if endMs > 0 {
		payload["endTime"] = endMs
	}
	var out []UserFundingRecord
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UserFundingPaginated 分页拉取并去重升序返回交易者资金费收支记录。
func (c *InfoClient) UserFundingPaginated(ctx context.Context, user string, startMs, endMs int64, maxPages int) ([]UserFundingRecord, error) {
	if maxPages <= 0 {
		maxPages = 10
	}
	const pageLimit = 500
	type dedupKey struct {
		timeMs int64
		coin   string
	}
	byKey := make(map[dedupKey]UserFundingRecord)
	cursor := startMs
	for range maxPages {
		if endMs > 0 && cursor >= endMs {
			break
		}
		batch, err := c.UserFunding(ctx, user, cursor, endMs)
		if err != nil {
			return nil, err
		}
		if len(batch) == 0 {
			break
		}
		var maxTS int64
		for _, rec := range batch {
			if endMs > 0 && rec.Time > endMs {
				continue
			}
			byKey[dedupKey{timeMs: rec.Time, coin: rec.Delta.Coin}] = rec
			if rec.Time > maxTS {
				maxTS = rec.Time
			}
		}
		if len(batch) < pageLimit || maxTS <= cursor {
			break
		}
		cursor = maxTS + 1
	}
	out := make([]UserFundingRecord, 0, len(byKey))
	for _, r := range byKey {
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b UserFundingRecord) int {
		if a.Time != b.Time {
			if a.Time < b.Time {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Delta.Coin, b.Delta.Coin)
	})
	return out, nil
}

// UserNonFundingLedgerUpdates 查询交易者非资金费账本事件（出入金/划转/强平）。
func (c *InfoClient) UserNonFundingLedgerUpdates(ctx context.Context, user string, startMs, endMs int64) ([]UserLedgerUpdate, error) {
	payload := map[string]any{
		"type":      "userNonFundingLedgerUpdates",
		"user":      strings.ToLower(strings.TrimSpace(user)),
		"startTime": startMs,
	}
	if endMs > 0 {
		payload["endTime"] = endMs
	}
	var out []UserLedgerUpdate
	if err := c.postInfo(ctx, payload, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UserNonFundingLedgerUpdatesPaginated 分页拉取并去重升序返回非资金费账本事件。
func (c *InfoClient) UserNonFundingLedgerUpdatesPaginated(ctx context.Context, user string, startMs, endMs int64, maxPages int) ([]UserLedgerUpdate, error) {
	if maxPages <= 0 {
		maxPages = 10
	}
	const pageLimit = 500
	type dedupKey struct {
		timeMs int64
		hash   string
		dType  string
	}
	byKey := make(map[dedupKey]UserLedgerUpdate)
	cursor := startMs
	for range maxPages {
		if endMs > 0 && cursor >= endMs {
			break
		}
		batch, err := c.UserNonFundingLedgerUpdates(ctx, user, cursor, endMs)
		if err != nil {
			return nil, err
		}
		if len(batch) == 0 {
			break
		}
		var maxTS int64
		for _, rec := range batch {
			if endMs > 0 && rec.Time > endMs {
				continue
			}
			dt, _, _, _, _ := rec.ParsedDelta()
			byKey[dedupKey{timeMs: rec.Time, hash: rec.Hash, dType: dt}] = rec
			if rec.Time > maxTS {
				maxTS = rec.Time
			}
		}
		if len(batch) < pageLimit || maxTS <= cursor {
			break
		}
		cursor = maxTS + 1
	}
	out := make([]UserLedgerUpdate, 0, len(byKey))
	for _, r := range byKey {
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b UserLedgerUpdate) int {
		if a.Time != b.Time {
			if a.Time < b.Time {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Hash, b.Hash)
	})
	return out, nil
}

// ExtraAgents 查询用户已授权的 API Agent 钱包列表。
func (c *InfoClient) ExtraAgents(ctx context.Context, user string) ([]ExtraAgent, error) {
	var out []ExtraAgent
	if err := c.postInfo(ctx, map[string]any{"type": "extraAgents", "user": user}, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// UserAbstraction 查询用户账户抽象模式（如 "default" / "unifiedAccount" / "portfolioMargin"）。
func (c *InfoClient) UserAbstraction(ctx context.Context, user string) (string, error) {
	var out string
	if err := c.postInfo(ctx, map[string]any{"type": "userAbstraction", "user": user}, &out); err != nil {
		return "", err
	}
	return out, nil
}

// MaxBuilderFee 查询用户对指定 Builder 授权的最大费率（单位 0.1 bps）。
func (c *InfoClient) MaxBuilderFee(ctx context.Context, user, builder string) (uint64, error) {
	var out uint64
	if err := c.postInfo(ctx, map[string]any{"type": "maxBuilderFee", "user": user, "builder": builder}, &out); err != nil {
		return 0, err
	}
	return out, nil
}

// ApprovedBuilders 查询用户当前已授权的全部 Builder 地址列表（Hyperliquid 上限 10 个）。
func (c *InfoClient) ApprovedBuilders(ctx context.Context, user string) ([]string, error) {
	var out []string
	if err := c.postInfo(ctx, map[string]any{"type": "approvedBuilders", "user": user}, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ReferralSummary 描述 Hyperliquid referral 接口返回的推荐与 Builder 收益汇总。
type ReferralSummary struct {
	ClaimedRewards   string `json:"claimedRewards"`
	UnclaimedRewards string `json:"unclaimedRewards"`
	BuilderRewards   string `json:"builderRewards"`
	CumVlm           string `json:"cumVlm"`
}

// Referral 查询指定地址的推荐及 Builder 收益对账汇总。
func (c *InfoClient) Referral(ctx context.Context, user string) (ReferralSummary, error) {
	var out ReferralSummary
	if err := c.postInfo(ctx, map[string]any{"type": "referral", "user": user}, &out); err != nil {
		return ReferralSummary{}, err
	}
	return out, nil
}

// OrderStatus 按 oid（uint64）或 cloid（0x 开头 hex 字符串）查询订单状态。
func (c *InfoClient) OrderStatus(ctx context.Context, user string, oidOrCloid any) (OrderStatusResponse, error) {
	var out OrderStatusResponse
	if err := c.postInfo(ctx, map[string]any{"type": "orderStatus", "user": user, "oid": oidOrCloid}, &out); err != nil {
		return OrderStatusResponse{}, err
	}
	return out, nil
}

// DailyUserVolume 描述 userFees 返回的单日成交额拆分（Taker / Maker）。
type DailyUserVolume struct {
	Date      string `json:"date"`
	UserCross string `json:"userCross"`
	UserAdd   string `json:"userAdd"`
	Exchange  string `json:"exchange"`
}

// UserFeesResponse 描述 Hyperliquid userFees 响应（固定 20 weight）。
type UserFeesResponse struct {
	DailyUserVlm           []DailyUserVolume `json:"dailyUserVlm"`
	UserCrossRate          string            `json:"userCrossRate"`
	UserAddRate            string            `json:"userAddRate"`
	UserSpotCrossRate      string            `json:"userSpotCrossRate"`
	UserSpotAddRate        string            `json:"userSpotAddRate"`
	ActiveReferralDiscount string            `json:"activeReferralDiscount"`
}

// UserFees 查询用户近 14~15 天成交额拆分及实际费率档位（固定 20 weight，无条数附加费）。
func (c *InfoClient) UserFees(ctx context.Context, user string) (UserFeesResponse, error) {
	var out UserFeesResponse
	if err := c.postInfo(ctx, map[string]any{"type": "userFees", "user": user}, &out); err != nil {
		return UserFeesResponse{}, err
	}
	return out, nil
}

// PortfolioPoint 描述 Hyperliquid portfolio 历史曲线单点 [timestampMs, valueStr]。
type PortfolioPoint struct {
	TimestampMs int64
	Value       string
}

// UnmarshalJSON 解码 HL 二元数组 [1797925529429, "48202.07"]。
func (p *PortfolioPoint) UnmarshalJSON(data []byte) error {
	var raw [2]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("hlsdk: decode portfolio point: %w", err)
	}
	if err := json.Unmarshal(raw[0], &p.TimestampMs); err != nil {
		return fmt.Errorf("hlsdk: decode portfolio point ts: %w", err)
	}
	if err := json.Unmarshal(raw[1], &p.Value); err != nil {
		return fmt.Errorf("hlsdk: decode portfolio point value: %w", err)
	}
	return nil
}

// PortfolioPeriod 描述单个统计周期（week / month / perpMonth 等）的权益与盈亏曲线。
type PortfolioPeriod struct {
	AccountValueHistory []PortfolioPoint `json:"accountValueHistory"`
	PnlHistory          []PortfolioPoint `json:"pnlHistory"`
	Vlm                 string           `json:"vlm"`
}

// PortfolioResponse 为 periodName -> PortfolioPeriod 的映射（固定 20 weight）。
type PortfolioResponse map[string]PortfolioPeriod

// Portfolio 查询用户多周期账户权益、盈亏曲线与成交量（固定 20 weight，无条数附加费）。
func (c *InfoClient) Portfolio(ctx context.Context, user string) (PortfolioResponse, error) {
	var pairs [][2]json.RawMessage
	if err := c.postInfo(ctx, map[string]any{"type": "portfolio", "user": user}, &pairs); err != nil {
		return nil, err
	}
	out := make(PortfolioResponse, len(pairs))
	for _, pair := range pairs {
		var name string
		if err := json.Unmarshal(pair[0], &name); err != nil {
			return nil, fmt.Errorf("hlsdk: decode portfolio period name: %w", err)
		}
		var period PortfolioPeriod
		if err := json.Unmarshal(pair[1], &period); err != nil {
			return nil, fmt.Errorf("hlsdk: decode portfolio period %s: %w", name, err)
		}
		out[name] = period
	}
	return out, nil
}

func (c *InfoClient) postInfo(ctx context.Context, payload any, out any) error {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("hlsdk: marshal info payload: %w", err)
	}

	poolRL, poolManaged := c.poolManagedLimiter()
	weight := infoPayloadWeight(payload)

	var lastErr error
	for attempt := 0; attempt <= c.retry.MaxRetries; attempt++ {
		if errCtx := ctx.Err(); errCtx != nil {
			return fmt.Errorf("hlsdk: info request cancelled: %w", errCtx)
		}
		reqCtx := ctx
		if poolManaged {
			var acqErr error
			reqCtx, acqErr = poolRL.Acquire(ctx, weight)
			if acqErr != nil {
				return fmt.Errorf("hlsdk: acquire pool slot: %w", acqErr)
			}
			reqCtx = netpool.WithRequestWeight(reqCtx, weight)
		} else {
			if rlErr := c.waitRateLimit(ctx); rlErr != nil {
				return rlErr
			}
		}
		errDo := c.doInfoOnce(reqCtx, bodyBytes, out)
		if errDo == nil {
			return nil
		}
		lastErr = errDo
		var apiErr *InfoAPIError
		if errors.As(errDo, &apiErr) && apiErr.StatusCode == http.StatusTooManyRequests {
			if !poolManaged {
				c.noteRateLimit429(apiErr.RetryAfter)
			}
		} else if isConnResetOrEOF(errDo) {
			c.httpClient.CloseIdleConnections()
		}
		if attempt >= c.retry.MaxRetries || !IsTransientError(errDo) {
			return errDo
		}
		delay := min(c.retry.BaseDelay<<attempt, c.retry.MaxDelay)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("hlsdk: info retry cancelled: %w", ctx.Err())
		case <-timer.C:
		}
	}
	return lastErr
}

func (c *InfoClient) doInfoOnce(ctx context.Context, bodyBytes []byte, out any) (retErr error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.infoURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("hlsdk: build info request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("hlsdk: send info request: %w", err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("hlsdk: close info response body: %w", closeErr)
		}
	}()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("hlsdk: read info response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var retryAfter time.Duration
		if ra := strings.TrimSpace(resp.Header.Get("Retry-After")); ra != "" {
			if secs, pErr := strconv.Atoi(ra); pErr == nil && secs > 0 {
				retryAfter = time.Duration(secs) * time.Second
			}
		}
		return &InfoAPIError{
			StatusCode: resp.StatusCode,
			Body:       string(respBytes),
			RetryAfter: retryAfter,
		}
	}
	if out != nil && len(bytes.TrimSpace(respBytes)) > 0 {
		if err := json.Unmarshal(respBytes, out); err != nil {
			return fmt.Errorf("hlsdk: decode info response: %w", err)
		}
	}
	return nil
}
