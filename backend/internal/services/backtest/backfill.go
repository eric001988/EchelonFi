package backtest

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/pkg/hlsdk"
	"echelonfi/pkg/marketcandles"
	"echelonfi/pkg/netpool"
	"github.com/shopspring/decimal"
)

// HLHistoryBackfiller 默认接 pkg/hlsdk 只读 REST，当本地 CH 缺锦鲤历史成交或 K 线时在线补拉；
// 原生永续 K 线出现缺口时自动共用 pkg/marketcandles 回退多渠道补充。
type HLHistoryBackfiller struct {
	mainnet  *hlsdk.InfoClient
	testnet  *hlsdk.InfoClient
	fallback *marketcandles.FallbackClient
	logger   *slog.Logger

	mu      sync.Mutex
	fetched map[string]struct{}
}

// NewHLHistoryBackfiller 构造基于 Hyperliquid 只读 REST 的历史补拉器。
// 任一网络客户端为空时按默认只读配置延迟初始化。
func NewHLHistoryBackfiller(mainnet, testnet *hlsdk.InfoClient, logger *slog.Logger) *HLHistoryBackfiller {
	if logger == nil {
		logger = slog.Default()
	}
	fbCfg, err := marketcandles.LoadConfigFromEnv("TRADE_COLLECTOR")
	if err != nil {
		logger.Warn("load fallback candle config failed, using defaults", slog.String("error", err.Error()))
		fbCfg = marketcandles.DefaultConfig()
	}
	var fb *marketcandles.FallbackClient
	if len(fbCfg.EnabledChannels) > 0 {
		var fbHTTP *http.Client
		if poolCfg, poolErr := netpool.LoadFromEnv(netpool.FallbackEnvKey); poolErr == nil && poolCfg.Enabled() {
			if cli, cliErr := netpool.NewHTTPClient(fbCfg.HTTPTimeout, poolCfg); cliErr == nil {
				fbHTTP = cli
			}
		}
		fbClient, fbErr := marketcandles.NewFallbackClient(fbCfg, fbHTTP)
		if fbErr != nil {
			logger.Warn("init fallback candle client failed, running HL-only backfill", slog.String("error", fbErr.Error()))
		} else {
			fb = fbClient
		}
	}
	return &HLHistoryBackfiller{
		mainnet:  mainnet,
		testnet:  testnet,
		fallback: fb,
		logger:   logger,
		fetched:  make(map[string]struct{}),
	}
}

func (b *HLHistoryBackfiller) clientFor(network string) (*hlsdk.InfoClient, error) {
	netName := strings.ToLower(strings.TrimSpace(network))
	b.mu.Lock()
	defer b.mu.Unlock()

	if netName == "testnet" {
		if b.testnet == nil {
			b.testnet = hlsdk.NewInfoClient(hlsdk.InfoConfig{
				APIURL:     hlsdk.TestnetAPIURL,
				HTTPClient: &http.Client{Timeout: 15 * time.Second},
			})
		}
		return b.testnet, nil
	}
	if b.mainnet == nil {
		b.mainnet = hlsdk.NewInfoClient(hlsdk.InfoConfig{
			APIURL:     hlsdk.MainnetAPIURL,
			HTTPClient: &http.Client{Timeout: 15 * time.Second},
		})
	}
	return b.mainnet, nil
}

