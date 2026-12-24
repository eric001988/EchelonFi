// Package marketcandles 提供 Hyperliquid 之外的多渠道（Binance Futures、Bybit Linear、OKX Swap）
// 只读永续 K 线回退与历史深度补充客户端。
package marketcandles

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"echelonfi/pkg/netpool"
	"github.com/shopspring/decimal"
)

const (
	// ChannelBinanceFutures 为 Binance USDT 永续合约只读 K 线渠道。
	ChannelBinanceFutures = "binance_futures"
	// ChannelBybitLinear 为 Bybit Linear 永续合约只读 K 线渠道。
	ChannelBybitLinear = "bybit_linear"
	// ChannelOKXSwap 为 OKX USDT 永续合约只读 K 线渠道。
	ChannelOKXSwap = "okx_swap"

	// DefaultBinanceFuturesURL 为 Binance USDT-M 永续只读 API 基地址。
	DefaultBinanceFuturesURL = "https://fapi.binance.com/fapi/v1"
	// DefaultBybitURL 为 Bybit Linear 永续只读 API 基地址。
	DefaultBybitURL = "https://api.bybit.com/v5"
	// DefaultOKXURL 为 OKX 永续只读 API 基地址。
	DefaultOKXURL = "https://www.okx.com/api/v5"

	// DefaultMaxPriceDiffPct 为默认重叠参考价最大允许相对偏差（3%）。
	DefaultMaxPriceDiffPct = 0.03
	// DefaultHTTPTimeout 为外部渠道单次请求超时时间。
	DefaultHTTPTimeout = 15 * time.Second
	// DefaultCatalogTTL 为渠道符号目录与校验结果的内存缓存时长。
	DefaultCatalogTTL = time.Hour

	maxResponseBytes = 8 * 1024 * 1024
)

// Config 描述多渠道 K 线回退客户端配置。
type Config struct {
	EnabledChannels   []string
	BinanceFuturesURL string
	BybitURL          string
	OKXURL            string
	MaxPriceDiffPct   float64
	HTTPTimeout       time.Duration
	CatalogTTL        time.Duration
}

// DefaultConfig 返回默认三渠道配置。
func DefaultConfig() Config {
	return Config{
		EnabledChannels:   []string{ChannelBinanceFutures, ChannelBybitLinear, ChannelOKXSwap},
		BinanceFuturesURL: DefaultBinanceFuturesURL,
		BybitURL:          DefaultBybitURL,
		OKXURL:            DefaultOKXURL,
		MaxPriceDiffPct:   DefaultMaxPriceDiffPct,
		HTTPTimeout:       DefaultHTTPTimeout,
		CatalogTTL:        DefaultCatalogTTL,
	}
}

// LoadConfigFromEnv 从指定前缀的环境变量加载多渠道回退配置。
func LoadConfigFromEnv(prefix string) (Config, error) {
	cfg := DefaultConfig()
	p := strings.TrimRight(strings.TrimSpace(prefix), "_")

	if raw, ok := os.LookupEnv(p + "_FALLBACK_CANDLE_SOURCES"); ok {
		trimmed := strings.TrimSpace(raw)
		switch strings.ToLower(trimmed) {
		case "none", "off", "disabled":
			cfg.EnabledChannels = nil
		case "":
			// 空值保持默认三渠道。
		default:
			parts := strings.Split(trimmed, ",")
			channels := make([]string, 0, len(parts))
			seen := make(map[string]struct{}, len(parts))
			for _, part := range parts {
				ch := strings.ToLower(strings.TrimSpace(part))
				if ch == "" {
					continue
				}
				if _, dup := seen[ch]; dup {
					continue
				}
				seen[ch] = struct{}{}
				channels = append(channels, ch)
			}
			cfg.EnabledChannels = channels
		}
	}
	if v := strings.TrimSpace(os.Getenv(p + "_BINANCE_FUTURES_URL")); v != "" {
		cfg.BinanceFuturesURL = v
	}
	if v := strings.TrimSpace(os.Getenv(p + "_BYBIT_URL")); v != "" {
		cfg.BybitURL = v
	}
	if v := strings.TrimSpace(os.Getenv(p + "_OKX_URL")); v != "" {
		cfg.OKXURL = v
	}
	if v := strings.TrimSpace(os.Getenv(p + "_FALLBACK_MAX_DIFF_PCT")); v != "" {
		diff, err := strconv.ParseFloat(v, 64)
		if err != nil {
			return Config{}, fmt.Errorf("marketcandles: parse %s_FALLBACK_MAX_DIFF_PCT: %w", p, err)
		}
		cfg.MaxPriceDiffPct = diff
	}
	if v := strings.TrimSpace(os.Getenv(p + "_FALLBACK_HTTP_TIMEOUT")); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			return Config{}, fmt.Errorf("marketcandles: parse %s_FALLBACK_HTTP_TIMEOUT: %w", p, err)
		}
		cfg.HTTPTimeout = d
	}
	return cfg.Normalized()
}

