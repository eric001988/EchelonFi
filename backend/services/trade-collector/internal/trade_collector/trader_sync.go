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

func (w *Worker) reloadTradersRuntimeConfig(ctx context.Context) TradersRuntimeConfig {
	if w.runtimeConfigs != nil {
		now := w.nowFn()
		w.tradersRTMu.Lock()
		shouldCheck := w.tradersLastCheck.IsZero() || now.Sub(w.tradersLastCheck) >= runtimeConfigReloadInterval
		if shouldCheck {
			w.tradersLastCheck = now
		}
		cur := w.tradersCfg
		lastDigest := w.tradersDigest
		w.tradersRTMu.Unlock()

		if shouldCheck {
			if raw, err := w.runtimeConfigs.GetActiveRuntimeConfigJSON(ctx, TradersRuntimeConfigNamespace); err == nil && len(raw) > 0 {
				sum := sha256.Sum256(raw)
				digest := hex.EncodeToString(sum[:8])
				if digest != lastDigest {
					var ov tradersRuntimeOverrides
					if jErr := json.Unmarshal(raw, &ov); jErr == nil {
						next := cur
						if ov.Enabled != nil {
							next.Enabled = *ov.Enabled
						}
						if ov.SyncIntervalSec != nil && *ov.SyncIntervalSec >= 30 {
							next.SyncInterval = time.Duration(*ov.SyncIntervalSec) * time.Second
						}
						if ov.SnapshotIntervalSec != nil && *ov.SnapshotIntervalSec >= 60 {
							next.SnapshotInterval = time.Duration(*ov.SnapshotIntervalSec) * time.Second
						}
						if ov.TradersPerCycle != nil && *ov.TradersPerCycle >= 1 {
							next.TradersPerCycle = *ov.TradersPerCycle
						}
						if ov.Concurrency != nil && *ov.Concurrency >= 1 && *ov.Concurrency <= 12 {
							next.Concurrency = *ov.Concurrency
						}
						if ov.BackfillDays != nil && *ov.BackfillDays >= 1 {
							next.BackfillDays = *ov.BackfillDays
						}
						if ov.DiscoverMinFills24h != nil && *ov.DiscoverMinFills24h >= 1 {
							next.DiscoverMinFills24h = *ov.DiscoverMinFills24h
						}
						if ov.DiscoverLimit != nil && *ov.DiscoverLimit >= 1 {
							next.DiscoverLimit = *ov.DiscoverLimit
						}
						if ov.WriteBatchRows != nil && *ov.WriteBatchRows >= 1 {
							next.WriteBatchRows = *ov.WriteBatchRows
						}
						if ov.L2Enabled != nil {
							next.L2Enabled = *ov.L2Enabled
						}
						if ov.L2IntervalSec != nil && *ov.L2IntervalSec >= 10 {
							next.L2Interval = time.Duration(*ov.L2IntervalSec) * time.Second
						}
						if ov.L2BatchSize != nil && *ov.L2BatchSize >= 1 && *ov.L2BatchSize <= 64 {
							next.L2BatchSize = *ov.L2BatchSize
						}
						if ov.L2Concurrency != nil && *ov.L2Concurrency >= 1 && *ov.L2Concurrency <= 10 {
							next.L2Concurrency = *ov.L2Concurrency
						}
						w.tradersRTMu.Lock()
						w.tradersCfg = next
						w.tradersDigest = digest
						w.tradersRTMu.Unlock()
						w.logger.Info("trade_collector traders runtime config hot reloaded",
							slog.String("config_digest", digest),
							slog.Bool("enabled", next.Enabled),
							slog.Int("traders_per_cycle", next.TradersPerCycle),
							slog.Int("concurrency", next.Concurrency),
							slog.Int("snapshot_interval_sec", int(next.SnapshotInterval.Seconds())),
						)
						return next
					}
				}
			}
		}
		return cur
	}
	w.tradersRTMu.Lock()
	defer w.tradersRTMu.Unlock()
	return w.tradersCfg
}

