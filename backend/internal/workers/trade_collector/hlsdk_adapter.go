package trade_collector

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"echelonfi/pkg/hlsdk"
	"echelonfi/pkg/marketcandles"
	"echelonfi/pkg/netpool"
	"github.com/shopspring/decimal"
)

// HLMarketSource 基于 pkg/hlsdk 封装真实 Hyperliquid WS/REST 行情采集源，并可选接入多渠道 K 线回退与代理池。
type HLMarketSource struct {
	apiURL   string
	wsURL    string
	optMu    sync.RWMutex
	info     *hlsdk.InfoClient
	fallback *marketcandles.FallbackClient
	logger   *slog.Logger

	mu     sync.Mutex
	cancel context.CancelFunc
	client *hlsdk.WSClient
	wg     sync.WaitGroup
}

// NewHLMarketSource 创建基于 pkg/hlsdk 的 Hyperliquid 行情源（默认直连、无外部回退）。
func NewHLMarketSource(apiURL, wsURL string) *HLMarketSource {
	return &HLMarketSource{
		apiURL: apiURL,
		wsURL:  wsURL,
		info:   hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: apiURL}),
		logger: slog.Default(),
	}
}

// NewHLMarketSourceWithOptions 创建支持多渠道 K 线回退与可选出口代理池的 Hyperliquid 行情源。
func NewHLMarketSourceWithOptions(
	apiURL, wsURL string,
	fbCfg marketcandles.Config,
	proxyCfg netpool.Config,
	logger *slog.Logger,
) *HLMarketSource {
	if logger == nil {
		logger = slog.Default()
	}
	hlHTTP, err := netpool.NewHTTPClient(hlsdk.DefaultHTTPTimeout, proxyCfg)
	if err != nil {
		logger.Warn("init trade_collector hlsdk proxy pool failed, falling back to direct", slog.String("error", err.Error()))
		hlHTTP = nil
	}
	src := &HLMarketSource{
		apiURL: apiURL,
		wsURL:  wsURL,
		info:   hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: apiURL, HTTPClient: hlHTTP}),
		logger: logger,
	}
	if len(fbCfg.EnabledChannels) > 0 {
		fbHTTP, fbHTTPErr := netpool.NewHTTPClient(fbCfg.HTTPTimeout, proxyCfg)
		if fbHTTPErr != nil {
			logger.Warn("init trade_collector fallback proxy pool failed, falling back to direct", slog.String("error", fbHTTPErr.Error()))
			fbHTTP = nil
		}
		fb, fbErr := marketcandles.NewFallbackClient(fbCfg, fbHTTP)
		if fbErr != nil {
			logger.Warn("init marketcandles fallback client failed, running HL-only", slog.String("error", fbErr.Error()))
		} else {
			src.fallback = fb
		}
	}
	return src
}

// UpdateRuntimeOptions 在运行期原子热切换外部 K 线回退渠道、价差阈值与出口代理池。
func (s *HLMarketSource) UpdateRuntimeOptions(fbCfg marketcandles.Config, proxyCfg netpool.Config) {
	hlHTTP, err := netpool.NewHTTPClient(hlsdk.DefaultHTTPTimeout, proxyCfg)
	if err != nil {
		s.logger.Warn("hot reload hlsdk proxy pool failed, keeping direct", slog.String("error", err.Error()))
		hlHTTP = nil
	}
	nextInfo := hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: s.apiURL, HTTPClient: hlHTTP})

	var nextFB *marketcandles.FallbackClient
	if len(fbCfg.EnabledChannels) > 0 {
		fbHTTP, fbHTTPErr := netpool.NewHTTPClient(fbCfg.HTTPTimeout, proxyCfg)
		if fbHTTPErr != nil {
			s.logger.Warn("hot reload fallback proxy pool failed, keeping direct", slog.String("error", fbHTTPErr.Error()))
			fbHTTP = nil
		}
		if fb, fbErr := marketcandles.NewFallbackClient(fbCfg, fbHTTP); fbErr == nil {
			nextFB = fb
		} else {
			s.logger.Warn("hot reload fallback candle client failed", slog.String("error", fbErr.Error()))
		}
	}

	s.optMu.Lock()
	s.info = nextInfo
	s.fallback = nextFB
	s.optMu.Unlock()
}

func (s *HLMarketSource) snapshotClients() (*hlsdk.InfoClient, *marketcandles.FallbackClient) {
	s.optMu.RLock()
	defer s.optMu.RUnlock()
	return s.info, s.fallback
}