// Normalized 校验并规范化配置项。
func (c Config) Normalized() (Config, error) {
	if c.BinanceFuturesURL == "" {
		c.BinanceFuturesURL = DefaultBinanceFuturesURL
	}
	c.BinanceFuturesURL = strings.TrimRight(strings.TrimSpace(c.BinanceFuturesURL), "/")
	if c.BybitURL == "" {
		c.BybitURL = DefaultBybitURL
	}
	c.BybitURL = strings.TrimRight(strings.TrimSpace(c.BybitURL), "/")
	if c.OKXURL == "" {
		c.OKXURL = DefaultOKXURL
	}
	c.OKXURL = strings.TrimRight(strings.TrimSpace(c.OKXURL), "/")

	if c.MaxPriceDiffPct <= 0 || c.MaxPriceDiffPct > 0.5 {
		return Config{}, fmt.Errorf("marketcandles: invalid max price diff pct %.4f (must be in (0, 0.5])", c.MaxPriceDiffPct)
	}
	if c.HTTPTimeout <= 0 {
		c.HTTPTimeout = DefaultHTTPTimeout
	}
	if c.CatalogTTL <= 0 {
		c.CatalogTTL = DefaultCatalogTTL
	}
	cleaned := make([]string, 0, len(c.EnabledChannels))
	seen := make(map[string]struct{}, len(c.EnabledChannels))
	for _, raw := range c.EnabledChannels {
		ch := strings.ToLower(strings.TrimSpace(raw))
		switch ch {
		case ChannelBinanceFutures, ChannelBybitLinear, ChannelOKXSwap:
			if _, dup := seen[ch]; !dup {
				seen[ch] = struct{}{}
				cleaned = append(cleaned, ch)
			}
		case "":
			continue
		default:
			return Config{}, fmt.Errorf("marketcandles: unknown fallback channel %q", raw)
		}
	}
	c.EnabledChannels = cleaned
	return c, nil
}

// Candle 描述归一化后的单根外部 K 线。
type Candle struct {
	OpenTimeMs  int64
	CloseTimeMs int64
	Open        decimal.Decimal
	High        decimal.Decimal
	Low         decimal.Decimal
	Close       decimal.Decimal
	Volume      decimal.Decimal
	QuoteVolume decimal.Decimal
	TradeCount  uint32
	Source      string
}

// PriceAnchor 为 Hyperliquid 主源参考价锚点，用于拦截同名异币或面值错配。
type PriceAnchor struct {
	OpenTimeMs int64
	Close      decimal.Decimal
	Interval   string
}

// IntervalDurationMs 返回支持周期的毫秒长度。
func IntervalDurationMs(interval string) (int64, error) {
	switch strings.TrimSpace(interval) {
	case "1m":
		return 60 * 1000, nil
	case "5m":
		return 5 * 60 * 1000, nil
	case "15m":
		return 15 * 60 * 1000, nil
	case "1h":
		return 60 * 60 * 1000, nil
	case "4h":
		return 4 * 60 * 60 * 1000, nil
	case "1d":
		return 24 * 60 * 60 * 1000, nil
	default:
		return 0, fmt.Errorf("marketcandles: unsupported candle interval %q", interval)
	}
}