func (w *Worker) runTraderLoop(ctx context.Context) {
	if w.extCH == nil || w.extSource == nil {
		return
	}
	cfg := w.reloadTradersRuntimeConfig(ctx)
	if cfg.Enabled {
		if err := w.SyncTradersOnce(ctx); err != nil && ctx.Err() == nil {
			w.logger.Error("trade_collector initial traders sync failed", slog.String("error", err.Error()))
		}
	}
	for {
		cfg = w.reloadTradersRuntimeConfig(ctx)
		interval := cfg.SyncInterval
		if interval <= 0 {
			interval = 120 * time.Second
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			cfg = w.reloadTradersRuntimeConfig(ctx)
			if !cfg.Enabled {
				continue
			}
			if err := w.SyncTradersOnce(ctx); err != nil && ctx.Err() == nil {
				w.logger.Error("trade_collector traders sync failed", slog.String("error", err.Error()))
			}
		}
	}
}

// SyncTradersOnce 执行活跃交易者自动发现，并并发持续同步其成交明细、资金费收支、账本与持仓快照。
func (w *Worker) SyncTradersOnce(ctx context.Context) error {
	if w.extCH == nil || w.extSource == nil {
		return nil
	}
	cfg := w.reloadTradersRuntimeConfig(ctx)
	if !cfg.Enabled {
		return nil
	}

	nowMs := w.nowFn().UnixMilli()
	discoverFromMs := max(nowMs-24*60*60*1000, 0)
	var discoveredCount int

	// 1. 从全网实时成交切片漏斗自动发现活跃交易者（同时覆盖 taker/maker，排除纯挂单做市与超大机构），幂等写入 PG radar.trader_candidates。
	if w.traderReg != nil {
		if discovered, dErr := w.extCH.DiscoverActiveTradersFromSlice(ctx, w.cfg.Network, discoverFromMs, cfg.DiscoverMinFills24h, cfg.DiscoverLimit); dErr == nil {
			for _, d := range discovered {
				if uErr := w.traderReg.UpsertDiscoveredCandidate(ctx, w.cfg.Network, d, "trades_slice_funnel"); uErr != nil {
					w.logger.Warn("upsert discovered candidate failed", slog.String("trader", d.Address), slog.String("error", uErr.Error()))
				} else {
					discoveredCount++
				}
			}
		} else {
			w.logger.Warn("discover active traders from slice failed", slog.String("error", dErr.Error()))
		}
	}

	// 2. 合并目标地址池：PG radar.trader_candidates（未回补优先）+ radar.whales + CH 近期存量地址。
	seen := make(map[string]struct{}, 2048)
	targets := make([]string, 0, 2048)
	pgTargets := make([]string, 0, 2000)
	addAddr := func(raw string) {
		a := strings.ToLower(strings.TrimSpace(raw))
		if len(a) != 42 || !strings.HasPrefix(a, "0x") {
			return
		}
		if _, dup := seen[a]; dup {
			return
		}
		seen[a] = struct{}{}
		targets = append(targets, a)
	}
	if w.traderReg != nil {
		if pgAddrs, err := w.traderReg.ListSyncTargetTraders(ctx, w.cfg.Network, 2000); err == nil {
			for _, a := range pgAddrs {
				addAddr(a)
				pgTargets = append(pgTargets, strings.ToLower(strings.TrimSpace(a)))
			}
		} else {
			w.logger.Warn("list sync target traders from pg failed", slog.String("error", err.Error()))
		}
	} else {
		// 仅在未挂载 PG 候选注册表时，才从 CH 最近成交地址兜底，避免绕过 PG 冷热分层。
		if chAddrs, err := w.extCH.ListRecentTraderFillAddresses(ctx, w.cfg.Network, 500); err == nil {
			for _, a := range chAddrs {
				addAddr(a)
			}
		} else {
			w.logger.Warn("list recent trader addresses from ch failed", slog.String("error", err.Error()))
		}
	}

	if len(targets) == 0 {
		return nil
	}

	// 优先从 PG 返回队列头部消化未回补新候选（prio=0 回补后自动出队），不再因数组动态变动取模跳过头部地址。
	count := min(cfg.TradersPerCycle, len(targets))
	batchAddrs := make([]string, 0, count)
	if len(pgTargets) > 0 {
		take := min(count, len(targets))
		batchAddrs = append(batchAddrs, targets[:take]...)
	} else {
		startIdx := int(w.traderCursor.Load()) % len(targets)
		for i := range count {
			batchAddrs = append(batchAddrs, targets[(startIdx+i)%len(targets)])
		}
		w.traderCursor.Store(int64((startIdx + count) % len(targets)))
	}

	type traderSyncStats struct {
		fills        int
		fundings     int
		ledgers      int
		snapshots    int
		earlySkipped int
	}

	var statsMu sync.Mutex
	var total traderSyncStats
	workers := min(max(cfg.Concurrency, 1), len(batchAddrs))
	jobs := make(chan string, len(batchAddrs))
	for _, a := range batchAddrs {
		jobs <- a
	}
	close(jobs)

	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for trader := range jobs {
				if ctx.Err() != nil {
					return
				}
				st := w.syncSingleTrader(ctx, trader, nowMs, cfg)
				statsMu.Lock()
				total.fills += st.fills
				total.fundings += st.fundings
				total.ledgers += st.ledgers
				total.snapshots += st.snapshots
				if st.earlySkipped {
					total.earlySkipped++
				}
				statsMu.Unlock()
			}
		}()
	}
	wg.Wait()

	if discoveredCount > 0 || total.fills > 0 || total.fundings > 0 || total.ledgers > 0 || total.snapshots > 0 || total.earlySkipped > 0 {
		w.logger.Info("trade_collector traders synced",
			slog.Int("discovered", discoveredCount),
			slog.Int("targets_pool", len(targets)),
			slog.Int("batch_traders", len(batchAddrs)),
			slog.Int("fills_written", total.fills),
			slog.Int("fundings_written", total.fundings),
			slog.Int("ledgers_written", total.ledgers),
			slog.Int("snapshots_written", total.snapshots),
			slog.Int("early_skipped", total.earlySkipped),
		)
	}
	return nil
}

