package trade_collector

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"time"

	"echelonfi/internal/model/ch"
	"github.com/shopspring/decimal"
)

func (w *Worker) reloadFundingRuntimeConfig(ctx context.Context) FundingRuntimeConfig {
	if w.runtimeConfigs != nil {
		now := w.nowFn()
		w.fundingRTMu.Lock()
		shouldCheck := w.fundingLastCheck.IsZero() || now.Sub(w.fundingLastCheck) >= runtimeConfigReloadInterval
		if shouldCheck {
			w.fundingLastCheck = now
		}
		cur := w.fundingCfg
		lastDigest := w.fundingDigest
		w.fundingRTMu.Unlock()

		if shouldCheck {
			if raw, err := w.runtimeConfigs.GetActiveRuntimeConfigJSON(ctx, FundingRuntimeConfigNamespace); err == nil && len(raw) > 0 {
				sum := sha256.Sum256(raw)
				digest := hex.EncodeToString(sum[:8])
				if digest != lastDigest {
					var ov fundingRuntimeOverrides
					if jErr := json.Unmarshal(raw, &ov); jErr == nil {
						next := cur
						if ov.Enabled != nil {
							next.Enabled = *ov.Enabled
						}
						if ov.SyncIntervalSec != nil && *ov.SyncIntervalSec >= 30 {
							next.SyncInterval = time.Duration(*ov.SyncIntervalSec) * time.Second
						}
						if ov.CoinsPerCycle != nil && *ov.CoinsPerCycle >= 1 {
							next.CoinsPerCycle = *ov.CoinsPerCycle
						}
						if ov.Concurrency != nil && *ov.Concurrency >= 1 && *ov.Concurrency <= 16 {
							next.Concurrency = *ov.Concurrency
						}
						if ov.BackfillDays != nil && *ov.BackfillDays >= 1 {
							next.BackfillDays = *ov.BackfillDays
						}
						if ov.WriteBatchRows != nil && *ov.WriteBatchRows >= 1 {
							next.WriteBatchRows = *ov.WriteBatchRows
						}
						w.fundingRTMu.Lock()
						w.fundingCfg = next
						w.fundingDigest = digest
						w.fundingRTMu.Unlock()
						w.logger.Info("trade_collector funding runtime config hot reloaded",
							slog.String("config_digest", digest),
							slog.Bool("enabled", next.Enabled),
							slog.Int("coins_per_cycle", next.CoinsPerCycle),
							slog.Int("concurrency", next.Concurrency),
							slog.Int("backfill_days", next.BackfillDays),
						)
						return next
					}
				}
			}
		}
		return cur
	}
	w.fundingRTMu.Lock()
	defer w.fundingRTMu.Unlock()
	return w.fundingCfg
}

func (w *Worker) runFundingLoop(ctx context.Context) {
	if w.extCH == nil || w.extSource == nil {
		return
	}
	cfg := w.reloadFundingRuntimeConfig(ctx)
	if cfg.Enabled {
		if err := w.SyncFundingRatesOnce(ctx); err != nil && ctx.Err() == nil {
			w.logger.Error("trade_collector initial funding sync failed", slog.String("error", err.Error()))
		}
	}
	for {
		cfg = w.reloadFundingRuntimeConfig(ctx)
		interval := cfg.SyncInterval
		if interval <= 0 {
			interval = 300 * time.Second
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			cfg = w.reloadFundingRuntimeConfig(ctx)
			if !cfg.Enabled {
				continue
			}
			if err := w.SyncFundingRatesOnce(ctx); err != nil && ctx.Err() == nil {
				w.logger.Error("trade_collector funding sync failed", slog.String("error", err.Error()))
			}
		}
	}
}

