// Package adapter 提供 trade-collector 专用的 PG/CH 存储适配器。
package adapter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/services/trade-collector/internal/trade_collector"
)

// TradeCollectorPGAdapter 将 pg.Store 适配为 trade_collector.LeaseStore 与 RuntimeConfigStore。
type TradeCollectorPGAdapter struct{ Store *pg.Store }

var (
	_ trade_collector.LeaseStore          = (*TradeCollectorPGAdapter)(nil)
	_ trade_collector.RuntimeConfigStore  = (*TradeCollectorPGAdapter)(nil)
	_ trade_collector.TraderRegistryStore = (*TradeCollectorPGAdapter)(nil)
)

// ListSyncTargetTraders 合并 PG 锦鲤与候选池目标地址。
func (a *TradeCollectorPGAdapter) ListSyncTargetTraders(ctx context.Context, network string, limit int32) ([]string, error) {
	return a.Store.ListAllSyncTargetTraders(ctx, network, limit)
}

// ListCandidatesForL2Check 列出待进行 L2 userFees+portfolio 预筛的候选地址。
func (a *TradeCollectorPGAdapter) ListCandidatesForL2Check(ctx context.Context, network string, limit int32) ([]string, error) {
	return a.Store.ListCandidatesForL2Check(ctx, network, limit)
}

// MarkCandidateL2Result 回写候选 L2 预筛结论、反作弊初筛原因、指标快照与优先级。
func (a *TradeCollectorPGAdapter) MarkCandidateL2Result(ctx context.Context, network string, res trade_collector.L2ResultInput) error {
	reasonsRaw, err := json.Marshal(res.AntiCheatReasons)
	if err != nil || res.AntiCheatReasons == nil {
		reasonsRaw = []byte("[]")
	}
	metricsRaw, err := json.Marshal(res.MetricsSnapshot)
	if err != nil || res.MetricsSnapshot == nil {
		metricsRaw = []byte("{}")
	}
	return a.Store.MarkTraderCandidateL2Result(ctx, pg.MarkTraderCandidateL2ResultParams{
		Network:          network,
		Address:          strings.ToLower(strings.TrimSpace(res.Address)),
		BackfillStatus:   res.BackfillStatus,
		StreamTakerRatio: res.TakerRatio,
		AntiCheatStatus:  res.AntiCheatStatus,
		AntiCheatReasons: reasonsRaw,
		MetricsSnapshot:  metricsRaw,
		PriorityScore:    res.PriorityScore,
	})
}

// UpsertDiscoveredCandidate 幂等写入全网成交切片漏斗发现的活跃候选交易者。
func (a *TradeCollectorPGAdapter) UpsertDiscoveredCandidate(ctx context.Context, network string, cand ch.DiscoveredTrader, source string) error {
	priority := float64(cand.FillCount)
	if ntl, ok := cand.TotalNotionalUSD.Float64(); ok && ntl > 0 {
		priority = ntl
	}
	var takerRatio *float64
	if cand.TakerRatio > 0 {
		tr := cand.TakerRatio
		takerRatio = &tr
	}
	_, err := a.Store.UpsertTraderCandidate(ctx, pg.UpsertTraderCandidateParams{
		Network:                network,
		Address:                strings.ToLower(cand.Address),
		DiscoverySource:        source,
		FirstSeenMs:            cand.FirstSeenMs,
		LastSeenMs:             cand.LastSeenMs,
		StreamFillCount24h:     int32(min(cand.FillCount, 2_000_000_000)),     //nolint:gosec // 已做上限裁剪
		StreamActiveMinutes24h: int32(min(cand.ActiveMinutes, 2_000_000_000)), //nolint:gosec // 已做上限裁剪
		StreamDistinctCoins24h: int32(min(cand.DistinctCoins, 2_000_000_000)), //nolint:gosec // 已做上限裁剪
		StreamNotionalUsd24h:   cand.TotalNotionalUSD,
		StreamMaxSingleNtlUsd:  cand.MaxSingleNtlUSD,
		StreamTakerRatio:       takerRatio,
		PriorityScore:          priority,
		BackfillStatus:         "discovered",
	})
	if err != nil {
		return fmt.Errorf("upsert discovered candidate: %w", err)
	}
	return nil
}