// IsNativePerpCoin 判断是否为 Hyperliquid 原生永续合约（自动排除 HIP-3 与现货）。
func IsNativePerpCoin(coin string) bool {
	c := strings.TrimSpace(coin)
	if c == "" {
		return false
	}
	return !strings.ContainsAny(c, ":@/#")
}

type symbolCacheEntry struct {
	symbols   map[string]struct{}
	fetchedAt time.Time
}

type verifiedMapping struct {
	symbol    string
	fetchedAt time.Time
}

// FallbackClient 封装 Binance Futures / Bybit Linear / OKX Swap 三渠道只读 K 线回退逻辑。
type FallbackClient struct {
	cfg    Config
	client *http.Client
	nowFn  func() time.Time

	mu         sync.Mutex
	catalogs   map[string]symbolCacheEntry
	catMu      map[string]*sync.Mutex
	catFailAt  map[string]time.Time
	catFailErr map[string]error
	verified   map[string]verifiedMapping
}

// NewFallbackClient 创建多渠道 K 线回退客户端。
func NewFallbackClient(cfg Config, httpClient *http.Client) (*FallbackClient, error) {
	norm, err := cfg.Normalized()
	if err != nil {
		return nil, err
	}
	if httpClient == nil {
		poolCfg, poolErr := netpool.LoadFromEnv(netpool.FallbackEnvKey)
		if poolErr != nil {
			return nil, fmt.Errorf("marketcandles: load proxy pool: %w", poolErr)
		}
		httpClient, poolErr = netpool.NewHTTPClient(norm.HTTPTimeout, poolCfg)
		if poolErr != nil {
			return nil, fmt.Errorf("marketcandles: init proxy pool client: %w", poolErr)
		}
	}
	return &FallbackClient{
		cfg:      norm,
		client:   httpClient,
		nowFn:    time.Now,
		catalogs: make(map[string]symbolCacheEntry, 3),
		verified: make(map[string]verifiedMapping),
	}, nil
}

// Enabled 返回是否至少启用了一个外部回退渠道。
func (f *FallbackClient) Enabled() bool {
	return f != nil && len(f.cfg.EnabledChannels) > 0
}

// Channels 返回已启用的外部渠道列表副本。
func (f *FallbackClient) Channels() []string {
	if f == nil {
		return nil
	}
	out := make([]string, len(f.cfg.EnabledChannels))
	copy(out, f.cfg.EnabledChannels)
	return out
}

// FetchCandles 按配置顺序尝试外部渠道补拉 [startMs, endMs) 区间 K 线。
// 对 HIP-3、现货或关闭回退时直接返回 nil, nil。
func (f *FallbackClient) FetchCandles(
	ctx context.Context,
	coin, interval string,
	startMs, endMs int64,
	anchor PriceAnchor,
) ([]Candle, error) {
	if !f.Enabled() || !IsNativePerpCoin(coin) || startMs >= endMs {
		return nil, nil
	}
	durMs, err := IntervalDurationMs(interval)
	if err != nil {
		return nil, err
	}

	var errs []error
	for _, ch := range f.cfg.EnabledChannels {
		sym, ok, resolveErr := f.resolveAndVerify(ctx, ch, coin, anchor)
		if resolveErr != nil {
			errs = append(errs, fmt.Errorf("%s resolve %s: %w", ch, coin, resolveErr))
			continue
		}
		if !ok {
			continue
		}

		candles, fetchErr := f.fetchChannelCandles(ctx, ch, sym, interval, durMs, startMs, endMs)
		if fetchErr != nil {
			errs = append(errs, fmt.Errorf("%s fetch %s(%s) %s: %w", ch, coin, sym, interval, fetchErr))
			continue
		}
		if len(candles) > 0 {
			return candles, nil
		}
	}
	if len(errs) > 0 {
		return nil, errors.Join(errs...)
	}
	return nil, nil
}

