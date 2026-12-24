// Package main 提供 10 秒真网协议连通性与 24 协程令牌桶并发排队烟测入口。
// 直接复用项目真实的 pkg/netpool、pkg/hlsdk 与 pkg/marketcandles，阻断 HTTP/2 帧失配与短超时误杀回归。
package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/pkg/hlsdk"
	"echelonfi/pkg/marketcandles"
	"echelonfi/pkg/netpool"
)

type probeResult struct {
	name    string
	detail  string
	elapsed time.Duration
	err     error
}

func main() {
	overallStart := time.Now()
	fmt.Println("=== EchelonFi 真网协议与并发限流烟测 ===")

	failed := false
	fmt.Println("[1/2] 真网四大交易所协议连通性（4 路并行，超时 10s）")
	for _, res := range runLiveConnectivityProbes() {
		if res.err != nil {
			failed = true
			fmt.Printf("  [FAIL] %-18s %6dms  err=%v\n", res.name, res.elapsed.Milliseconds(), res.err)
		} else {
			fmt.Printf("  [PASS] %-18s %6dms  %s\n", res.name, res.elapsed.Milliseconds(), res.detail)
		}
	}

	fmt.Println("[2/2] 24 协程 + 短 Client.Timeout(120ms) 令牌桶排队压测")
	concRes := runConcurrencyQueueProbe()
	if concRes.err != nil {
		failed = true
		fmt.Printf("  [FAIL] %-18s %6dms  err=%v\n", concRes.name, concRes.elapsed.Milliseconds(), concRes.err)
	} else {
		fmt.Printf("  [PASS] %-18s %6dms  %s\n", concRes.name, concRes.elapsed.Milliseconds(), concRes.detail)
	}

	totalMs := time.Since(overallStart).Milliseconds()
	if failed {
		fmt.Printf("=== 烟测未通过（总耗时 %dms）===\n", totalMs)
		os.Exit(1)
	}
	fmt.Printf("=== 全部烟测通过（总耗时 %dms）===\n", totalMs)
}

func runLiveConnectivityProbes() []probeResult {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	results := make([]probeResult, 4)
	var wg sync.WaitGroup

	// 1. Hyperliquid（使用真实 netpool 加权单直连 + hlsdk.InfoClient）
	wg.Add(1)
	go func() {
		defer wg.Done()
		start := time.Now()
		hc, err := netpool.NewHTTPClient(8*time.Second, netpool.Config{
			WeightPerSec: 17.5,
			WeightBurst:  100,
			Cooldown:     12 * time.Second,
		})
		if err != nil {
			results[0] = probeResult{name: "hyperliquid", elapsed: time.Since(start), err: err}
			return
		}
		info := hlsdk.NewInfoClient(hlsdk.InfoConfig{
			APIURL:        hlsdk.MainnetAPIURL,
			HTTPClient:    hc,
			CooldownOn429: 12 * time.Second,
			Retry: hlsdk.RetryPolicy{
				MaxRetries: 1,
				BaseDelay:  300 * time.Millisecond,
				MaxDelay:   1 * time.Second,
			},
		})
		mids, err := info.AllMids(ctx, "")
		if err == nil && len(mids) == 0 {
			err = fmt.Errorf("empty allMids response")
		}
		results[0] = probeResult{
			name:    "hyperliquid",
			elapsed: time.Since(start),
			detail:  fmt.Sprintf("allMids=%d coins", len(mids)),
			err:     err,
		}
	}()

	// 2~4. Binance Futures / Bybit Linear / OKX Swap（真实 netpool + marketcandles）
	channels := []struct {
		idx int
		ch  string
	}{
		{idx: 1, ch: marketcandles.ChannelBinanceFutures},
		{idx: 2, ch: marketcandles.ChannelBybitLinear},
		{idx: 3, ch: marketcandles.ChannelOKXSwap},
	}
	nowMs := time.Now().UnixMilli()
	fromMs := nowMs - 3*60*60*1000
	for _, tc := range channels {
		wg.Add(1)
		go func(idx int, chName string) {
			defer wg.Done()
			start := time.Now()
			hc, err := netpool.NewHTTPClient(8*time.Second, netpool.Config{})
			if err != nil {
				results[idx] = probeResult{name: chName, elapsed: time.Since(start), err: err}
				return
			}
			fb, err := marketcandles.NewFallbackClient(marketcandles.Config{
				EnabledChannels: []string{chName},
				HTTPTimeout:     8 * time.Second,
				MaxPriceDiffPct: 0.03,
			}, hc)
			if err != nil {
				results[idx] = probeResult{name: chName, elapsed: time.Since(start), err: err}
				return
			}
			candles, err := fb.FetchCandles(ctx, "BTC", "1h", fromMs, nowMs, marketcandles.PriceAnchor{})
			if err == nil && len(candles) == 0 {
				err = fmt.Errorf("empty BTC 1h candles")
			}
			results[idx] = probeResult{
				name:    chName,
				elapsed: time.Since(start),
				detail:  fmt.Sprintf("BTC 1h bars=%d", len(candles)),
				err:     err,
			}
		}(tc.idx, tc.ch)
	}

	wg.Wait()
	return results
}