// BatchUpsertDiscoveredCandidates 按分块事务批量幂等写入官榜、金库或实时切片发现的候选交易者。
func (a *TradeCollectorPGAdapter) BatchUpsertDiscoveredCandidates(ctx context.Context, network string, cands []trade_collector.DiscoveredCandidateInput) (int, error) {
	if len(cands) == 0 {
		return 0, nil
	}
	params := make([]pg.UpsertTraderCandidateParams, 0, len(cands))
	for _, c := range cands {
		addr := strings.ToLower(strings.TrimSpace(c.Address))
		if len(addr) != 42 || !strings.HasPrefix(addr, "0x") {
			continue
		}
		src := strings.TrimSpace(c.DiscoverySource)
		if src == "" {
			src = "trades_slice_funnel"
		}
		params = append(params, pg.UpsertTraderCandidateParams{
			Network:                network,
			Address:                addr,
			DiscoverySource:        src,
			FirstSeenMs:            c.FirstSeenMs,
			LastSeenMs:             c.LastSeenMs,
			StreamFillCount24h:     c.FillCount24h,
			StreamActiveMinutes24h: c.ActiveMinutes24h,
			StreamDistinctCoins24h: c.DistinctCoins24h,
			StreamNotionalUsd24h:   c.NotionalUSD24h,
			StreamMaxSingleNtlUsd:  c.MaxSingleNtlUSD,
			StreamTakerRatio:       c.TakerRatio,
			PriorityScore:          c.PriorityScore,
			BackfillStatus:         "discovered",
		})
	}
	return a.Store.BatchUpsertTraderCandidates(ctx, params)
}

// MarkCandidateBackfilled 推进候选交易者状态至 'backfilled'。
func (a *TradeCollectorPGAdapter) MarkCandidateBackfilled(ctx context.Context, network, address string, earliestMs, latestMs int64, fillsCount int32) error {
	return a.Store.MarkTraderCandidateBackfilled(ctx, network, address, earliestMs, latestMs, fillsCount)
}

// MarkCandidateBackfilledWithTruncated 推进候选交易者状态并透传 fills_truncated 标记。
func (a *TradeCollectorPGAdapter) MarkCandidateBackfilledWithTruncated(ctx context.Context, network, address string, earliestMs, latestMs int64, fillsCount int32, fillsTruncated bool) error {
	return a.Store.MarkTraderCandidateBackfilledWithTruncated(ctx, network, address, earliestMs, latestMs, fillsCount, fillsTruncated)
}

// GetActiveRuntimeConfigJSON 读取 ops.runtime_configs 当前激活热调配置 JSON。
func (a *TradeCollectorPGAdapter) GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error) {
	row, err := a.Store.GetActiveRuntimeConfig(ctx, namespace)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active runtime config %s: %w", namespace, err)
	}
	return row.ValueJSON, nil
}

func (a *TradeCollectorPGAdapter) ClaimShardLease(ctx context.Context, shardID, serviceName string, shardIndex, shardCount int32, network, owner string, ttlSec int32) (trade_collector.ShardLease, error) {
	row, err := a.Store.ClaimShardLease(ctx, pg.ClaimShardLeaseParams{
		ShardID:     shardID,
		ServiceName: serviceName,
		ShardIndex:  shardIndex,
		ShardCount:  shardCount,
		Network:     network,
		Owner:       owner,
		LeaseSecs:   ttlSec,
	})
	if err != nil {
		return trade_collector.ShardLease{}, fmt.Errorf("claim shard lease: %w", err)
	}
	return toCollectorLease(row), nil
}