func (f *FallbackClient) resolveAndVerify(ctx context.Context, channel, coin string, anchor PriceAnchor) (string, bool, error) {
	candidates := candidateSymbols(channel, coin)
	if len(candidates) == 0 {
		return "", false, nil
	}

	cacheKey := channel + "|" + coin
	now := f.nowFn()
	f.mu.Lock()
	if vm, ok := f.verified[cacheKey]; ok && now.Sub(vm.fetchedAt) < f.cfg.CatalogTTL {
		f.mu.Unlock()
		return vm.symbol, vm.symbol != "", nil
	}
	f.mu.Unlock()

	catalog, err := f.loadCatalog(ctx, channel)
	if err != nil {
		return "", false, err
	}

	var matched string
	for _, cand := range candidates {
		if _, exists := catalog[cand]; exists {
			matched = cand
			break
		}
	}
	if matched == "" {
		f.mu.Lock()
		f.verified[cacheKey] = verifiedMapping{symbol: "", fetchedAt: now}
		f.mu.Unlock()
		return "", false, nil
	}

	if anchor.OpenTimeMs > 0 && anchor.Close.IsPositive() {
		anchorIv := strings.TrimSpace(anchor.Interval)
		if anchorIv == "" {
			anchorIv = "1h"
		}
		anchorDurMs, ivErr := IntervalDurationMs(anchorIv)
		if ivErr != nil {
			return "", false, ivErr
		}
		refEnd := anchor.OpenTimeMs + anchorDurMs
		refs, refErr := f.fetchChannelCandles(ctx, channel, matched, anchorIv, anchorDurMs, anchor.OpenTimeMs, refEnd)
		if refErr != nil {
			return "", false, fmt.Errorf("verify anchor: %w", refErr)
		}
		var refClose decimal.Decimal
		foundAnchor := false
		for _, r := range refs {
			if r.OpenTimeMs == anchor.OpenTimeMs && r.Close.IsPositive() {
				refClose = r.Close
				foundAnchor = true
				break
			}
		}
		if !foundAnchor {
			// 未取到参考根时宁可拒用该渠道，防止同名异币错配。
			return "", false, nil
		}
		diffPct, _ := refClose.Sub(anchor.Close).Abs().Div(anchor.Close).Float64()
		if diffPct > f.cfg.MaxPriceDiffPct {
			f.mu.Lock()
			f.verified[cacheKey] = verifiedMapping{symbol: "", fetchedAt: now}
			f.mu.Unlock()
			return "", false, nil
		}
		f.mu.Lock()
		f.verified[cacheKey] = verifiedMapping{symbol: matched, fetchedAt: now}
		f.mu.Unlock()
		return matched, true, nil
	}

	return matched, true, nil
}

// candidateSymbols 仅返回 1:1 同面值映射候选（k<X> -> 1000<X>USDT，<X> -> <X>USDT / <X>-USDT-SWAP），
// 杜绝跨面值换算失真。
func candidateSymbols(channel, coin string) []string {
	c := strings.TrimSpace(coin)
	if c == "" {
		return nil
	}
	isKilo := len(c) > 1 && c[0] == 'k' && isUpperAlnum(c[1:])
	upper := strings.ToUpper(c)

	switch channel {
	case ChannelBinanceFutures, ChannelBybitLinear:
		if isKilo {
			return []string{"1000" + c[1:] + "USDT"}
		}
		return []string{upper + "USDT"}
	case ChannelOKXSwap:
		if isKilo {
			return nil
		}
		return []string{upper + "-USDT-SWAP"}
	default:
		return nil
	}
}

func isUpperAlnum(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		b := s[i]
		if !((b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')) {
			return false
		}
	}
	return true
}

func (f *FallbackClient) channelLock(channel string) *sync.Mutex {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.catMu == nil {
		f.catMu = make(map[string]*sync.Mutex)
	}
	m, ok := f.catMu[channel]
	if !ok {
		m = &sync.Mutex{}
		f.catMu[channel] = m
	}
	return m
}

