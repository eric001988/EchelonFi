package marketcandles

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"testing"

	"github.com/shopspring/decimal"
)

func TestLoadConfigFromEnv(t *testing.T) {
	t.Setenv("TESTMC_FALLBACK_CANDLE_SOURCES", "")
	cfg, err := LoadConfigFromEnv("TESTMC")
	if err != nil {
		t.Fatalf("default LoadConfigFromEnv: %v", err)
	}
	if !slices.Equal(cfg.EnabledChannels, []string{ChannelBinanceFutures, ChannelBybitLinear, ChannelOKXSwap}) {
		t.Fatalf("unexpected default channels: %v", cfg.EnabledChannels)
	}

	t.Setenv("TESTMC_FALLBACK_CANDLE_SOURCES", "okx_swap, bybit_linear, okx_swap")
	t.Setenv("TESTMC_FALLBACK_MAX_DIFF_PCT", "0.02")
	cfg, err = LoadConfigFromEnv("TESTMC")
	if err != nil {
		t.Fatalf("custom LoadConfigFromEnv: %v", err)
	}
	if !slices.Equal(cfg.EnabledChannels, []string{ChannelOKXSwap, ChannelBybitLinear}) {
		t.Fatalf("unexpected custom channels: %v", cfg.EnabledChannels)
	}
	if cfg.MaxPriceDiffPct != 0.02 {
		t.Fatalf("unexpected MaxPriceDiffPct: %v", cfg.MaxPriceDiffPct)
	}

	t.Setenv("TESTMC_FALLBACK_CANDLE_SOURCES", "none")
	cfg, err = LoadConfigFromEnv("TESTMC")
	if err != nil {
		t.Fatalf("disabled LoadConfigFromEnv: %v", err)
	}
	if len(cfg.EnabledChannels) != 0 {
		t.Fatalf("expected empty channels when none, got %v", cfg.EnabledChannels)
	}

	t.Setenv("TESTMC_FALLBACK_CANDLE_SOURCES", "unknown_cex")
	if _, err = LoadConfigFromEnv("TESTMC"); err == nil {
		t.Fatalf("expected error for unknown channel")
	}
}