const earlyExitMinFills7d = 20

type traderSyncResult struct {
	fills        int
	fundings     int
	ledgers      int
	snapshots    int
	earlySkipped bool
}

func (w *Worker) syncSingleTrader(ctx context.Context, trader string, nowMs int64, cfg TradersRuntimeConfig) traderSyncResult {
	var res traderSyncResult
	defaultFromMs := max(nowMs-int64(cfg.BackfillDays)*24*60*60*1000, 0)
	batchSize := max(cfg.WriteBatchRows, 1)

	// 1. 交易者成交明细 (trader_fills)
	fillsFrom := defaultFromMs
	var fillsWM SyncWatermark
	var hasFillsWM bool
	if wm, found, err := w.store.GetSyncWatermark(ctx, TaskTraderFills, w.cfg.Network, trader); err == nil && found {
		fillsWM = wm
		hasFillsWM = true
		if wm.LastSyncedTimeMs > 0 {
			fillsFrom = max(wm.LastSyncedTimeMs-60*1000, 0)
		}
	}
	// 处于 429/错误指数退避窗口内的地址本轮直接跳过，避免队头阻塞。
	if hasFillsWM && !fillsWM.NextRetryAt.IsZero() && fillsWM.NextRetryAt.After(time.UnixMilli(nowMs)) {
		return res
	}
	if fills, err := w.extSource.UserFillsPaginated(ctx, trader, fillsFrom, nowMs, 2000); err == nil {
		isTruncated := len(fills) >= 2000
		reachedGenesis := len(fills) == 0 && !hasFillsWM
		rows := make([]ch.TraderFillRow, 0, len(fills))
		var minTS, maxTS int64
		for _, f := range fills {
			px, errPx := decimal.NewFromString(strings.TrimSpace(f.Px))
			sz, errSz := decimal.NewFromString(strings.TrimSpace(f.Sz))
			if errPx != nil || errSz != nil {
				continue
			}
			sp, _ := decimal.NewFromString(strings.TrimSpace(f.StartPosition))
			cpnl, _ := decimal.NewFromString(strings.TrimSpace(f.ClosedPnl))
			fee, _ := decimal.NewFromString(strings.TrimSpace(f.Fee))
			var crossed uint8
			if f.Crossed {
				crossed = 1
			}
			marketType := "perp"
			dex := ""
			if idx := strings.IndexByte(f.Coin, ':'); idx > 0 {
				marketType = "hip3_perp"
				dex = f.Coin[:idx]
			} else if strings.ContainsAny(f.Coin, "@/") {
				marketType = "spot"
			}
			feeToken := strings.TrimSpace(f.FeeToken)
			if feeToken == "" {
				feeToken = "USDC"
			}
			if minTS == 0 || f.Time < minTS {
				minTS = f.Time
			}
			if f.Time > maxTS {
				maxTS = f.Time
			}
			rows = append(rows, ch.TraderFillRow{
				Network:       w.cfg.Network,
				TraderAddress: trader,
				Tid:           f.TID,
				Oid:           f.OID,
				Coin:          f.Coin,
				MarketType:    marketType,
				Dex:           dex,
				Side:          f.Side,
				Dir:           f.Dir,
				Px:            px,
				Sz:            sz,
				NotionalUSD:   px.Mul(sz),
				StartPosition: sp,
				ClosedPnl:     cpnl,
				Fee:           fee,
				FeeToken:      feeToken,
				Crossed:       crossed,
				Hash:          f.Hash,
				IsAggregated:  1,
				FillTimeMs:    f.Time,
				IngestedAtMs:  nowMs,
				Source:        "hl_user_fills_by_time",
			})
		}
		writeOK := true
		for s := 0; s < len(rows); s += batchSize {
			e := min(s+batchSize, len(rows))
			if wErr := w.extCH.WriteTraderFills(ctx, rows[s:e]); wErr != nil {
				w.metrics.FlushErrors.Inc()
				w.logger.Warn("write trader_fills chunk failed", slog.String("trader", trader), slog.String("error", wErr.Error()))
				writeOK = false
				break
			}
			res.fills += e - s
		}
		if writeOK {
			advTS := maxTS
			if !isTruncated && !reachedGenesis {
				advTS = max(maxTS, nowMs-60*1000)
			}
			var advErr error
			if ext, ok := w.store.(SyncWatermarkFlagsStore); ok {
				advErr = ext.AdvanceSyncWatermarkWithFlags(ctx, TaskTraderFills, w.cfg.Network, trader, advTS, minTS, int64(len(rows)), isTruncated, reachedGenesis)
			} else {
				advErr = w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskTraderFills, w.cfg.Network, trader, advTS, minTS, int64(len(rows)))
			}
			if advErr != nil {
				w.logger.Warn("advance trader_fills watermark failed", slog.String("trader", trader), slog.String("error", advErr.Error()))
			}
			// 若单轮触发 2000 条升序截断且尚未追平近 24 小时，暂不标为 backfilled，避免高频大户降级后丢失近端成交被 L3 冤杀。
			if w.traderReg != nil && !(isTruncated && maxTS < nowMs-24*60*60*1000) {
				type truncatedMarker interface {
					MarkCandidateBackfilledWithTruncated(ctx context.Context, network, address string, earliestMs, latestMs int64, fillsCount int32, fillsTruncated bool) error
				}
				var mErr error
				if tm, ok := w.traderReg.(truncatedMarker); ok {
					mErr = tm.MarkCandidateBackfilledWithTruncated(ctx, w.cfg.Network, trader, minTS, maxTS, int32(len(rows)), isTruncated) //nolint:gosec // <= 2000
				} else {
					mErr = w.traderReg.MarkCandidateBackfilled(ctx, w.cfg.Network, trader, minTS, maxTS, int32(len(rows))) //nolint:gosec // <= 2000
				}
				if mErr != nil {
					w.logger.Warn("mark candidate backfilled failed", slog.String("trader", trader), slog.String("error", mErr.Error()))
				}
			}
			// 首次未截断回补早退：近 7 天成交 < 20 笔的地址跳过资金费、账本和持仓快照 3 组 HL 请求。
			isInitialBackfill := !hasFillsWM || fillsWM.LastSyncedTimeMs == 0
			if isInitialBackfill && !isTruncated {
				cutoff7dMs := nowMs - 7*24*60*60*1000
				recent7d := 0
				for _, f := range fills {
					if f.Time >= cutoff7dMs {
						recent7d++
					}
				}
				if recent7d < earlyExitMinFills7d {
					res.earlySkipped = true
					return res
				}
			}
		}
	} else {
		w.markWatermarkFailed(ctx, TaskTraderFills, trader, err)
	}

	// 2. 交易者个人资金费收支 (trader_funding_payments)
	tfFrom := defaultFromMs
	if wm, found, err := w.store.GetSyncWatermark(ctx, TaskTraderFunding, w.cfg.Network, trader); err == nil && found && wm.LastSyncedTimeMs > 0 {
		tfFrom = max(wm.LastSyncedTimeMs-60*60*1000, 0)
	}
	if fundings, err := w.extSource.UserFundingPaginated(ctx, trader, tfFrom, nowMs, 4); err == nil {
		rows := make([]ch.TraderFundingPaymentRow, 0, len(fundings))
		var minTS, maxTS int64
		for _, f := range fundings {
			usdc, errU := decimal.NewFromString(strings.TrimSpace(f.Delta.USDC))
			if errU != nil {
				continue
			}
			szi, _ := decimal.NewFromString(strings.TrimSpace(f.Delta.Szi))
			rate, _ := decimal.NewFromString(strings.TrimSpace(f.Delta.FundingRate))
			// ClickHouse Decimal(18, 10) 整数位上限为 8 位，夹紧上游极端脏费率防整批写入失败。
			maxRate := decimal.NewFromInt(99_999_999)
			if rate.Abs().GreaterThan(maxRate) {
				w.logger.Debug("clamped extreme funding_rate before clickhouse insert",
					slog.String("trader", trader),
					slog.String("coin", f.Delta.Coin),
					slog.String("raw_rate", rate.String()),
				)
				if rate.IsNegative() {
					rate = maxRate.Neg()
				} else {
					rate = maxRate
				}
			}
			if minTS == 0 || f.Time < minTS {
				minTS = f.Time
			}
			if f.Time > maxTS {
				maxTS = f.Time
			}
			rows = append(rows, ch.TraderFundingPaymentRow{
				Network:       w.cfg.Network,
				TraderAddress: trader,
				Coin:          f.Delta.Coin,
				FundingTimeMs: f.Time,
				USDCAmount:    usdc,
				Szi:           szi,
				FundingRate:   rate,
				NSamples:      uint16(max(f.Delta.NSamples, 0)), //nolint:gosec // 采样数远小于 uint16 上限
				IngestedAtMs:  nowMs,
				Source:        "hl_user_funding",
			})
		}
		writeOK := true
		for s := 0; s < len(rows); s += batchSize {
			e := min(s+batchSize, len(rows))
			if wErr := w.extCH.WriteTraderFundingPayments(ctx, rows[s:e]); wErr != nil {
				w.metrics.FlushErrors.Inc()
				w.logger.Warn("write trader_funding_payments chunk failed", slog.String("trader", trader), slog.String("error", wErr.Error()))
				writeOK = false
				break
			}
			res.fundings += e - s
		}
		if writeOK {
			advTS := max(maxTS, nowMs-60*60*1000)
			_ = w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskTraderFunding, w.cfg.Network, trader, advTS, minTS, int64(len(rows)))
		}
	} else {
		w.markWatermarkFailed(ctx, TaskTraderFunding, trader, err)
	}

	// 3. 交易者非资金费账本事件 (trader_ledger_updates)
	lgFrom := defaultFromMs
	if wm, found, err := w.store.GetSyncWatermark(ctx, TaskTraderLedger, w.cfg.Network, trader); err == nil && found && wm.LastSyncedTimeMs > 0 {
		lgFrom = max(wm.LastSyncedTimeMs-5*60*1000, 0)
	}
	if ledgers, err := w.extSource.UserNonFundingLedgerUpdatesPaginated(ctx, trader, lgFrom, nowMs, 4); err == nil {
		rows := make([]ch.TraderLedgerUpdateRow, 0, len(ledgers))
		var minTS, maxTS int64
		for _, u := range ledgers {
			dt, tok, amtStr, usdcStr, feeStr := u.ParsedDelta()
			amt, _ := decimal.NewFromString(amtStr)
			uVal, _ := decimal.NewFromString(usdcStr)
			fee, _ := decimal.NewFromString(feeStr)
			if minTS == 0 || u.Time < minTS {
				minTS = u.Time
			}
			if u.Time > maxTS {
				maxTS = u.Time
			}
			rawJSON := "{}"
			if len(u.Delta) > 0 {
				rawJSON = string(u.Delta)
			}
			rows = append(rows, ch.TraderLedgerUpdateRow{
				Network:       w.cfg.Network,
				TraderAddress: trader,
				EventTimeMs:   u.Time,
				Hash:          u.Hash,
				DeltaType:     dt,
				Token:         tok,
				Amount:        amt,
				USDCValue:     uVal,
				Fee:           fee,
				RawDeltaJSON:  rawJSON,
				IngestedAtMs:  nowMs,
				Source:        "hl_non_funding_ledger",
			})
		}
		writeOK := true
		for s := 0; s < len(rows); s += batchSize {
			e := min(s+batchSize, len(rows))
			if wErr := w.extCH.WriteTraderLedgerUpdates(ctx, rows[s:e]); wErr != nil {
				w.metrics.FlushErrors.Inc()
				w.logger.Warn("write trader_ledger_updates chunk failed", slog.String("trader", trader), slog.String("error", wErr.Error()))
				writeOK = false
				break
			}
			res.ledgers += e - s
		}
		if writeOK {
			advTS := max(maxTS, nowMs-5*60*1000)
			_ = w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskTraderLedger, w.cfg.Network, trader, advTS, minTS, int64(len(rows)))
		}
	} else {
		w.markWatermarkFailed(ctx, TaskTraderLedger, trader, err)
	}

	// 4. 交易者定时持仓与浮亏快照 (trader_position_snapshots)
	needSnap := true
	if wm, found, err := w.store.GetSyncWatermark(ctx, TaskPositionSnapshots, w.cfg.Network, trader); err == nil && found && wm.LastSyncedTimeMs > 0 {
		if wm.Status != "failed" && nowMs-wm.LastSyncedTimeMs < cfg.SnapshotInterval.Milliseconds() {
			needSnap = false
		}
	}
	if needSnap {
		snap, sErr := w.extSource.FetchPositionSnapshot(ctx, w.cfg.Network, trader, nowMs)
		if sErr != nil {
			w.markWatermarkFailed(ctx, TaskPositionSnapshots, trader, sErr)
		} else if wErr := w.extCH.WriteTraderPositionSnapshots(ctx, []ch.TraderPositionSnapshotRow{snap}); wErr != nil {
			w.metrics.FlushErrors.Inc()
			w.logger.Warn("write trader_position_snapshots failed", slog.String("trader", trader), slog.String("error", wErr.Error()))
		} else {
			res.snapshots = 1
			_ = w.store.AdvanceSyncWatermarkMonotonic(ctx, TaskPositionSnapshots, w.cfg.Network, trader, snap.SnapshotTimeMs, snap.SnapshotTimeMs, 1)
		}
	}

	return res
}