func (a *TradeCollectorPGAdapter) RenewShardLease(ctx context.Context, shardID, owner string, fenceToken int64, ttlSec, assignedCoins int32) (trade_collector.ShardLease, error) {
	row, err := a.Store.RenewShardLease(ctx, pg.RenewShardLeaseParams{
		ShardID:       shardID,
		Owner:         owner,
		FenceToken:    fenceToken,
		LeaseSecs:     ttlSec,
		AssignedCoins: assignedCoins,
	})
	if err != nil {
		return trade_collector.ShardLease{}, fmt.Errorf("renew shard lease: %w", err)
	}
	return toCollectorLease(row), nil
}

func (a *TradeCollectorPGAdapter) ClearShardDrainingOwner(ctx context.Context, shardID, drainingOwner string) error {
	if err := a.Store.ClearShardDrainingOwner(ctx, shardID, drainingOwner); err != nil {
		return fmt.Errorf("clear shard draining owner: %w", err)
	}
	return nil
}

func (a *TradeCollectorPGAdapter) CountActiveShardHandovers(ctx context.Context, serviceName string) (int64, error) {
	cnt, err := a.Store.CountActiveShardHandovers(ctx, serviceName)
	if err != nil {
		return 0, fmt.Errorf("count active shard handovers: %w", err)
	}
	return cnt, nil
}

func (a *TradeCollectorPGAdapter) GetSyncWatermark(ctx context.Context, taskType, network, scopeKey string) (trade_collector.SyncWatermark, bool, error) {
	row, err := a.Store.GetSyncWatermark(ctx, taskType, network, scopeKey)
	if err != nil {
		if pg.IsNotFound(err) {
			return trade_collector.SyncWatermark{}, false, nil
		}
		return trade_collector.SyncWatermark{}, false, fmt.Errorf("get sync watermark: %w", err)
	}
	var lastMs, earliestMs int64
	if row.LastSyncedTimeMs != nil {
		lastMs = *row.LastSyncedTimeMs
	}
	if row.EarliestCoveredTimeMs != nil {
		earliestMs = *row.EarliestCoveredTimeMs
	}
	var nextRetry time.Time
	if row.NextRetryAt != nil {
		nextRetry = *row.NextRetryAt
	}
	return trade_collector.SyncWatermark{
		TaskType:              row.TaskType,
		Network:               row.Network,
		ScopeKey:              row.ScopeKey,
		LastSyncedTimeMs:      lastMs,
		EarliestCoveredTimeMs: earliestMs,
		Status:                row.Status,
		ConsecutiveFailures:   row.ConsecutiveFailures,
		RecordsSyncedTotal:    row.RecordsSyncedTotal,
		IsTruncated:           row.IsTruncated,
		ReachedGenesis:        row.ReachedGenesis,
		NextRetryAt:           nextRetry,
	}, true, nil
}

func (a *TradeCollectorPGAdapter) AdvanceSyncWatermarkMonotonic(ctx context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64) error {
	return a.AdvanceSyncWatermarkWithFlags(ctx, taskType, network, scopeKey, lastSyncedMs, earliestMs, recordsAdded, false, false)
}

// AdvanceSyncWatermarkWithFlags 单调推进同步水位并透传截断/创世触达标记。
func (a *TradeCollectorPGAdapter) AdvanceSyncWatermarkWithFlags(ctx context.Context, taskType, network, scopeKey string, lastSyncedMs, earliestMs, recordsAdded int64, isTruncated, reachedGenesis bool) error {
	var lPtr, ePtr *int64
	if lastSyncedMs > 0 {
		lPtr = &lastSyncedMs
	}
	if earliestMs > 0 {
		ePtr = &earliestMs
	}
	if _, err := a.Store.AdvanceSyncWatermarkMonotonic(ctx, pg.AdvanceSyncWatermarkParams{
		TaskType:              taskType,
		Network:               network,
		ScopeKey:              scopeKey,
		LastSyncedTimeMs:      lPtr,
		EarliestCoveredTimeMs: ePtr,
		RecordsSyncedDelta:    recordsAdded,
		IsTruncated:           isTruncated,
		ReachedGenesis:        reachedGenesis,
	}); err != nil {
		return fmt.Errorf("advance sync watermark: %w", err)
	}
	return nil
}