func TestFallbackClient_BinanceMappingAndCloseTimeNormalization(t *testing.T) {
	const durMs int64 = 15 * 60 * 1000
	baseMs := int64(1700000400000)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/exchangeInfo":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"symbols": []map[string]any{
					{"symbol": "1000PEPEUSDT", "contractType": "PERPETUAL", "quoteAsset": "USDT", "status": "TRADING"},
				},
			})
		case "/klines":
			if got := r.URL.Query().Get("symbol"); got != "1000PEPEUSDT" {
				t.Errorf("expected mapped symbol 1000PEPEUSDT, got %s", got)
			}
			t0 := baseMs
			t1 := baseMs + durMs
			_ = json.NewEncoder(w).Encode([][]any{
				{t0, "0.0100", "0.0105", "0.0099", "0.0102", "1000", t0 + durMs - 1, "10.2", 42},
				{t1, "0.0102", "0.0106", "0.0101", "0.0104", "2000", t1 + durMs - 1, "20.8", 55},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cfg := DefaultConfig()
	cfg.BinanceFuturesURL = srv.URL
	cfg.EnabledChannels = []string{ChannelBinanceFutures}
	cli, err := NewFallbackClient(cfg, srv.Client())
	if err != nil {
		t.Fatalf("NewFallbackClient: %v", err)
	}

	got, err := cli.FetchCandles(context.Background(), "kPEPE", "15m", baseMs, baseMs+2*durMs, PriceAnchor{
		OpenTimeMs: baseMs,
		Close:      decimal.RequireFromString("0.0102"),
		Interval:   "15m",
	})
	if err != nil {
		t.Fatalf("FetchCandles: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("expected 2 candles, got %d", len(got))
	}
	if got[0].Source != "binance_futures_backfill" {
		t.Fatalf("unexpected source: %s", got[0].Source)
	}
	if got[0].CloseTimeMs != baseMs+durMs {
		t.Fatalf("expected normalized CloseTimeMs=%d, got %d", baseMs+durMs, got[0].CloseTimeMs)
	}
	if got[1].TradeCount != 55 {
		t.Fatalf("expected trade count 55, got %d", got[1].TradeCount)
	}
}

func TestFallbackClient_PriceDiffGuardAndBybitOKXFallback(t *testing.T) {
	const durMs int64 = 15 * 60 * 1000
	baseMs := int64(1700000400000)

	binanceSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/exchangeInfo":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"symbols": []map[string]any{
					{"symbol": "NEIROUSDT", "contractType": "PERPETUAL", "quoteAsset": "USDT", "status": "TRADING"},
				},
			})
		case "/klines":
			// 价差 > 3%（1.20 vs anchor 1.00），应被拦截。
			_ = json.NewEncoder(w).Encode([][]any{
				{baseMs, "1.19", "1.21", "1.18", "1.20", "100", baseMs + durMs - 1, "120", 10},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer binanceSrv.Close()

	bybitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/market/instruments-info":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"list": []map[string]any{
						{"symbol": "NEIROUSDT", "quoteCoin": "USDT", "contractType": "LinearPerpetual", "status": "Trading"},
					},
				},
			})
		case "/market/kline":
			// Bybit 返回倒序。
			_ = json.NewEncoder(w).Encode(map[string]any{
				"retCode": 0,
				"result": map[string]any{
					"list": [][]string{
						{strconv.FormatInt(baseMs+durMs, 10), "1.00", "1.02", "0.99", "1.01", "50", "50.5"},
						{strconv.FormatInt(baseMs, 10), "0.99", "1.01", "0.98", "1.00", "60", "60.0"},
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer bybitSrv.Close()

	okxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/public/instruments":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": "0",
				"data": []map[string]any{
					{"instId": "ONLYOKX-USDT-SWAP", "settleCcy": "USDT", "state": "live"},
				},
			})
		case "/market/history-candles":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": "0",
				"data": [][]string{
					{strconv.FormatInt(baseMs, 10), "2.00", "2.10", "1.95", "2.05", "30", "30", "61.5"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer okxSrv.Close()

	cfg := DefaultConfig()
	cfg.BinanceFuturesURL = binanceSrv.URL
	cfg.BybitURL = bybitSrv.URL
	cfg.OKXURL = okxSrv.URL
	cli, err := NewFallbackClient(cfg, nil)
	if err != nil {
		t.Fatalf("NewFallbackClient: %v", err)
	}

	// Binance 价差 > 3% 被拒 -> 回退 Bybit Linear 并升序规范化。
	gotBybit, err := cli.FetchCandles(context.Background(), "NEIRO", "15m", baseMs, baseMs+2*durMs, PriceAnchor{
		OpenTimeMs: baseMs,
		Close:      decimal.RequireFromString("1.00"),
		Interval:   "15m",
	})
	if err != nil {
		t.Fatalf("FetchCandles bybit fallback: %v", err)
	}
	if len(gotBybit) != 2 || gotBybit[0].Source != "bybit_linear_backfill" {
		t.Fatalf("expected bybit fallback candles, got %+v", gotBybit)
	}
	if gotBybit[0].OpenTimeMs != baseMs || gotBybit[1].OpenTimeMs != baseMs+durMs {
		t.Fatalf("expected ascending order, got %d, %d", gotBybit[0].OpenTimeMs, gotBybit[1].OpenTimeMs)
	}

	// 仅 OKX 上线币种 -> 回退 OKX Swap。
	gotOKX, err := cli.FetchCandles(context.Background(), "ONLYOKX", "15m", baseMs, baseMs+durMs, PriceAnchor{
		OpenTimeMs: baseMs,
		Close:      decimal.RequireFromString("2.04"),
		Interval:   "15m",
	})
	if err != nil {
		t.Fatalf("FetchCandles okx fallback: %v", err)
	}
	if len(gotOKX) != 1 || gotOKX[0].Source != "okx_swap_backfill" || gotOKX[0].CloseTimeMs != baseMs+durMs {
		t.Fatalf("expected okx fallback candle, got %+v", gotOKX)
	}

	// HIP-3 与现货直接跳过。
	for _, skip := range []string{"xyz:NVDA", "@107", "PURR/USDC"} {
		res, skipErr := cli.FetchCandles(context.Background(), skip, "15m", baseMs, baseMs+durMs, PriceAnchor{})
		if skipErr != nil || len(res) != 0 {
			t.Fatalf("expected skip for %s, got len=%d err=%v", skip, len(res), skipErr)
		}
	}
}