func (f *FallbackClient) loadCatalog(ctx context.Context, channel string) (map[string]struct{}, error) {
	const failCooldown = 5 * time.Minute
	chMu := f.channelLock(channel)
	chMu.Lock()
	defer chMu.Unlock()

	now := f.nowFn()
	f.mu.Lock()
	if entry, ok := f.catalogs[channel]; ok && now.Sub(entry.fetchedAt) < f.cfg.CatalogTTL {
		f.mu.Unlock()
		return entry.symbols, nil
	}
	if failAt, ok := f.catFailAt[channel]; ok && now.Sub(failAt) < failCooldown {
		prevErr := f.catFailErr[channel]
		f.mu.Unlock()
		if prevErr != nil {
			return nil, fmt.Errorf("fallback %s catalog in cooldown: %w", channel, prevErr)
		}
		return nil, fmt.Errorf("fallback %s catalog in cooldown", channel)
	}
	f.mu.Unlock()

	var (
		syms map[string]struct{}
		err  error
	)
	switch channel {
	case ChannelBinanceFutures:
		syms, err = f.fetchBinanceSymbols(ctx)
	case ChannelBybitLinear:
		syms, err = f.fetchBybitSymbols(ctx)
	case ChannelOKXSwap:
		syms, err = f.fetchOKXSymbols(ctx)
	default:
		return nil, fmt.Errorf("marketcandles: unsupported channel %q", channel)
	}
	if err != nil {
		f.mu.Lock()
		if f.catFailAt == nil {
			f.catFailAt = make(map[string]time.Time)
			f.catFailErr = make(map[string]error)
		}
		f.catFailAt[channel] = now
		f.catFailErr[channel] = err
		f.mu.Unlock()
		return nil, err
	}

	f.mu.Lock()
	f.catalogs[channel] = symbolCacheEntry{symbols: syms, fetchedAt: now}
	delete(f.catFailAt, channel)
	delete(f.catFailErr, channel)
	f.mu.Unlock()
	return syms, nil
}

func (f *FallbackClient) fetchBinanceSymbols(ctx context.Context) (map[string]struct{}, error) {
	body, err := f.getJSON(ctx, f.cfg.BinanceFuturesURL+"/exchangeInfo")
	if err != nil {
		return nil, err
	}
	var resp struct {
		Symbols []struct {
			Symbol       string `json:"symbol"`
			ContractType string `json:"contractType"`
			QuoteAsset   string `json:"quoteAsset"`
			Status       string `json:"status"`
		} `json:"symbols"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, fmt.Errorf("decode binance exchangeInfo: %w", err)
	}
	syms := make(map[string]struct{}, len(resp.Symbols))
	for _, s := range resp.Symbols {
		if s.ContractType == "PERPETUAL" && s.QuoteAsset == "USDT" && s.Symbol != "" {
			if s.Status == "" || s.Status == "TRADING" {
				syms[s.Symbol] = struct{}{}
			}
		}
	}
	return syms, nil
}

func (f *FallbackClient) fetchBybitSymbols(ctx context.Context) (map[string]struct{}, error) {
	syms := make(map[string]struct{}, 512)
	cursor := ""
	for range 20 {
		q := url.Values{}
		q.Set("category", "linear")
		q.Set("limit", "1000")
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		body, err := f.getJSON(ctx, f.cfg.BybitURL+"/market/instruments-info?"+q.Encode())
		if err != nil {
			return nil, err
		}
		var resp struct {
			RetCode int    `json:"retCode"`
			RetMsg  string `json:"retMsg"`
			Result  struct {
				NextPageCursor string `json:"nextPageCursor"`
				List           []struct {
					Symbol       string `json:"symbol"`
					QuoteCoin    string `json:"quoteCoin"`
					ContractType string `json:"contractType"`
					Status       string `json:"status"`
				} `json:"list"`
			} `json:"result"`
		}
		if err := json.Unmarshal(body, &resp); err != nil {
			return nil, fmt.Errorf("decode bybit instruments-info: %w", err)
		}
		if resp.RetCode != 0 {
			return nil, fmt.Errorf("bybit instruments-info retCode=%d: %s", resp.RetCode, resp.RetMsg)
		}
		for _, item := range resp.Result.List {
			if item.QuoteCoin == "USDT" && (item.ContractType == "" || item.ContractType == "LinearPerpetual") {
				if item.Status == "" || item.Status == "Trading" {
					syms[item.Symbol] = struct{}{}
				}
			}
		}
		if resp.Result.NextPageCursor == "" || resp.Result.NextPageCursor == cursor {
			break
		}
		cursor = resp.Result.NextPageCursor
	}
	return syms, nil
}

func (f *FallbackClient) fetchOKXSymbols(ctx context.Context) (map[string]struct{}, error) {
	body, err := f.getJSON(ctx, f.cfg.OKXURL+"/public/instruments?instType=SWAP")
	if err != nil {
		return nil, err
	}
	var resp struct {
		Code string `json:"code"`
		Msg  string `json:"msg"`
		Data []struct {
			InstID    string `json:"instId"`
			SettleCcy string `json:"settleCcy"`
			State     string `json:"state"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return nil, fmt.Errorf("decode okx instruments: %w", err)
	}
	if resp.Code != "" && resp.Code != "0" {
		return nil, fmt.Errorf("okx instruments code=%s: %s", resp.Code, resp.Msg)
	}
	syms := make(map[string]struct{}, len(resp.Data))
	for _, item := range resp.Data {
		if item.SettleCcy == "USDT" && item.InstID != "" && (item.State == "" || item.State == "live") {
			syms[item.InstID] = struct{}{}
		}
	}
	return syms, nil
}