func runConcurrencyQueueProbe() probeResult {
	const (
		workers       = 24
		clientTimeout = 120 * time.Millisecond
		weightPerSec  = 200.0
		weightBurst   = 40.0
	)
	start := time.Now()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(5 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"dailyUserVlm":[],"userCrossRate":"0.00035","userAddRate":"0.0001"}`))
	}))
	defer srv.Close()

	hc, err := netpool.NewHTTPClient(clientTimeout, netpool.Config{
		Endpoints:    []string{srv.URL},
		WeightPerSec: weightPerSec,
		WeightBurst:  weightBurst,
		Cooldown:     12 * time.Second,
	})
	if err != nil {
		return probeResult{name: "24c_token_queue", elapsed: time.Since(start), err: err}
	}
	info := hlsdk.NewInfoClient(hlsdk.InfoConfig{
		APIURL:        srv.URL,
		HTTPClient:    hc,
		CooldownOn429: 12 * time.Second,
		Retry: hlsdk.RetryPolicy{
			MaxRetries: 0,
			BaseDelay:  10 * time.Millisecond,
			MaxDelay:   50 * time.Millisecond,
		},
	})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	var (
		okCount  atomic.Int32
		errCount atomic.Int32
		firstErr atomic.Value
		wg       sync.WaitGroup
	)
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, callErr := info.UserFees(ctx, "0x0000000000000000000000000000000000000001"); callErr != nil {
				errCount.Add(1)
				firstErr.CompareAndSwap(nil, callErr.Error())
				return
			}
			okCount.Add(1)
		}()
	}
	wg.Wait()

	elapsed := time.Since(start)
	if errCount.Load() > 0 || okCount.Load() != workers {
		return probeResult{
			name:    "24c_token_queue",
			elapsed: elapsed,
			err:     fmt.Errorf("ok=%d/%d err=%d first=%v", okCount.Load(), workers, errCount.Load(), firstErr.Load()),
		}
	}
	if info.InRateLimitCooldown() {
		return probeResult{
			name:    "24c_token_queue",
			elapsed: elapsed,
			err:     fmt.Errorf("unexpected rate-limit cooldown after clean queue test"),
		}
	}
	if elapsed < 1500*time.Millisecond {
		return probeResult{
			name:    "24c_token_queue",
			elapsed: elapsed,
			err:     fmt.Errorf("expected real token-bucket queueing >=1500ms, got %dms", elapsed.Milliseconds()),
		}
	}
	return probeResult{
		name:    "24c_token_queue",
		elapsed: elapsed,
		detail:  fmt.Sprintf("ok=%d/%d, 0 timeout, cooldown=false", okCount.Load(), workers),
	}
}
