// Package adapter 提供 radar-worker 专用的 PG/CH 存储适配器。
package adapter

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/services/radar-worker/internal/radar_worker"
)

// RadarPGAdapter 将 pg.Store 适配为 radar_worker.RadarStore。
type RadarPGAdapter struct{ Store *pg.Store }

var (
	_ radar_worker.RadarStore        = (*RadarPGAdapter)(nil)
	_ radar_worker.WhitelistedReader = (*RadarPGAdapter)(nil)
)

// ListWhitelistedDirections 返回当前 PG 中在榜标的（lowercase address -> follow_direction）。
func (a *RadarPGAdapter) ListWhitelistedDirections(ctx context.Context) (map[string]string, error) {
	rows, err := a.Store.ListWhalesByStatusesFilter(ctx, []string{"whitelisted"}, "", "", 1000, 0)
	if err != nil {
		return nil, fmt.Errorf("list whitelisted directions: %w", err)
	}
	out := make(map[string]string, len(rows))
	for i := range rows {
		out[strings.ToLower(strings.TrimSpace(rows[i].Address))] = rows[i].FollowDirection
	}
	return out, nil
}

func (a *RadarPGAdapter) GetActiveFilterRuleset(ctx context.Context) (*radar_worker.FilterRuleset, error) {
	row, err := a.Store.GetActiveFilterRuleset(ctx)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active filter ruleset: %w", err)
	}
	var rs radar_worker.FilterRuleset
	rs.RulesetHash = row.RulesetHash
	rs.Name = row.Name
	if len(row.PreFilterConfig) > 0 {
		if uErr := json.Unmarshal(row.PreFilterConfig, &rs.PreFilterConfig); uErr != nil {
			return nil, fmt.Errorf("unmarshal pre_filter_config: %w", uErr)
		}
	}
	if len(row.AntiCheatThresholds) > 0 {
		if uErr := json.Unmarshal(row.AntiCheatThresholds, &rs.AntiCheatThresholds); uErr != nil {
			return nil, fmt.Errorf("unmarshal anti_cheat_thresholds: %w", uErr)
		}
	}
	if len(row.CopyabilityWeights) > 0 {
		if uErr := json.Unmarshal(row.CopyabilityWeights, &rs.CopyabilityWeights); uErr != nil {
			return nil, fmt.Errorf("unmarshal copyability_weights: %w", uErr)
		}
	}
	if len(row.StyleClassifierConfig) > 0 {
		if uErr := json.Unmarshal(row.StyleClassifierConfig, &rs.StyleClassifierConfig); uErr != nil {
			return nil, fmt.Errorf("unmarshal style_classifier_config: %w", uErr)
		}
	}
	return &rs, nil
}