func (f *FallbackClient) fetchChannelCandles(
	ctx context.Context,
	channel, symbol, interval string,
	durMs, startMs, endMs int64,
) ([]Candle, error) {
	switch channel {
	case ChannelBinanceFutures:
		return f.fetchBinanceCandles(ctx, symbol, interval, durMs, startMs, endMs)
	case ChannelBybitLinear:
		return f.fetchBybitCandles(ctx, symbol, interval, durMs, startMs, endMs)
	case ChannelOKXSwap:
		return f.fetchOKXCandles(ctx, symbol, interval, durMs, startMs, endMs)
	default:
		return nil, fmt.Errorf("marketcandles: unsupported channel %q", channel)
	}
}

func (f *FallbackClient) fetchBinanceCandles(
	ctx context.Context,
	symbol, interval string,
	durMs, startMs, endMs int64,
) ([]Candle, error) {
	const pageLimit = 1500
	cur := startMs
	byOpen := make(map[int64]Candle)
	for cur < endMs {
		q := url.Values{}
		q.Set("symbol", symbol)
		q.Set("interval", interval)
		q.Set("startTime", strconv.FormatInt(cur, 10))
		q.Set("endTime", strconv.FormatInt(endMs-1, 10))
		q.Set("limit", strconv.Itoa(pageLimit))

		body, err := f.getJSON(ctx, f.cfg.BinanceFuturesURL+"/klines?"+q.Encode())
		if err != nil {
			return nil, err
		}
		var rows [][]json.RawMessage
		if err := json.Unmarshal(body, &rows); err != nil {
			return nil, fmt.Errorf("decode binance klines: %w", err)
		}
		if len(rows) == 0 {
			break
		}
		var maxOpen int64 = -1
		for _, r := range rows {
			if len(r) < 9 {
				continue
			}
			var openMs int64
			if err := json.Unmarshal(r[0], &openMs); err != nil {
				continue
			}
			if openMs < startMs || openMs >= endMs {
				continue
			}
			openPx, ok1 := parseJSONDecimal(r[1])
			highPx, ok2 := parseJSONDecimal(r[2])
			lowPx, ok3 := parseJSONDecimal(r[3])
			closePx, ok4 := parseJSONDecimal(r[4])
			vol, ok5 := parseJSONDecimal(r[5])
			qVol, ok6 := parseJSONDecimal(r[7])
			if !ok1 || !ok2 || !ok3 || !ok4 || !ok5 {
				continue
			}
			if !ok6 {
				qVol = vol.Mul(closePx)
			}
			var nTrades int64
			_ = json.Unmarshal(r[8], &nTrades)
			byOpen[openMs] = Candle{
				OpenTimeMs:  openMs,
				CloseTimeMs: openMs + durMs,
				Open:        openPx,
				High:        highPx,
				Low:         lowPx,
				Close:       closePx,
				Volume:      vol,
				QuoteVolume: qVol,
				TradeCount:  uint32(max(nTrades, 0)), //nolint:gosec // 成交笔数远小于 uint32 上限
				Source:      "binance_futures_backfill",
			}
			if openMs > maxOpen {
				maxOpen = openMs
			}
		}
		if len(rows) < pageLimit || maxOpen < 0 || maxOpen+durMs <= cur {
			break
		}
		cur = maxOpen + durMs
	}
	return sortedCandles(byOpen), nil
}