// ResolveAllPerpAssets 拉取原生与全部 HIP-3 perpDexs 全量活跃永续合约元数据。
func (s *HLMarketSource) ResolveAllPerpAssets(ctx context.Context, network string) ([]UniverseCoin, error) {
	info, _ := s.snapshotClients()
	assets, err := info.ResolveAllPerpAssets(ctx)
	if err != nil {
		return nil, fmt.Errorf("hlsdk resolve all perp assets: %w", err)
	}
	out := make([]UniverseCoin, 0, len(assets))
	for _, a := range assets {
		marketType := "perp"
		tier := "full_perp_native"
		assetClass := "altcoin"
		if a.Dex != "" {
			marketType = "hip3_perp"
			tier = "full_perp_hip3"
			assetClass = "HIP-3"
		} else if a.Coin == "BTC" || a.Coin == "ETH" || a.Coin == "SOL" {
			assetClass = "major"
			tier = "core_anchor"
		}
		out = append(out, UniverseCoin{
			Network:     network,
			Coin:        a.Coin,
			Tier:        tier,
			AssetClass:  assetClass,
			Dex:         a.Dex,
			MarketType:  marketType,
			IsActive:    !a.IsDelisted,
			IsDelisted:  a.IsDelisted,
			MaxLeverage: int32(a.MaxLeverage), //nolint:gosec // 杠杆范围远小于 int32 上限
			SzDecimals:  a.SzDecimals,
		})
	}
	return out, nil
}

// CandleSnapshot 拉取指定币种与周期的 K 线快照；当主源缺口/失败且为原生永续币时自动走多渠道回退。
func (s *HLMarketSource) CandleSnapshot(ctx context.Context, network, coin, interval string, startMs, endMs int64) ([]MarketCandle, error) {
	info, fallback := s.snapshotClients()
	durMs, _ := IntervalDurationMs(interval)
	nowMs := time.Now().UnixMilli()

	raw, hlErr := info.CandleSnapshot(ctx, hlsdk.CandleSnapshotParams{
		Coin:      coin,
		Interval:  interval,
		StartTime: startMs,
		EndTime:   endMs,
	})

	var hlCandles []MarketCandle
	var earliestHL int64
	if hlErr == nil {
		hlCandles = make([]MarketCandle, 0, len(raw))
		for _, c := range raw {
			open, errO := decimal.NewFromString(strings.TrimSpace(c.O))
			high, errH := decimal.NewFromString(strings.TrimSpace(c.H))
			low, errL := decimal.NewFromString(strings.TrimSpace(c.L))
			closePx, errC := decimal.NewFromString(strings.TrimSpace(c.C))
			vol, errV := decimal.NewFromString(strings.TrimSpace(c.V))
			if errO != nil || errH != nil || errL != nil || errC != nil || errV != nil {
				continue
			}
			closeTimeMs := c.TClose
			if durMs > 0 {
				closeTimeMs = c.T + durMs
			}
			var closed uint8
			if closeTimeMs <= nowMs {
				closed = 1
			}
			if earliestHL == 0 || c.T < earliestHL {
				earliestHL = c.T
			}
			hlCandles = append(hlCandles, MarketCandle{
				Network:      network,
				Coin:         coin,
				Interval:     interval,
				OpenTimeMs:   c.T,
				CloseTimeMs:  closeTimeMs,
				Open:         open,
				High:         high,
				Low:          low,
				Close:        closePx,
				Volume:       vol,
				QuoteVolume:  vol.Mul(closePx),
				TradeCount:   uint32(max(c.N, 0)), //nolint:gosec // HL K 线成交笔数远小于 uint32 上限
				IsClosed:     closed,
				IngestedAtMs: nowMs,
				Source:       "hl_candle_snapshot",
			})
		}
	}

	canFallback := fallback != nil && fallback.Enabled() && marketcandles.IsNativePerpCoin(coin) && durMs > 0
	if !canFallback {
		if hlErr != nil {
			return nil, fmt.Errorf("hlsdk candle snapshot %s %s: %w", coin, interval, hlErr)
		}
		return hlCandles, nil
	}

	needFallback := false
	missingStart := startMs
	missingEnd := endMs
	if hlErr != nil || len(hlCandles) == 0 {
		needFallback = true
	} else if earliestHL > startMs+2*durMs {
		needFallback = true
		missingEnd = earliestHL
	}
	if !needFallback || missingStart >= missingEnd {
		return hlCandles, nil
	}

	anchor := s.buildPriceAnchor(ctx, info, coin, interval, hlCandles, nowMs)
	extRows, fbErr := fallback.FetchCandles(ctx, coin, interval, missingStart, missingEnd, anchor)
	if fbErr != nil && len(extRows) == 0 {
		if hlErr != nil {
			return nil, fmt.Errorf("hlsdk candle snapshot %s %s: %w (fallback: %v)", coin, interval, hlErr, fbErr)
		}
		s.logger.Debug("fallback candle fetch failed, returning partial HL candles",
			slog.String("coin", coin),
			slog.String("interval", interval),
			slog.String("error", fbErr.Error()),
		)
		return hlCandles, nil
	}
	if len(extRows) == 0 {
		if hlErr != nil {
			return nil, fmt.Errorf("hlsdk candle snapshot %s %s: %w", coin, interval, hlErr)
		}
		return hlCandles, nil
	}
	if hlErr != nil {
		s.logger.Warn("HL candle snapshot failed, served from fallback channel",
			slog.String("coin", coin),
			slog.String("interval", interval),
			slog.String("source", extRows[0].Source),
			slog.Int("bars", len(extRows)),
			slog.String("hl_error", hlErr.Error()),
		)
	}

	// 按 OpenTimeMs 合并，严格保持 Hyperliquid 原生根优先。
	merged := make(map[int64]MarketCandle, len(hlCandles)+len(extRows))
	for _, r := range extRows {
		var closed uint8
		if r.CloseTimeMs <= nowMs {
			closed = 1
		}
		merged[r.OpenTimeMs] = MarketCandle{
			Network:      network,
			Coin:         coin,
			Interval:     interval,
			OpenTimeMs:   r.OpenTimeMs,
			CloseTimeMs:  r.CloseTimeMs,
			Open:         r.Open,
			High:         r.High,
			Low:          r.Low,
			Close:        r.Close,
			Volume:       r.Volume,
			QuoteVolume:  r.QuoteVolume,
			TradeCount:   r.TradeCount,
			IsClosed:     closed,
			IngestedAtMs: nowMs,
			Source:       r.Source,
		}
	}
	for _, c := range hlCandles {
		merged[c.OpenTimeMs] = c
	}
	out := make([]MarketCandle, 0, len(merged))
	for _, c := range merged {
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b MarketCandle) int {
		switch {
		case a.OpenTimeMs < b.OpenTimeMs:
			return -1
		case a.OpenTimeMs > b.OpenTimeMs:
			return 1
		default:
			return 0
		}
	})
	return out, nil
}