func (a *RadarPGAdapter) GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error) {
	row, err := a.Store.GetActiveRuntimeConfig(ctx, namespace)
	if err != nil {
		if pg.IsNotFound(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active runtime config: %w", err)
	}
	return row.ValueJSON, nil
}

func (a *RadarPGAdapter) ListTraderCandidates(ctx context.Context, network string, limit int) ([]radar_worker.TraderCandidate, error) {
	if limit <= 0 {
		limit = 200
	}
	rows, err := a.Store.ListRadarCandidatesDueForEval(ctx, network, int32(limit)) //nolint:gosec // 上方限制合理
	if err != nil {
		return nil, fmt.Errorf("list radar candidates due for eval: %w", err)
	}
	out := make([]radar_worker.TraderCandidate, len(rows))
	for i := range rows {
		var reasons []string
		if len(rows[i].AntiCheatReasons) > 0 {
			if uErr := json.Unmarshal(rows[i].AntiCheatReasons, &reasons); uErr != nil {
				return nil, fmt.Errorf("unmarshal anti_cheat_reasons: %w", uErr)
			}
		}
		var copyScore float64
		if rows[i].CopyabilityScore != nil {
			copyScore = *rows[i].CopyabilityScore
		}
		out[i] = radar_worker.TraderCandidate{
			Network:                rows[i].Network,
			Address:                rows[i].Address,
			DiscoverySource:        rows[i].DiscoverySource,
			FirstSeenMs:            rows[i].FirstSeenMs,
			LastSeenMs:             rows[i].LastSeenMs,
			StreamFillCount24h:     int(rows[i].StreamFillCount24h),
			StreamActiveMinutes24h: int(rows[i].StreamActiveMinutes24h),
			StreamDistinctCoins24h: int(rows[i].StreamDistinctCoins24h),
			StreamNotionalUSD24h:   rows[i].StreamNotionalUsd24h,
			StreamMaxSingleNtlUSD:  rows[i].StreamMaxSingleNtlUsd,
			StreamTakerRatio:       rows[i].StreamTakerRatio,
			PriorityScore:          rows[i].PriorityScore,
			BackfillStatus:         rows[i].BackfillStatus,
			FillsEarliestMs:        rows[i].FillsEarliestMs,
			FillsLatestMs:          rows[i].FillsLatestMs,
			FillsCount90d:          int(rows[i].FillsCount90d),
			FillsTruncated:         rows[i].FillsTruncated,
			AntiCheatStatus:        rows[i].AntiCheatStatus,
			AntiCheatReasons:       reasons,
			CopyabilityScore:       copyScore,
			StyleTag:               rows[i].StyleTag,
			RulesetHash:            rows[i].RulesetHash,
			MetricsSnapshot:        rows[i].MetricsSnapshot,
		}
	}
	return out, nil
}

func (a *RadarPGAdapter) UpsertWhale(ctx context.Context, w radar_worker.WhaleRecord) error {
	addr := strings.ToLower(w.Address)
	prev, prevErr := a.Store.GetWhale(ctx, addr)
	hasPrev := prevErr == nil
	score := w.Score
	winRate := w.WinRate
	retRate := w.RetentionRate60s
	maxDD := w.MaxDrawdown
	avgLev := w.AvgLeverage
	copyScore := w.CopyabilityScore
	pnl := w.PnL90dUSDC
	if _, err := a.Store.UpsertWhale(ctx, pg.UpsertWhaleParams{
		Address:          addr,
		Source:           w.Source,
		Status:           w.Status,
		Tier:             w.Tier,
		FollowDirection:  w.FollowDirection,
		StyleTag:         w.StyleTag,
		Score:            &score,
		CopyabilityScore: &copyScore,
		AntiCheatStatus:  w.AntiCheatStatus,
		Pnl90dUsdc:       &pnl,
		WinRate:          &winRate,
		RetentionRate60s: &retRate,
		MaxDrawdown:      &maxDD,
		AvgLeverage:      &avgLev,
		RulesetHash:      w.RulesetHash,
		DemotionReason:   w.DemotionReason,
		MetricsSnapshot:  w.MetricsSnapshot,
	}); err != nil {
		return fmt.Errorf("upsert whale: %w", err)
	}
	// 仅在首次进入池或状态/方向发生实质变化时写入不可变流水，防止周期复算刷爆表。
	eventType := ""
	fromStatus, fromDir := "", ""
	if hasPrev {
		fromStatus, fromDir = prev.Status, prev.FollowDirection
		switch {
		case prev.Status != "whitelisted" && w.Status == "whitelisted":
			eventType = "reinstated"
		case prev.Status == "whitelisted" && w.Status == "demoted":
			eventType = "demoted"
		case prev.Status == "whitelisted" && w.Status == "eliminated":
			eventType = "eliminated"
		case prev.Status == "whitelisted" && w.Status == "whitelisted" && prev.FollowDirection != w.FollowDirection:
			eventType = "direction_switched"
		}
	} else if w.Status == "whitelisted" {
		eventType = "promoted"
	}
	if eventType != "" {
		net := strings.TrimSpace(w.Network)
		if net == "" {
			net = "mainnet"
		}
		_ = a.Store.InsertRadarPoolEvent(ctx, pg.RadarPoolEventRecord{
			Network:        net,
			Address:        addr,
			EventType:      eventType,
			FromStatus:     fromStatus,
			ToStatus:       w.Status,
			FromDirection:  fromDir,
			ToDirection:    w.FollowDirection,
			Tier:           w.Tier,
			PrimaryReason:  w.DemotionReason,
			KeyMetricsJSON: w.MetricsSnapshot,
		})
	}
	return nil
}

func (a *RadarPGAdapter) UpsertTraderCandidate(ctx context.Context, c radar_worker.TraderCandidate) error {
	addr := strings.ToLower(c.Address)
	// 若已存在评估字段，先通过 UpdateTraderCandidateEvaluation 完整回写；若目标行不存在再走发现态 UPSERT 后回写评估。
	if c.AntiCheatStatus != "" || c.CopyabilityScore != 0 || c.RulesetHash != "" || len(c.MetricsSnapshot) > 0 {
		reasonsBytes, mErr := json.Marshal(c.AntiCheatReasons)
		if mErr != nil || c.AntiCheatReasons == nil {
			reasonsBytes = []byte("[]")
		}
		copyScore := c.CopyabilityScore
		raw15 := c.NetCopyExpectancy15sRawBps
		all15 := c.NetCopyExpectancy15sAllBps
		raw30 := c.NetCopyExpectancy30sRawBps
		all30 := c.NetCopyExpectancy30sAllBps
		fillsTrunc := c.FillsTruncated
		antiCheat := c.AntiCheatStatus
		if antiCheat == "" {
			antiCheat = "pending"
		}
		evalParams := pg.UpdateTraderCandidateEvaluationParams{
			Network:                      c.Network,
			Address:                      addr,
			BackfillStatus:               c.BackfillStatus,
			FillsEarliestMs:              c.FillsEarliestMs,
			FillsLatestMs:                c.FillsLatestMs,
			FillsCount90d:                int32(c.FillsCount90d), //nolint:gosec // 合理计数
			AntiCheatStatus:              antiCheat,
			AntiCheatReasons:             reasonsBytes,
			CopyabilityScore:             &copyScore,
			NetCopyExpectancy15sRawBps:   &raw15,
			NetCopyExpectancy15sAllInBps: &all15,
			NetCopyExpectancy30sRawBps:   &raw30,
			NetCopyExpectancy30sAllInBps: &all30,
			StyleTag:                     c.StyleTag,
			RulesetHash:                  c.RulesetHash,
			MetricsSnapshot:              c.MetricsSnapshot,
			FillsTruncated:               &fillsTrunc,
		}
		_, err := a.Store.UpdateTraderCandidateEvaluation(ctx, evalParams)
		if err == nil {
			return nil
		}
		if !pg.IsNotFound(err) {
			return fmt.Errorf("update trader candidate evaluation: %w", err)
		}
		if _, insErr := a.Store.UpsertTraderCandidate(ctx, pg.UpsertTraderCandidateParams{
			Network:                c.Network,
			Address:                addr,
			DiscoverySource:        c.DiscoverySource,
			FirstSeenMs:            c.FirstSeenMs,
			LastSeenMs:             c.LastSeenMs,
			StreamFillCount24h:     int32(c.StreamFillCount24h),     //nolint:gosec // 合理计数
			StreamActiveMinutes24h: int32(c.StreamActiveMinutes24h), //nolint:gosec // 合理计数
			StreamDistinctCoins24h: int32(c.StreamDistinctCoins24h), //nolint:gosec // 合理计数
			StreamNotionalUsd24h:   c.StreamNotionalUSD24h,
			StreamMaxSingleNtlUsd:  c.StreamMaxSingleNtlUSD,
			StreamTakerRatio:       c.StreamTakerRatio,
			PriorityScore:          c.PriorityScore,
			BackfillStatus:         c.BackfillStatus,
		}); insErr != nil {
			return fmt.Errorf("upsert trader candidate: %w", insErr)
		}
		if _, updErr := a.Store.UpdateTraderCandidateEvaluation(ctx, evalParams); updErr != nil {
			return fmt.Errorf("update trader candidate evaluation after upsert: %w", updErr)
		}
		return nil
	}
	if _, err := a.Store.UpsertTraderCandidate(ctx, pg.UpsertTraderCandidateParams{
		Network:                c.Network,
		Address:                addr,
		DiscoverySource:        c.DiscoverySource,
		FirstSeenMs:            c.FirstSeenMs,
		LastSeenMs:             c.LastSeenMs,
		StreamFillCount24h:     int32(c.StreamFillCount24h),     //nolint:gosec // 合理计数
		StreamActiveMinutes24h: int32(c.StreamActiveMinutes24h), //nolint:gosec // 合理计数
		StreamDistinctCoins24h: int32(c.StreamDistinctCoins24h), //nolint:gosec // 合理计数
		StreamNotionalUsd24h:   c.StreamNotionalUSD24h,
		StreamMaxSingleNtlUsd:  c.StreamMaxSingleNtlUSD,
		StreamTakerRatio:       c.StreamTakerRatio,
		PriorityScore:          c.PriorityScore,
		BackfillStatus:         c.BackfillStatus,
	}); err != nil {
		return fmt.Errorf("upsert trader candidate: %w", err)
	}
	return nil
}

func (a *RadarPGAdapter) InsertCandidatePoolDailySnapshot(ctx context.Context, s radar_worker.DailySnapshotRecord) error {
	if err := a.Store.InsertCandidatePoolDailySnapshot(ctx, pg.InsertCandidatePoolDailySnapshotParams{
		SnapshotDate:   s.SnapshotDate,
		Network:        s.Network,
		Address:        strings.ToLower(s.Address),
		FirstSeenMs:    s.FirstSeenMs,
		BackfillStatus: s.BackfillStatus,
		RulesetHash:    s.RulesetHash,
	}); err != nil {
		return fmt.Errorf("insert candidate pool daily snapshot: %w", err)
	}
	return nil
}

// RadarCHAdapter 将 ch.Client 适配为 radar_worker.CHViewReader。
type RadarCHAdapter struct{ Client *ch.Client }

var (
	_ radar_worker.CHViewReader    = (*RadarCHAdapter)(nil)
	_ radar_worker.CandleBarReader = (*RadarCHAdapter)(nil)
	_ radar_worker.Candle15mReader = (*RadarCHAdapter)(nil)
)

// QueryMarketCandles15mForCoins 按币种列表只读加载去重 15m 永续 K 线并按币种分组。
func (a *RadarCHAdapter) QueryMarketCandles15mForCoins(ctx context.Context, network string, coins []string, fromMs, toMs int64) (map[string][]radar_worker.CandleBar, error) {
	rows, err := a.Client.QueryMarketCandles15mForCoins(ctx, network, coins, fromMs, toMs)
	if err != nil {
		return nil, fmt.Errorf("query market candles 15m for coins: %w", err)
	}
	out := make(map[string][]radar_worker.CandleBar, len(coins))
	for i := range rows {
		c := rows[i].Coin
		out[c] = append(out[c], radar_worker.CandleBar{
			CloseTimeMs: rows[i].CloseTimeMs,
			High:        rows[i].High,
			Low:         rows[i].Low,
			Close:       rows[i].Close,
		})
	}
	return out, nil
}

// QueryMarketCandles1hForRadar 一次性只读加载去重 1h 永续 K 线并按币种分组。
func (a *RadarCHAdapter) QueryMarketCandles1hForRadar(ctx context.Context, network string, fromMs, toMs int64) (map[string][]radar_worker.CandleBar, error) {
	rows, err := a.Client.QueryMarketCandles1hForRadar(ctx, network, fromMs, toMs)
	if err != nil {
		return nil, fmt.Errorf("query market candles 1h for radar: %w", err)
	}
	out := make(map[string][]radar_worker.CandleBar, 256)
	for i := range rows {
		c := rows[i].Coin
		out[c] = append(out[c], radar_worker.CandleBar{
			CloseTimeMs: rows[i].CloseTimeMs,
			High:        rows[i].High,
			Low:         rows[i].Low,
			Close:       rows[i].Close,
		})
	}
	return out, nil
}

func (a *RadarCHAdapter) QueryTraderFillsDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]radar_worker.TraderFill, error) {
	rows, err := a.Client.ReadWhaleFillsPIT(ctx, ch.WhaleFillsPITQuery{
		Network:       network,
		TraderAddress: trader,
		FromMs:        fromMs,
		CutoffMs:      toMs,
		Limit:         10000,
	})
	if err != nil {
		return nil, fmt.Errorf("query trader fills dedup: %w", err)
	}
	out := make([]radar_worker.TraderFill, len(rows))
	for i := range rows {
		px, _ := rows[i].Px.Float64()
		sz, _ := rows[i].Sz.Float64()
		ntl, _ := rows[i].NotionalUSD.Float64()
		sp, _ := rows[i].StartPosition.Float64()
		pnl, _ := rows[i].ClosedPnl.Float64()
		fee, _ := rows[i].Fee.Float64()
		out[i] = radar_worker.TraderFill{
			Network:       rows[i].Network,
			TraderAddress: rows[i].TraderAddress,
			TID:           rows[i].Tid,
			Coin:          rows[i].Coin,
			MarketType:    rows[i].MarketType,
			Side:          rows[i].Side,
			Dir:           rows[i].Dir,
			Px:            px,
			Sz:            sz,
			NotionalUSD:   ntl,
			StartPosition: sp,
			ClosedPnL:     pnl,
			Fee:           fee,
			Crossed:       rows[i].Crossed == 1,
			FillTimeMs:    rows[i].FillTimeMs,
		}
	}
	return out, nil
}

