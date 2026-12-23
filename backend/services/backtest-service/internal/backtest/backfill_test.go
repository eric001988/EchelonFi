package backtest

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"echelonfi/pkg/hlsdk"
	"echelonfi/pkg/marketcandles"
)

func TestHLHistoryBackfiller_FallbackMergesAndPrefersHL(t *testing.T) {
	const durMs int64 = 15 * 60 * 1000
	baseMs := int64(1700000400000)
	hlStartMs := baseMs + 3*durMs

	hlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 仅返回第 3、4 根，模拟前 3 根触及 HL 深度缺口。
		_ = json.NewEncoder(w).Encode([]map[string]any{
			{"t": hlStartMs, "T": hlStartMs + durMs - 1, "s": "BTC", "i": "15m", "o": "100", "h": "102", "l": "99", "c": "101", "v": "10", "n": 5},
			{"t": hlStartMs + durMs, "T": hlStartMs + 2*durMs - 1, "s": "BTC", "i": "15m", "o": "101", "h": "103", "l": "100", "c": "102", "v": "12", "n": 6},
		})
	}))
	defer hlSrv.Close()

	binanceSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/exchangeInfo":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"symbols": []map[string]any{
					{"symbol": "BTCUSDT", "contractType": "PERPETUAL", "quoteAsset": "USDT", "status": "TRADING"},
				},
			})
		case "/klines":
			_ = json.NewEncoder(w).Encode([][]any{
				{baseMs, "97", "98", "96", "97.5", "5", baseMs + durMs - 1, "487.5", 3},
				{baseMs + durMs, "97.5", "99", "97", "98.5", "6", baseMs + 2*durMs - 1, "591", 4},
				{baseMs + 2*durMs, "98.5", "100.5", "98", "100", "7", baseMs + 3*durMs - 1, "700", 5},
				// 锚点验证根（与 HL 101 偏差 0%）。
				{hlStartMs, "100", "102", "99", "101", "10", hlStartMs + durMs - 1, "1010", 5},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer binanceSrv.Close()

	hlClient := hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: hlSrv.URL, HTTPClient: hlSrv.Client()})
	fbCfg := marketcandles.DefaultConfig()
	fbCfg.EnabledChannels = []string{marketcandles.ChannelBinanceFutures}
	fbCfg.BinanceFuturesURL = binanceSrv.URL
	fbClient, err := marketcandles.NewFallbackClient(fbCfg, binanceSrv.Client())
	if err != nil {
		t.Fatalf("NewFallbackClient: %v", err)
	}

	bf := NewHLHistoryBackfiller(hlClient, nil, slog.New(slog.DiscardHandler))
	bf.fallback = fbClient

	rows, err := bf.BackfillCandles(context.Background(), "mainnet", "BTC", "15m", baseMs, hlStartMs+2*durMs)
	if err != nil {
		t.Fatalf("BackfillCandles: %v", err)
	}
	if len(rows) != 5 {
		t.Fatalf("expected 5 merged candles (3 binance + 2 hl), got %d", len(rows))
	}
	if rows[0].Source != "binance_futures_backfill" || rows[0].CloseTimeMs != baseMs+durMs {
		t.Fatalf("unexpected fallback row[0]: %+v", rows[0])
	}
	if rows[3].Source != "hl_backtest_backfill" || rows[3].CloseTimeMs != hlStartMs+durMs {
		t.Fatalf("expected HL priority on overlap row[3], got %+v", rows[3])
	}
}

func TestHLHistoryBackfiller_HotReloadDisablesFallback(t *testing.T) {
	bf := NewHLHistoryBackfiller(nil, nil, slog.New(slog.DiscardHandler))
	bf.SetRuntimeConfigLoader(func(_ context.Context, _ string) ([]byte, error) {
		return []byte(`{"fallback_candle_sources":[]}`), nil
	})
	if got := bf.currentFallback(context.Background()); got != nil {
		t.Fatalf("expected fallback disabled after hot reload, got %+v", got)
	}
}