func bybitInterval(interval string) (string, bool) {
	switch interval {
	case "1m":
		return "1", true
	case "5m":
		return "5", true
	case "15m":
		return "15", true
	case "1h":
		return "60", true
	case "4h":
		return "240", true
	case "1d":
		return "D", true
	default:
		return "", false
	}
}

func (f *FallbackClient) fetchBybitCandles(
	ctx context.Context,
	symbol, interval string,
	durMs, startMs, endMs int64,
) ([]Candle, error) {
	bybitIv, ok := bybitInterval(interval)
	if !ok {
		return nil, fmt.Errorf("marketcandles: unsupported bybit interval %q", interval)
	}
	const pageLimit = 1000
	pageEnd := endMs - 1
	byOpen := make(map[int64]Candle)
	for pageEnd >= startMs {
		q := url.Values{}
		q.Set("category", "linear")
		q.Set("symbol", symbol)
		q.Set("interval", bybitIv)
		q.Set("start", strconv.FormatInt(startMs, 10))
		q.Set("end", strconv.FormatInt(pageEnd, 10))
		q.Set("limit", strconv.Itoa(pageLimit))

		body, err := f.getJSON(ctx, f.cfg.BybitURL+"/market/kline?"+q.Encode())
		if err != nil {
			return nil, err
		}
		var resp struct {
			RetCode int    `json:"retCode"`
			RetMsg  string `json:"retMsg"`
			Result  struct {
				List [][]string `json:"list"`
			} `json:"result"`
		}
		if err := json.Unmarshal(body, &resp); err != nil {
			return nil, fmt.Errorf("decode bybit kline: %w", err)
		}
		if resp.RetCode != 0 {
			return nil, fmt.Errorf("bybit kline retCode=%d: %s", resp.RetCode, resp.RetMsg)
		}
		rows := resp.Result.List
		if len(rows) == 0 {
			break
		}
		minOpen := int64(1<<62 - 1)
		for _, r := range rows {
			if len(r) < 6 {
				continue
			}
			openMs, errT := strconv.ParseInt(r[0], 10, 64)
			if errT != nil {
				continue
			}
			if openMs < minOpen {
				minOpen = openMs
			}
			if openMs < startMs || openMs >= endMs {
				continue
			}
			openPx, err1 := decimal.NewFromString(r[1])
			highPx, err2 := decimal.NewFromString(r[2])
			lowPx, err3 := decimal.NewFromString(r[3])
			closePx, err4 := decimal.NewFromString(r[4])
			vol, err5 := decimal.NewFromString(r[5])
			if err1 != nil || err2 != nil || err3 != nil || err4 != nil || err5 != nil {
				continue
			}
			qVol := vol.Mul(closePx)
			if len(r) >= 7 {
				if parsed, errQ := decimal.NewFromString(r[6]); errQ == nil {
					qVol = parsed
				}
			}
			byOpen[openMs] = Candle{
				OpenTimeMs:  openMs,
				CloseTimeMs: openMs + durMs,
				Open:        openPx,
				High:        highPx,
				Low:         lowPx,
				Close:       closePx,
				Volume:      vol,
				QuoteVolume: qVol,
				Source:      "bybit_linear_backfill",
			}
		}
		if len(rows) < pageLimit || minOpen == int64(1<<62-1) || minOpen-1 >= pageEnd {
			break
		}
		pageEnd = minOpen - 1
	}
	return sortedCandles(byOpen), nil
}