func (a *TradeCollectorPGAdapter) MarkSyncWatermarkFailed(ctx context.Context, taskType, network, scopeKey, lastErr string) error {
	if errors.Is(ctx.Err(), context.Canceled) || strings.Contains(strings.ToLower(lastErr), "context canceled") {
		return nil
	}
	if err := a.Store.MarkSyncWatermarkFailed(ctx, taskType, network, scopeKey, lastErr); err != nil {
		return fmt.Errorf("mark sync watermark failed: %w", err)
	}
	return nil
}

func (a *TradeCollectorPGAdapter) ListActiveUniverseCoins(ctx context.Context, network string) ([]trade_collector.UniverseCoin, error) {
	rows, err := a.Store.ListActiveUniverseCoins(ctx, network)
	if err != nil {
		return nil, fmt.Errorf("list active universe coins: %w", err)
	}
	out := make([]trade_collector.UniverseCoin, len(rows))
	for i := range rows {
		var maxLev, szDec int32
		if rows[i].MaxLeverage != nil {
			maxLev = *rows[i].MaxLeverage
		}
		if rows[i].SzDecimals != nil {
			szDec = *rows[i].SzDecimals
		}
		out[i] = trade_collector.UniverseCoin{
			Network:         rows[i].Network,
			Coin:            rows[i].Coin,
			Tier:            rows[i].Tier,
			AssetClass:      rows[i].AssetClass,
			Dex:             rows[i].Dex,
			MarketType:      rows[i].MarketType,
			IsActive:        rows[i].IsActive,
			IsDelisted:      rows[i].IsDelisted,
			DayNtlVlmUSD:    rows[i].DayNtlVlmUsd,
			OpenInterestUSD: rows[i].OpenInterestUsd,
			MaxLeverage:     maxLev,
			SzDecimals:      szDec,
		}
	}
	return out, nil
}

func (a *TradeCollectorPGAdapter) UpsertUniverseCoin(ctx context.Context, coin trade_collector.UniverseCoin) error {
	maxLev := coin.MaxLeverage
	szDec := coin.SzDecimals
	if _, err := a.Store.UpsertUniverseCoin(ctx, pg.UpsertUniverseCoinParams{
		Network:         coin.Network,
		Coin:            coin.Coin,
		Tier:            coin.Tier,
		AssetClass:      coin.AssetClass,
		Dex:             coin.Dex,
		MarketType:      coin.MarketType,
		IsActive:        coin.IsActive,
		IsDelisted:      coin.IsDelisted,
		DayNtlVlmUsd:    coin.DayNtlVlmUSD,
		OpenInterestUsd: coin.OpenInterestUSD,
		MaxLeverage:     &maxLev,
		SzDecimals:      &szDec,
	}); err != nil {
		return fmt.Errorf("upsert universe coin: %w", err)
	}
	return nil
}

func toCollectorLease(r pg.CollectorShardLease) trade_collector.ShardLease {
	var ho, exp time.Time
	if r.HandoverAt != nil {
		ho = *r.HandoverAt
	}
	if r.LeaseExpiresAt != nil {
		exp = *r.LeaseExpiresAt
	}
	return trade_collector.ShardLease{
		ShardID:        r.ShardID,
		ServiceName:    r.ServiceName,
		ShardIndex:     r.ShardIndex,
		ShardCount:     r.ShardCount,
		Network:        r.Network,
		Owner:          r.Owner,
		DrainingOwner:  r.DrainingOwner,
		StandbyOwner:   r.StandbyOwner,
		FenceToken:     r.FenceToken,
		HandoverAt:     ho,
		LeaseExpiresAt: exp,
		AssignedCoins:  r.AssignedCoins,
	}
}

// TradeCollectorCHAdapter 将 ch.Client 适配为 trade_collector.CHWriter 与 ExtendedCHStore。
type TradeCollectorCHAdapter struct{ Client *ch.Client }