func (s *HLMarketSource) buildPriceAnchor(ctx context.Context, info *hlsdk.InfoClient, coin, interval string, hlCandles []MarketCandle, nowMs int64) marketcandles.PriceAnchor {
	if len(hlCandles) > 0 {
		earliest := hlCandles[0]
		for _, c := range hlCandles[1:] {
			if c.OpenTimeMs < earliest.OpenTimeMs {
				earliest = c
			}
		}
		if earliest.Close.IsPositive() {
			return marketcandles.PriceAnchor{
				OpenTimeMs: earliest.OpenTimeMs,
				Close:      earliest.Close,
				Interval:   interval,
			}
		}
	}
	// HL 当前窗为空时，拉取最近 3h 的 1h K 线作为参考价锚点校验外部渠道价格一致性。
	raw, err := info.CandleSnapshot(ctx, hlsdk.CandleSnapshotParams{
		Coin:      coin,
		Interval:  "1h",
		StartTime: nowMs - 3*60*60*1000,
		EndTime:   nowMs,
	})
	if err != nil || len(raw) == 0 {
		return marketcandles.PriceAnchor{}
	}
	for i := len(raw) - 1; i >= 0; i-- {
		c := raw[i]
		if c.T+60*60*1000 > nowMs {
			continue
		}
		if closePx, parseErr := decimal.NewFromString(strings.TrimSpace(c.C)); parseErr == nil && closePx.IsPositive() {
			return marketcandles.PriceAnchor{
				OpenTimeMs: c.T,
				Close:      closePx,
				Interval:   "1h",
			}
		}
	}
	return marketcandles.PriceAnchor{}
}

// SubscribeTrades 启动 WS 连接并订阅指定币种 trades 频道。
func (s *HLMarketSource) SubscribeTrades(ctx context.Context, coins []string, onTrade func(MarketTrade)) error {
	s.mu.Lock()
	if s.cancel != nil {
		s.cancel()
	}
	wsCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	s.cancel = cancel
	client := hlsdk.NewWSClient(hlsdk.WSConfig{
		URL: s.wsURL,
		OnMessage: func(msg hlsdk.WSMessage) {
			if msg.Channel != "trades" {
				return
			}
			trades, err := ParseWSTrades(DefaultNetwork, msg.Data, time.Now().UnixMilli(), false)
			if err != nil {
				return
			}
			for _, t := range trades {
				onTrade(t)
			}
		},
	})
	s.client = client
	s.mu.Unlock()

	for _, coin := range coins {
		if err := client.Subscribe(ctx, hlsdk.TradesSubscription(coin)); err != nil {
			return fmt.Errorf("subscribe trades %s: %w", coin, err)
		}
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		if err := client.Run(wsCtx); err != nil && wsCtx.Err() == nil {
			s.logger.Warn("trade_collector ws loop exited", slog.String("error", err.Error()))
		}
	}()
	return nil
}

// UnsubscribeAll 取消 WS 循环并等待 readLoop 完全退出。
func (s *HLMarketSource) UnsubscribeAll(ctx context.Context) error {
	s.mu.Lock()
	cancel := s.cancel
	s.cancel = nil
	s.client = nil
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	done := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("wait hlsdk ws shutdown: %w", ctx.Err())
	}
}
