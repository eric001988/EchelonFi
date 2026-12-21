package trade_collector

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
)

// HLMarketSource 基于 pkg/hlsdk 封装真实 Hyperliquid WS/REST 行情采集源。
type HLMarketSource struct {
	apiURL string
	wsURL  string
	info   *hlsdk.InfoClient

	mu     sync.Mutex
	cancel context.CancelFunc
	client *hlsdk.WSClient
	wg     sync.WaitGroup
}

// NewHLMarketSource 创建基于 pkg/hlsdk 的 Hyperliquid 行情源。
func NewHLMarketSource(apiURL, wsURL string) *HLMarketSource {
	return &HLMarketSource{
		apiURL: apiURL,
		wsURL:  wsURL,
		info:   hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: apiURL}),
	}
}

// ResolveAllPerpAssets 拉取原生与全部 HIP-3 perpDexs 全量活跃永续合约元数据。
func (s *HLMarketSource) ResolveAllPerpAssets(ctx context.Context, network string) ([]UniverseCoin, error) {
	assets, err := s.info.ResolveAllPerpAssets(ctx)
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

// CandleSnapshot 拉取指定币种与周期的 K 线快照。
func (s *HLMarketSource) CandleSnapshot(ctx context.Context, network, coin, interval string, startMs, endMs int64) ([]MarketCandle, error) {
	raw, err := s.info.CandleSnapshot(ctx, hlsdk.CandleSnapshotParams{
		Coin:      coin,
		Interval:  interval,
		StartTime: startMs,
		EndTime:   endMs,
	})
	if err != nil {
		return nil, fmt.Errorf("hlsdk candle snapshot %s %s: %w", coin, interval, err)
	}
	nowMs := time.Now().UnixMilli()
	out := make([]MarketCandle, 0, len(raw))
	for _, c := range raw {
		open, errO := decimal.NewFromString(strings.TrimSpace(c.O))
		high, errH := decimal.NewFromString(strings.TrimSpace(c.H))
		low, errL := decimal.NewFromString(strings.TrimSpace(c.L))
		closePx, errC := decimal.NewFromString(strings.TrimSpace(c.C))
		vol, errV := decimal.NewFromString(strings.TrimSpace(c.V))
		if errO != nil || errH != nil || errL != nil || errC != nil || errV != nil {
			continue
		}
		var closed uint8
		if c.TClose <= nowMs {
			closed = 1
		}
		out = append(out, MarketCandle{
			Network:      network,
			Coin:         coin,
			Interval:     interval,
			OpenTimeMs:   c.T,
			CloseTimeMs:  c.TClose,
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
	return out, nil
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
			slog.Default().Warn("trade_collector ws loop exited", slog.String("error", err.Error()))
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