var (
	_ trade_collector.CHWriter        = (*TradeCollectorCHAdapter)(nil)
	_ trade_collector.ExtendedCHStore = (*TradeCollectorCHAdapter)(nil)
)

func (a *TradeCollectorCHAdapter) WriteFundingRates(ctx context.Context, rows []ch.FundingRateRow) error {
	return a.Client.WriteFundingRates(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderFills(ctx context.Context, rows []ch.TraderFillRow) error {
	return a.Client.WriteTraderFills(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderFundingPayments(ctx context.Context, rows []ch.TraderFundingPaymentRow) error {
	return a.Client.WriteTraderFundingPayments(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderLedgerUpdates(ctx context.Context, rows []ch.TraderLedgerUpdateRow) error {
	return a.Client.WriteTraderLedgerUpdates(ctx, rows)
}

func (a *TradeCollectorCHAdapter) WriteTraderPositionSnapshots(ctx context.Context, rows []ch.TraderPositionSnapshotRow) error {
	return a.Client.WriteTraderPositionSnapshots(ctx, rows)
}

func (a *TradeCollectorCHAdapter) DiscoverActiveTradersFromSlice(ctx context.Context, network string, fromMs int64, minFills, limit int) ([]ch.DiscoveredTrader, error) {
	return a.Client.DiscoverActiveTradersFromSlice(ctx, network, fromMs, minFills, limit)
}

func (a *TradeCollectorCHAdapter) ListRecentTraderFillAddresses(ctx context.Context, network string, limit int) ([]string, error) {
	return a.Client.ListRecentTraderFillAddresses(ctx, network, limit)
}

func (a *TradeCollectorCHAdapter) WriteMarketTradesSlice(ctx context.Context, rows []trade_collector.MarketTrade) error {
	chRows := make([]ch.MarketTradeSliceRow, len(rows))
	for i := range rows {
		chRows[i] = ch.MarketTradeSliceRow{
			Network:      rows[i].Network,
			Coin:         rows[i].Coin,
			Tid:          rows[i].TID,
			Side:         rows[i].Side,
			Px:           rows[i].Px,
			Sz:           rows[i].Sz,
			NotionalUSD:  rows[i].NotionalUSD,
			Buyer:        rows[i].Buyer,
			Seller:       rows[i].Seller,
			TakerAddress: rows[i].TakerAddress,
			MakerAddress: rows[i].MakerAddress,
			Hash:         rows[i].Hash,
			FillTimeMs:   rows[i].FillTimeMs,
			IngestedAtMs: rows[i].IngestedAtMs,
			IsWSSnapshot: rows[i].IsWSSnapshot,
			Source:       rows[i].Source,
		}
	}
	if err := a.Client.WriteMarketTradesSlice(ctx, chRows); err != nil {
		return fmt.Errorf("write market trades slice: %w", err)
	}
	return nil
}

func (a *TradeCollectorCHAdapter) WriteMarketCandles(ctx context.Context, rows []trade_collector.MarketCandle) error {
	chRows := make([]ch.MarketCandleRow, len(rows))
	for i := range rows {
		chRows[i] = ch.MarketCandleRow{
			Network:      rows[i].Network,
			Coin:         rows[i].Coin,
			Interval:     rows[i].Interval,
			OpenTimeMs:   rows[i].OpenTimeMs,
			CloseTimeMs:  rows[i].CloseTimeMs,
			Open:         rows[i].Open,
			High:         rows[i].High,
			Low:          rows[i].Low,
			Close:        rows[i].Close,
			Volume:       rows[i].Volume,
			QuoteVolume:  rows[i].QuoteVolume,
			TradeCount:   rows[i].TradeCount,
			IsClosed:     rows[i].IsClosed,
			IngestedAtMs: rows[i].IngestedAtMs,
			Source:       rows[i].Source,
		}
	}
	if err := a.Client.WriteMarketCandles(ctx, chRows); err != nil {
		return fmt.Errorf("write market candles: %w", err)
	}
	return nil
}