// SyncFundingRatesOnce 按热配置配额轮转本分片永续币种，并发同步全网资金费率至 ClickHouse。
func (w *Worker) SyncFundingRatesOnce(ctx context.Context) error {
	if w.extCH == nil || w.extSource == nil {
		return nil
	}
	cfg := w.reloadFundingRuntimeConfig(ctx)
	if !cfg.Enabled {
		return nil
	}
	w.coinsMu.RLock()
	coins := append([]string(nil), w.coins...)
	w.coinsMu.RUnlock()
	if len(coins) == 0 {
		return nil
	}

	nowMs := w.nowFn().UnixMilli()
	const hourMs int64 = 60 * 60 * 1000
	latestHourMs := (nowMs / hourMs) * hourMs
	defaultFromMs := max(nowMs-int64(cfg.BackfillDays)*24*hourMs, 0)

	type fundingTask struct {
		coin   string
		fromMs int64
	}
	var tasks []fundingTask
	startIdx := int(w.fundingCursor.Load()) % len(coins)
	scanned := 0
	for scanned < len(coins) && len(tasks) < cfg.CoinsPerCycle {
		coin := coins[(startIdx+scanned)%len(coins)]
		scanned++
		// 资金费率历史接口主要覆盖永续合约，按当前水位判断增量或首次回补。
		wm, found, wmErr := w.store.GetSyncWatermark(ctx, TaskFunding, w.cfg.Network, coin)
		if wmErr != nil {
			continue
		}
		if found && wm.LastSyncedTimeMs >= latestHourMs {
			continue
		}
		fromMs := defaultFromMs
		if found && wm.LastSyncedTimeMs > 0 {
			fromMs = max(wm.LastSyncedTimeMs-hourMs, 0)
		}
		tasks = append(tasks, fundingTask{coin: coin, fromMs: fromMs})
	}
	w.fundingCursor.Store(int64((startIdx + scanned) % len(coins)))
	if len(tasks) == 0 {
		return nil
	}

	type fundingResult struct {
		coin string
		rows []ch.FundingRateRow
		err  error
	}
	workers := min(max(cfg.Concurrency, 1), len(tasks))
	jobs := make(chan fundingTask, len(tasks))
	results := make(chan fundingResult, workers*2)
	for _, t := range tasks {
		jobs <- t
	}
	close(jobs)

	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for t := range jobs {
				if ctx.Err() != nil {
					return
				}
				recs, fetchErr := w.extSource.FundingHistoryPaginated(ctx, t.coin, t.fromMs, nowMs, 6)
				if fetchErr != nil {
					results <- fundingResult{coin: t.coin, err: fetchErr}
					continue
				}
				rows := make([]ch.FundingRateRow, 0, len(recs))
				for _, r := range recs {
					rate, errR := decimal.NewFromString(strings.TrimSpace(r.FundingRate))
					if errR != nil {
						continue
					}
					prem, errP := decimal.NewFromString(strings.TrimSpace(r.Premium))
					if errP != nil {
						prem = decimal.Zero
					}
					coinName := r.Coin
					if strings.TrimSpace(coinName) == "" {
						coinName = t.coin
					}
					rows = append(rows, ch.FundingRateRow{
						Network:       w.cfg.Network,
						Coin:          coinName,
						FundingTimeMs: r.Time,
						FundingRate:   rate,
						Premium:       prem,
						IngestedAtMs:  nowMs,
						Source:        "hl_funding_history",
					})
				}
				results <- fundingResult{coin: t.coin, rows: rows}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(results)
	}()

	batchSize := max(cfg.WriteBatchRows, 1)
	var buffer []ch.FundingRateRow
	var flushedTotal int
	var firstErr error
	failedCoins := make(map[string]struct{})
	flushBuf := func() {
		if len(buffer) == 0 {
			return
		}
		for start := 0; start < len(buffer); start += batchSize {
			end := min(start+batchSize, len(buffer))
			chunk := buffer[start:end]
			if err := w.extCH.WriteFundingRates(ctx, chunk); err != nil {
				w.metrics.FlushErrors.Inc()
				if firstErr == nil {
					firstErr = err
				}
				seenCoin := make(map[string]struct{})
				for _, r := range buffer[start:] {
					if _, dup := seenCoin[r.Coin]; dup {
						continue
					}
					seenCoin[r.Coin] = struct{}{}
					failedCoins[r.Coin] = struct{}{}
					if markErr := w.store.MarkSyncWatermarkFailed(ctx, TaskFunding, w.cfg.Network, r.Coin, err.Error()); markErr != nil {
						w.logger.Warn("mark funding watermark failed error", slog.String("coin", r.Coin), slog.String("error", markErr.Error()))
					}
				}
				buffer = buffer[:0]
				return
			}
			flushedTotal += len(chunk)
			maxByCoin := make(map[string]int64)
			minByCoin := make(map[string]int64)
			cntByCoin := make(map[string]int64)
			for _, r := range chunk {
				if _, failed := failedCoins[r.Coin]; failed {
					continue
				}
				if r.FundingTimeMs > maxByCoin[r.Coin] {
					maxByCoin[r.Coin] = r.FundingTimeMs
				}
				if minByCoin[r.Coin] == 0 || r.FundingTimeMs < minByCoin[r.Coin] {
					minByCoin[r.Coin] = r.FundingTimeMs
				}
				cntByCoin[r.Coin]++
			}
			for coin, maxTS := range maxByCoin {
				if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskFunding, w.cfg.Network, coin, maxTS, minByCoin[coin], cntByCoin[coin]); advErr != nil {
					w.logger.Warn("advance funding watermark failed", slog.String("coin", coin), slog.String("error", advErr.Error()))
				}
			}
		}
		buffer = buffer[:0]
	}

	for res := range results {
		if res.err != nil {
			if markErr := w.store.MarkSyncWatermarkFailed(ctx, TaskFunding, w.cfg.Network, res.coin, res.err.Error()); markErr != nil {
				w.logger.Warn("mark funding watermark failed error", slog.String("coin", res.coin), slog.String("error", markErr.Error()))
			}
			continue
		}
		if len(res.rows) == 0 {
			if _, failed := failedCoins[res.coin]; failed {
				continue
			}
			// 接口返回空（如暂无新结算或合约不支持历史费率）时推进至最新整点避免反复空转。
			if advErr := w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskFunding, w.cfg.Network, res.coin, latestHourMs, 0, 0); advErr != nil {
				w.logger.Warn("advance empty funding watermark failed", slog.String("coin", res.coin), slog.String("error", advErr.Error()))
			}
			continue
		}
		if _, failed := failedCoins[res.coin]; failed {
			continue
		}
		buffer = append(buffer, res.rows...)
		if len(buffer) >= batchSize {
			flushBuf()
		}
	}
	flushBuf()

	if flushedTotal > 0 {
		w.logger.Info("trade_collector funding rates synced",
			slog.Int("tasks", len(tasks)),
			slog.Int("flushed_rows", flushedTotal),
			slog.Int("concurrency", workers),
		)
	}
	return firstErr
}