func (a *RadarCHAdapter) QueryTraderFundingDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]radar_worker.FundingPayment, error) {
	rows, err := a.Client.QueryTraderFundingDedup(ctx, network, trader, fromMs, toMs)
	if err != nil {
		return nil, fmt.Errorf("query trader funding dedup: %w", err)
	}
	out := make([]radar_worker.FundingPayment, len(rows))
	for i := range rows {
		usdcAmt, _ := rows[i].USDCAmount.Float64()
		szi, _ := rows[i].Szi.Float64()
		rate, _ := rows[i].FundingRate.Float64()
		out[i] = radar_worker.FundingPayment{
			Network:       rows[i].Network,
			TraderAddress: rows[i].TraderAddress,
			Coin:          rows[i].Coin,
			FundingTimeMs: rows[i].FundingTimeMs,
			USDCAmount:    usdcAmt,
			Szi:           szi,
			FundingRate:   rate,
		}
	}
	return out, nil
}

func (a *RadarCHAdapter) QueryTraderSnapshotsDedup(ctx context.Context, network, trader string, fromMs, toMs int64) ([]radar_worker.PositionSnapshot, error) {
	rows, err := a.Client.QueryTraderSnapshotsDedup(ctx, network, trader, fromMs, toMs)
	if err != nil {
		return nil, fmt.Errorf("query trader snapshots dedup: %w", err)
	}
	out := make([]radar_worker.PositionSnapshot, len(rows))
	for i := range rows {
		acctVal, _ := rows[i].AccountValue.Float64()
		effVal, _ := rows[i].EffectiveAccountValue.Float64()
		ntl, _ := rows[i].TotalNtlPos.Float64()
		margin, _ := rows[i].TotalMarginUsed.Float64()
		upnl, _ := rows[i].TotalUnrealizedPnl.Float64()
		out[i] = radar_worker.PositionSnapshot{
			Network:                rows[i].Network,
			TraderAddress:          rows[i].TraderAddress,
			SnapshotTimeMs:         rows[i].SnapshotTimeMs,
			AccountValue:           acctVal,
			EffectiveAccountValue:  effVal,
			TotalNtlPos:            ntl,
			TotalMarginUsed:        margin,
			TotalUnrealizedPnL:     upnl,
			UnrealizedPnLRatio:     rows[i].UnrealizedPnlRatio,
			PerpUnrealizedPnLRatio: rows[i].PerpUnrealizedPnlRatio,
			PerpNetDeltaRatio:      rows[i].PerpNetDeltaRatio,
			SpotPerpHedgeRatio:     rows[i].SpotPerpHedgeRatio,
			OpenPositionsCount:     rows[i].OpenPositionsCount,
			MaxPositionLeverage:    rows[i].MaxPositionLeverage,
		}
	}
	return out, nil
}