// BackfillWhaleFills 在线拉取指定锦鲤在 [fromMs, toMs] 内的聚合历史成交，并同时构造 slice 行供 CH 落盘。
func (b *HLHistoryBackfiller) BackfillWhaleFills(
	ctx context.Context,
	network, traderAddress string,
	fromMs, toMs int64,
) ([]ch.TraderFillRow, []ch.MarketTradeSliceRow, error) {
	trader := strings.ToLower(strings.TrimSpace(traderAddress))
	netName := normalizeNetwork(network)
	cacheKey := fmt.Sprintf("fills:%s:%s:%d:%d", netName, trader, fromMs, toMs)

	b.mu.Lock()
	if _, seen := b.fetched[cacheKey]; seen {
		b.mu.Unlock()
		return nil, nil, nil
	}
	b.mu.Unlock()

	cli, err := b.clientFor(netName)
	if err != nil {
		return nil, nil, err
	}
	fills, err := cli.UserFillsPaginated(ctx, hlsdk.PaginatedUserFillsParams{
		User:            trader,
		StartTime:       fromMs,
		EndTime:         toMs,
		AggregateByTime: true,
		MaxFills:        10000,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("backfill whale fills from hyperliquid (%s %s): %w", netName, trader, err)
	}

	nowMs := time.Now().UTC().UnixMilli()
	traderRows := make([]ch.TraderFillRow, 0, len(fills))
	sliceRows := make([]ch.MarketTradeSliceRow, 0, len(fills))
	for _, f := range fills {
		px, pxErr := decimal.NewFromString(f.Px)
		sz, szErr := decimal.NewFromString(f.Sz)
		if pxErr != nil || szErr != nil {
			continue
		}
		startPos, spErr := decimal.NewFromString(f.StartPosition)
		if spErr != nil {
			startPos = decimal.Zero
		}
		closedPnl, pnlErr := decimal.NewFromString(f.ClosedPnl)
		if pnlErr != nil {
			closedPnl = decimal.Zero
		}
		fee, feeErr := decimal.NewFromString(f.Fee)
		if feeErr != nil {
			fee = decimal.Zero
		}
		crossed := uint8(0)
		if f.Crossed {
			crossed = 1
		}
		notional := px.Mul(sz)
		buyer, seller, taker, maker := deriveSliceParties(f.Side, trader, f.Crossed)

		traderRows = append(traderRows, ch.TraderFillRow{
			Network:       netName,
			TraderAddress: trader,
			Tid:           f.TID,
			Oid:           f.OID,
			Coin:          f.Coin,
			MarketType:    "perp",
			Side:          f.Side,
			Dir:           f.Dir,
			Px:            px,
			Sz:            sz,
			NotionalUSD:   notional,
			StartPosition: startPos,
			ClosedPnl:     closedPnl,
			Fee:           fee,
			FeeToken:      defaultString(f.FeeToken, "USDC"),
			Crossed:       crossed,
			Hash:          f.Hash,
			IsAggregated:  1,
			FillTimeMs:    f.Time,
			IngestedAtMs:  nowMs,
			Source:        "hl_backtest_backfill",
		})
		sliceRows = append(sliceRows, ch.MarketTradeSliceRow{
			Network:      netName,
			Coin:         f.Coin,
			Tid:          f.TID,
			Side:         f.Side,
			Px:           px,
			Sz:           sz,
			NotionalUSD:  notional,
			Buyer:        buyer,
			Seller:       seller,
			TakerAddress: taker,
			MakerAddress: maker,
			Hash:         f.Hash,
			FillTimeMs:   f.Time,
			IngestedAtMs: nowMs,
			IsWSSnapshot: 0,
			Source:       "hl_backtest_backfill",
		})
	}

	b.mu.Lock()
	b.fetched[cacheKey] = struct{}{}
	b.mu.Unlock()

	b.logger.Info("backfilled whale fills from hyperliquid rest",
		slog.String("network", netName),
		slog.String("trader", trader),
		slog.Int("fills", len(traderRows)),
	)
	return traderRows, sliceRows, nil
}

// BackfillCandles 在线补拉缺失的历史 K 线数据；mainnet 原生永续存在缺口时自动回退多渠道补齐。
func (b *HLHistoryBackfiller) BackfillCandles(
	ctx context.Context,
	network, coin, interval string,
	fromMs, toMs int64,
) ([]ch.MarketCandleRow, error) {
	netName := normalizeNetwork(network)
	cacheKey := fmt.Sprintf("candles:%s:%s:%s:%d:%d", netName, coin, interval, fromMs, toMs)

	b.mu.Lock()
	if _, seen := b.fetched[cacheKey]; seen {
		b.mu.Unlock()
		return nil, nil
	}
	b.mu.Unlock()

	cli, err := b.clientFor(netName)
	if err != nil {
		return nil, err
	}
	durMs, _ := marketcandles.IntervalDurationMs(interval)
	rawCandles, hlErr := cli.CandleSnapshotPaginated(ctx, hlsdk.PaginatedCandleParams{
		Coin:      coin,
		Interval:  interval,
		StartTime: fromMs,
		EndTime:   toMs,
	})

	nowMs := time.Now().UTC().UnixMilli()
	hlRows := make([]ch.MarketCandleRow, 0, len(rawCandles))
	var earliestHL int64
	if hlErr == nil {
		for _, c := range rawCandles {
			o, oErr := decimal.NewFromString(c.O)
			h, hErr := decimal.NewFromString(c.H)
			l, lErr := decimal.NewFromString(c.L)
			cl, cErr := decimal.NewFromString(c.C)
			v, vErr := decimal.NewFromString(c.V)
			if oErr != nil || hErr != nil || lErr != nil || cErr != nil || vErr != nil {
				continue
			}
			var tradeCount uint32
			if c.N > 0 {
				tradeCount = uint32(min(c.N, int64(^uint32(0))))
			}
			closeMs := c.TClose
			if durMs > 0 {
				closeMs = c.T + durMs
			}
			if earliestHL == 0 || c.T < earliestHL {
				earliestHL = c.T
			}
			hlRows = append(hlRows, ch.MarketCandleRow{
				Network:      netName,
				Coin:         coin,
				Interval:     interval,
				OpenTimeMs:   c.T,
				CloseTimeMs:  closeMs,
				Open:         o,
				High:         h,
				Low:          l,
				Close:        cl,
				Volume:       v,
				QuoteVolume:  v.Mul(cl),
				TradeCount:   tradeCount,
				IsClosed:     1,
				IngestedAtMs: nowMs,
				Source:       "hl_backtest_backfill",
			})
		}
	}

	canFallback := netName == "mainnet" && b.fallback != nil && b.fallback.Enabled() && marketcandles.IsNativePerpCoin(coin) && durMs > 0
	var extRows []marketcandles.Candle
	if canFallback {
		needFallback := false
		missingEnd := toMs
		if hlErr != nil || len(hlRows) == 0 {
			needFallback = true
		} else if earliestHL > fromMs+2*durMs {
			needFallback = true
			missingEnd = earliestHL
		}
		if needFallback && fromMs < missingEnd {
			anchor := b.buildCandleAnchor(ctx, cli, coin, interval, hlRows, nowMs)
			var fbErr error
			extRows, fbErr = b.fallback.FetchCandles(ctx, coin, interval, fromMs, missingEnd, anchor)
			if fbErr != nil && len(extRows) == 0 {
				b.logger.Warn("backtest fallback candles failed",
					slog.String("coin", coin),
					slog.String("interval", interval),
					slog.String("error", fbErr.Error()),
				)
			}
		}
	}

	if len(hlRows) == 0 && len(extRows) == 0 && hlErr != nil {
		return nil, fmt.Errorf("backfill candles from hyperliquid (%s %s %s): %w", netName, coin, interval, hlErr)
	}

	// 按 OpenTimeMs 合并，HL 原生优先。
	merged := make(map[int64]ch.MarketCandleRow, len(hlRows)+len(extRows))
	for _, r := range extRows {
		merged[r.OpenTimeMs] = ch.MarketCandleRow{
			Network:      netName,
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
			IsClosed:     1,
			IngestedAtMs: nowMs,
			Source:       r.Source,
		}
	}
	for _, r := range hlRows {
		merged[r.OpenTimeMs] = r
	}
	rows := make([]ch.MarketCandleRow, 0, len(merged))
	for _, r := range merged {
		rows = append(rows, r)
	}
	slices.SortFunc(rows, func(a, b ch.MarketCandleRow) int {
		switch {
		case a.OpenTimeMs < b.OpenTimeMs:
			return -1
		case a.OpenTimeMs > b.OpenTimeMs:
			return 1
		default:
			return 0
		}
	})

	b.mu.Lock()
	b.fetched[cacheKey] = struct{}{}
	b.mu.Unlock()
	return rows, nil
}

func (b *HLHistoryBackfiller) buildCandleAnchor(
	ctx context.Context,
	cli *hlsdk.InfoClient,
	coin, interval string,
	hlRows []ch.MarketCandleRow,
	nowMs int64,
) marketcandles.PriceAnchor {
	if len(hlRows) > 0 {
		earliest := hlRows[0]
		for _, r := range hlRows[1:] {
			if r.OpenTimeMs < earliest.OpenTimeMs {
				earliest = r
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
	raw, err := cli.CandleSnapshot(ctx, hlsdk.CandleSnapshotParams{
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

func deriveSliceParties(side, trader string, crossed bool) (buyer, seller, taker, maker string) {
	if strings.EqualFold(side, "B") {
		buyer = trader
		if crossed {
			taker = trader
		} else {
			maker = trader
		}
	} else {
		seller = trader
		if crossed {
			taker = trader
		} else {
			maker = trader
		}
	}
	return buyer, seller, taker, maker
}

func normalizeNetwork(network string) string {
	switch strings.ToLower(strings.TrimSpace(network)) {
	case "testnet", "network_mode_testnet":
		return "testnet"
	default:
		return "mainnet"
	}
}

func defaultString(s, fallback string) string {
	if strings.TrimSpace(s) == "" {
		return fallback
	}
	return s
}