func okxInterval(interval string) (string, bool) {
	switch interval {
	case "1m":
		return "1m", true
	case "5m":
		return "5m", true
	case "15m":
		return "15m", true
	case "1h":
		return "1H", true
	case "4h":
		return "4H", true
	case "1d":
		return "1D", true
	default:
		return "", false
	}
}

func (f *FallbackClient) fetchOKXCandles(
	ctx context.Context,
	instID, interval string,
	durMs, startMs, endMs int64,
) ([]Candle, error) {
	bar, ok := okxInterval(interval)
	if !ok {
		return nil, fmt.Errorf("marketcandles: unsupported okx interval %q", interval)
	}
	const pageLimit = 100
	afterMs := endMs
	byOpen := make(map[int64]Candle)
	for afterMs > startMs {
		q := url.Values{}
		q.Set("instId", instID)
		q.Set("bar", bar)
		q.Set("after", strconv.FormatInt(afterMs, 10))
		q.Set("limit", strconv.Itoa(pageLimit))

		body, err := f.getJSON(ctx, f.cfg.OKXURL+"/market/history-candles?"+q.Encode())
		if err != nil {
			return nil, err
		}
		var resp struct {
			Code string     `json:"code"`
			Msg  string     `json:"msg"`
			Data [][]string `json:"data"`
		}
		if err := json.Unmarshal(body, &resp); err != nil {
			return nil, fmt.Errorf("decode okx history-candles: %w", err)
		}
		if resp.Code != "" && resp.Code != "0" {
			return nil, fmt.Errorf("okx history-candles code=%s: %s", resp.Code, resp.Msg)
		}
		if len(resp.Data) == 0 {
			break
		}
		minOpen := int64(1<<62 - 1)
		for _, r := range resp.Data {
			if len(r) < 6 {
				continue
			}
			openMs, errT := strconv.ParseInt(r[0], 10, 64)
			if errT != nil {
				continue
			}
			if openMs < minOpen {
				minOpen = openMs
			}
			if openMs < startMs || openMs >= endMs {
				continue
			}
			openPx, err1 := decimal.NewFromString(r[1])
			highPx, err2 := decimal.NewFromString(r[2])
			lowPx, err3 := decimal.NewFromString(r[3])
			closePx, err4 := decimal.NewFromString(r[4])
			vol, err5 := decimal.NewFromString(r[5])
			if err1 != nil || err2 != nil || err3 != nil || err4 != nil || err5 != nil {
				continue
			}
			qVol := vol.Mul(closePx)
			if len(r) >= 8 {
				if parsed, errQ := decimal.NewFromString(r[7]); errQ == nil {
					qVol = parsed
				}
			}
			byOpen[openMs] = Candle{
				OpenTimeMs:  openMs,
				CloseTimeMs: openMs + durMs,
				Open:        openPx,
				High:        highPx,
				Low:         lowPx,
				Close:       closePx,
				Volume:      vol,
				QuoteVolume: qVol,
				Source:      "okx_swap_backfill",
			}
		}
		if len(resp.Data) < pageLimit || minOpen == int64(1<<62-1) || minOpen >= afterMs || minOpen < startMs {
			break
		}
		afterMs = minOpen
	}
	return sortedCandles(byOpen), nil
}

func (f *FallbackClient) getJSON(ctx context.Context, rawURL string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	resp, err := f.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("http get: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
		return nil, fmt.Errorf("http status %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("read response: %w", err)
	}
	return data, nil
}

func parseJSONDecimal(raw json.RawMessage) (decimal.Decimal, bool) {
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return decimal.Zero, false
	}
	d, err := decimal.NewFromString(strings.TrimSpace(s))
	if err != nil {
		return decimal.Zero, false
	}
	return d, true
}

func sortedCandles(byOpen map[int64]Candle) []Candle {
	if len(byOpen) == 0 {
		return nil
	}
	out := make([]Candle, 0, len(byOpen))
	for _, c := range byOpen {
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b Candle) int {
		switch {
		case a.OpenTimeMs < b.OpenTimeMs:
			return -1
		case a.OpenTimeMs > b.OpenTimeMs:
			return 1
		default:
			return 0
		}
	})
	return out
}
