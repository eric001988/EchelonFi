package radar_worker

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/shopspring/decimal"
)

const sevenDaysMs int64 = 7 * 24 * 60 * 60 * 1000

// DefaultRuleset 返回对齐历史红线的默认活跃规则集。
func DefaultRuleset() FilterRuleset {
	rs := FilterRuleset{
		Name: "default_radar_ruleset",
		PreFilterConfig: PreFilterConfig{
			MinTrades7d:         HardMinTrades7d,
			MinClosedTrades:     10,
			MinNotionalUSD90d:   50000,
			MinAccountValueUSDC: 1000,
		},
		AntiCheatThresholds: AntiCheatThresholds{
			MaxSpotPerpHedgeRatio:    0.70,
			MinAbsNetDeltaForHedge:   0.15,
			MaxWashFlipRatio:         0.60,
			MaxFundingDominance:      0.35,
			MaxMakerRatioForMM:       0.85,
			MaxMartingaleAddRatio:    0.45,
			MaxUnrealizedLossRatio:   -0.35,
			MinWinRateFloor:          0.35,
			MaxProfitFactorCap:       DefaultMaxProfitFactorCap,
			PriorLossTradesSmoothing: 1.0,
			MaxOpenToCloseRatio:      4.0,
			MaxLossAsymmetryRatio:    5.0,
			MinLossesForReliableEdge: 3,
			RequirePositiveTakerEdge: true,
		},
		CopyabilityWeights: CopyabilityWeights{
			WinRate:      0.25,
			ProfitFactor: 0.25,
			Drawdown:     0.20,
			Retention:    0.15,
			Expectancy:   0.15,
		},
		StyleClassifierConfig: StyleClassifierConfig{
			AggressiveLeverageThreshold:   10.0,
			ConservativeLeverageThreshold: 4.0,
			AggressiveDrawdownThreshold:   0.25,
			ConservativeDrawdownThreshold: 0.10,
			AggressiveTakerRatioThreshold: 0.70,
		},
	}
	rs.RulesetHash = ComputeRulesetHash(rs)
	return rs
}

// ComputeRulesetHash 计算规则集内容摘要（64 位小写 SHA-256 hex，对齐 radar.filter_rulesets.ruleset_hash）。
func ComputeRulesetHash(rs FilterRuleset) string {
	payload := struct {
		PreFilter  PreFilterConfig       `json:"pre_filter_config"`
		AntiCheat  AntiCheatThresholds   `json:"anti_cheat_thresholds"`
		Weights    CopyabilityWeights    `json:"copyability_weights"`
		StyleRules StyleClassifierConfig `json:"style_classifier_config"`
	}{
		PreFilter:  rs.PreFilterConfig,
		AntiCheat:  rs.AntiCheatThresholds,
		Weights:    rs.CopyabilityWeights,
		StyleRules: rs.StyleClassifierConfig,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		sum := sha256.Sum256([]byte(rs.Name))
		return hex.EncodeToString(sum[:])
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func normalizeRuleset(rs FilterRuleset) FilterRuleset {
	def := DefaultRuleset()
	// 硬红线：近 7 天交易笔数阈值不得低于 20 笔。
	if rs.PreFilterConfig.MinTrades7d < HardMinTrades7d {
		rs.PreFilterConfig.MinTrades7d = HardMinTrades7d
	}
	if rs.PreFilterConfig.MinClosedTrades <= 0 {
		rs.PreFilterConfig.MinClosedTrades = def.PreFilterConfig.MinClosedTrades
	}
	if rs.AntiCheatThresholds.MaxSpotPerpHedgeRatio <= 0 {
		rs.AntiCheatThresholds.MaxSpotPerpHedgeRatio = def.AntiCheatThresholds.MaxSpotPerpHedgeRatio
	}
	if rs.AntiCheatThresholds.MinAbsNetDeltaForHedge <= 0 {
		rs.AntiCheatThresholds.MinAbsNetDeltaForHedge = def.AntiCheatThresholds.MinAbsNetDeltaForHedge
	}
	if rs.AntiCheatThresholds.MaxWashFlipRatio <= 0 {
		rs.AntiCheatThresholds.MaxWashFlipRatio = def.AntiCheatThresholds.MaxWashFlipRatio
	}
	if rs.AntiCheatThresholds.MaxFundingDominance <= 0 {
		rs.AntiCheatThresholds.MaxFundingDominance = def.AntiCheatThresholds.MaxFundingDominance
	}
	if rs.AntiCheatThresholds.MaxMakerRatioForMM <= 0 {
		rs.AntiCheatThresholds.MaxMakerRatioForMM = def.AntiCheatThresholds.MaxMakerRatioForMM
	}
	if rs.AntiCheatThresholds.MaxMartingaleAddRatio <= 0 {
		rs.AntiCheatThresholds.MaxMartingaleAddRatio = def.AntiCheatThresholds.MaxMartingaleAddRatio
	}
	if rs.AntiCheatThresholds.MaxUnrealizedLossRatio >= 0 {
		rs.AntiCheatThresholds.MaxUnrealizedLossRatio = def.AntiCheatThresholds.MaxUnrealizedLossRatio
	}
	if rs.AntiCheatThresholds.MaxProfitFactorCap <= 0 || math.IsNaN(rs.AntiCheatThresholds.MaxProfitFactorCap) || math.IsInf(rs.AntiCheatThresholds.MaxProfitFactorCap, 0) {
		rs.AntiCheatThresholds.MaxProfitFactorCap = def.AntiCheatThresholds.MaxProfitFactorCap
	}
	if rs.AntiCheatThresholds.PriorLossTradesSmoothing <= 0 {
		rs.AntiCheatThresholds.PriorLossTradesSmoothing = def.AntiCheatThresholds.PriorLossTradesSmoothing
	}
	w := rs.CopyabilityWeights
	if w.WinRate+w.ProfitFactor+w.Drawdown+w.Retention+w.Expectancy <= 0 {
		rs.CopyabilityWeights = def.CopyabilityWeights
	}
	if rs.StyleClassifierConfig.AggressiveLeverageThreshold <= 0 {
		rs.StyleClassifierConfig.AggressiveLeverageThreshold = def.StyleClassifierConfig.AggressiveLeverageThreshold
	}
	if rs.StyleClassifierConfig.ConservativeLeverageThreshold <= 0 {
		rs.StyleClassifierConfig.ConservativeLeverageThreshold = def.StyleClassifierConfig.ConservativeLeverageThreshold
	}
	if rs.StyleClassifierConfig.AggressiveDrawdownThreshold <= 0 {
		rs.StyleClassifierConfig.AggressiveDrawdownThreshold = def.StyleClassifierConfig.AggressiveDrawdownThreshold
	}
	if rs.StyleClassifierConfig.ConservativeDrawdownThreshold <= 0 {
		rs.StyleClassifierConfig.ConservativeDrawdownThreshold = def.StyleClassifierConfig.ConservativeDrawdownThreshold
	}
	if rs.StyleClassifierConfig.AggressiveTakerRatioThreshold <= 0 {
		rs.StyleClassifierConfig.AggressiveTakerRatioThreshold = def.StyleClassifierConfig.AggressiveTakerRatioThreshold
	}
	if rs.RulesetHash == "" {
		rs.RulesetHash = ComputeRulesetHash(rs)
	}
	return rs
}

// ComputeFiniteProfitFactor 计算严格有限的盈亏比（杜绝 Inf/NaN）。
// 无亏损样本但存在盈利时，采用贝叶斯虚拟亏损先验平滑并夹紧至 [0, cap]。
func ComputeFiniteProfitFactor(grossProfit, grossLossAbs float64, winCount int, priorLossTrades, cap float64) (pf float64, smoothed, zeroLoss bool) {
	if cap <= 0 || math.IsNaN(cap) || math.IsInf(cap, 0) {
		cap = DefaultMaxProfitFactorCap
	}
	if math.IsNaN(grossProfit) || math.IsInf(grossProfit, 0) || grossProfit < 0 {
		grossProfit = 0
	}
	if math.IsNaN(grossLossAbs) || math.IsInf(grossLossAbs, 0) || grossLossAbs < 0 {
		grossLossAbs = 0
	}
	if priorLossTrades <= 0 || math.IsNaN(priorLossTrades) || math.IsInf(priorLossTrades, 0) {
		priorLossTrades = 1.0
	}

	if grossLossAbs > 0 {
		return finiteClamp(grossProfit/grossLossAbs, 0, cap), false, false
	}
	if grossProfit <= 0 {
		return 0, false, true
	}
	// 无亏损样本：严禁返回 +Inf，使用先验亏损平滑得到有界盈亏比。
	avgWin := grossProfit
	if winCount > 0 {
		avgWin = grossProfit / float64(winCount)
	}
	priorLoss := max(avgWin*priorLossTrades, grossProfit*0.25, 1.0)
	return finiteClamp(grossProfit/priorLoss, 0, cap), true, true
}

// ClassifyTradingStyle 将锦鲤映射至业务三分类风格标签：aggressive / balanced / conservative。
func ClassifyTradingStyle(avgLeverage, maxDrawdown, takerRatio float64, cfg StyleClassifierConfig) string {
	avgLeverage = finiteClamp(avgLeverage, 0, 200)
	maxDrawdown = finiteClamp(maxDrawdown, 0, 1)
	takerRatio = finiteClamp(takerRatio, 0, 1)

	if avgLeverage >= cfg.AggressiveLeverageThreshold ||
		maxDrawdown >= cfg.AggressiveDrawdownThreshold ||
		(avgLeverage >= (cfg.AggressiveLeverageThreshold*0.8) && takerRatio >= cfg.AggressiveTakerRatioThreshold) {
		return StyleAggressive
	}
	if avgLeverage <= cfg.ConservativeLeverageThreshold && maxDrawdown <= cfg.ConservativeDrawdownThreshold {
		return StyleConservative
	}
	return StyleBalanced
}

func classifyCandidateStyle(distinctCoins int, styleTag string, washFlipRatio float64) string {
	switch {
	case distinctCoins >= 5:
		return CandidateStyleMultiAssetRotator
	case distinctCoins == 1:
		return CandidateStyleSingleSpecialist
	case styleTag == StyleAggressive:
		return CandidateStyleBreakoutMomentum
	case styleTag == StyleConservative && washFlipRatio < 0.25:
		return CandidateStyleMeanReversion
	case distinctCoins >= 2:
		return CandidateStyleTrendSwing
	default:
		return CandidateStyleUnknown
	}
}

// Fetch15mCandlesFn 为可选回调：按币种列表按需加载 15m 永续 K 线用于 L4 精验。
type Fetch15mCandlesFn func(coins []string) (map[string][]CandleBar, error)

// EvaluateTrader 对单个候选交易者执行活跃度硬过滤、反作弊检测、有限指标计算与风格打标（无外部 K 线）。
func EvaluateTrader(
	cand TraderCandidate,
	fills []TraderFill,
	fundings []FundingPayment,
	snapshots []PositionSnapshot,
	rc *RuntimeConfig,
	asOfMs int64,
) EvaluationResult {
	return EvaluateTraderWithOptions(cand, fills, fundings, snapshots, nil, nil, "", rc, asOfMs)
}

// EvaluateTraderWithCandles 执行 L3 结构性去噪与 L4 1h 盲跟矩阵验证。
func EvaluateTraderWithCandles(
	cand TraderCandidate,
	fills []TraderFill,
	fundings []FundingPayment,
	snapshots []PositionSnapshot,
	candlesByCoin map[string][]CandleBar,
	rc *RuntimeConfig,
	asOfMs int64,
) EvaluationResult {
	return EvaluateTraderWithOptions(cand, fills, fundings, snapshots, candlesByCoin, nil, "", rc, asOfMs)
}

// EvaluateTraderWithOptions 执行完整 L3 去噪 + L4(1h 初筛 -> 15m+资金费精验) + 双阈值迟滞保级裁决。
func EvaluateTraderWithOptions(
	cand TraderCandidate,
	fills []TraderFill,
	fundings []FundingPayment,
	snapshots []PositionSnapshot,
	candles1h map[string][]CandleBar,
	fetch15m Fetch15mCandlesFn,
	existingDir string,
	rc *RuntimeConfig,
	asOfMs int64,
) EvaluationResult {
	rs := normalizeRuleset(rc.Ruleset)
	addr := strings.ToLower(strings.TrimSpace(cand.Address))
	network := rc.Network
	if network == "" {
		network = DefaultNetwork
	}

	sortedFills := slices.Clone(fills)
	sort.Slice(sortedFills, func(i, j int) bool {
		if sortedFills[i].FillTimeMs != sortedFills[j].FillTimeMs {
			return sortedFills[i].FillTimeMs < sortedFills[j].FillTimeMs
		}
		return sortedFills[i].TID < sortedFills[j].TID
	})

	cutoff7d := asOfMs - sevenDaysMs
	var (
		trades7d       int
		closedTrades   int
		winCount       int
		lossCount      int
		grossProfit    float64
		grossLossAbs   float64
		realizedPnL    float64
		totalFees      float64
		totalNotional  float64
		takerCount     int
		makerCount     int
		distinctCoins  = make(map[string]struct{})
		coinNotional   = make(map[string]float64)
		earliestMs     int64
		latestMs       int64
		washFlipCount  int
		addCount       int
		martingaleAdds int
		pureOpenCount  int
		lastFillByCoin = make(map[string]TraderFill)
		closedBatches  = make([]closedBatch, 0, 64)
	)

	equity := 0.0
	peakEquity := 0.0
	maxDrawdownAbs := 0.0

	for _, f := range sortedFills {
		if f.FillTimeMs >= cutoff7d && f.FillTimeMs <= asOfMs {
			trades7d++
		}
		if earliestMs == 0 || f.FillTimeMs < earliestMs {
			earliestMs = f.FillTimeMs
		}
		if f.FillTimeMs > latestMs {
			latestMs = f.FillTimeMs
		}
		if f.Coin != "" {
			distinctCoins[f.Coin] = struct{}{}
			coinNotional[f.Coin] += math.Abs(f.NotionalUSD)
		}
		totalNotional += math.Abs(f.NotionalUSD)
		totalFees += f.Fee
		if f.Crossed {
			takerCount++
		} else {
			makerCount++
		}

		// 检测短窗同币反向对敲刷量（60s 内同币反方向成交）
		if prev, ok := lastFillByCoin[f.Coin]; ok && f.Side != prev.Side && f.FillTimeMs-prev.FillTimeMs <= 60_000 {
			washFlipCount++
		}
		// 检测马丁加仓：同向扩大仓位且入场价劣于上次均价（逆势加仓）
		if prev, ok := lastFillByCoin[f.Coin]; ok && f.Side == prev.Side && math.Abs(f.StartPosition) > 0 && isPositionIncreasing(f) {
			addCount++
			if (f.Side == "B" && f.Px < prev.Px*0.995) || (f.Side == "A" && f.Px > prev.Px*1.005) {
				martingaleAdds++
			}
		}
		lastFillByCoin[f.Coin] = f

		if f.ClosedPnL != 0 {
			closedTrades++
			realizedPnL += f.ClosedPnL
			if f.ClosedPnL > 0 {
				winCount++
				grossProfit += f.ClosedPnL
			} else {
				lossCount++
				grossLossAbs += math.Abs(f.ClosedPnL)
			}
			// 按同币种 + 60s 相邻平仓窗口聚合批次盈亏，减轻部分成交/碎单放大亏损不对称度。
			if n := len(closedBatches); n > 0 && closedBatches[n-1].coin == f.Coin && f.FillTimeMs-closedBatches[n-1].lastTimeMs <= 60_000 {
				closedBatches[n-1].pnl += f.ClosedPnL
				closedBatches[n-1].lastTimeMs = f.FillTimeMs
			} else {
				closedBatches = append(closedBatches, closedBatch{
					coin:       f.Coin,
					lastTimeMs: f.FillTimeMs,
					pnl:        f.ClosedPnL,
				})
			}
			equity += f.ClosedPnL
			if equity > peakEquity {
				peakEquity = equity
			}
			if dd := peakEquity - equity; dd > maxDrawdownAbs {
				maxDrawdownAbs = dd
			}
		} else if isPositionIncreasing(f) {
			pureOpenCount++
		}
	}

	fundingNet := 0.0
	for _, fp := range fundings {
		fundingNet += fp.USDCAmount
	}

	var (
		avgLeverage        float64
		maxSpotPerpHedge   float64
		minAbsNetDelta     = 1.0
		hasNetDelta        bool
		minUnrealizedRatio float64
		lastAccountValue   float64
		levSamples         int
	)
	for _, snap := range snapshots {
		if snap.EffectiveAccountValue > 0 {
			lastAccountValue = snap.EffectiveAccountValue
		} else if snap.AccountValue > 0 {
			lastAccountValue = snap.AccountValue
		}
		if snap.MaxPositionLeverage > 0 {
			avgLeverage += float64(snap.MaxPositionLeverage)
			levSamples++
		} else if lastAccountValue > 0 && snap.TotalNtlPos > 0 {
			avgLeverage += snap.TotalNtlPos / lastAccountValue
			levSamples++
		}
		if snap.SpotPerpHedgeRatio != nil && *snap.SpotPerpHedgeRatio > maxSpotPerpHedge {
			maxSpotPerpHedge = *snap.SpotPerpHedgeRatio
		}
		if snap.PerpNetDeltaRatio != nil {
			hasNetDelta = true
			if abs := math.Abs(*snap.PerpNetDeltaRatio); abs < minAbsNetDelta {
				minAbsNetDelta = abs
			}
		}
		if snap.UnrealizedPnLRatio < minUnrealizedRatio {
			minUnrealizedRatio = snap.UnrealizedPnLRatio
		}
	}
	if levSamples > 0 {
		avgLeverage /= float64(levSamples)
	}
	avgLeverage = finiteClamp(avgLeverage, 0, 100)

	totalFills := len(sortedFills)
	takerRatio := 0.0
	if totalFills > 0 {
		takerRatio = float64(takerCount) / float64(totalFills)
	}
	makerRatio := 1.0 - takerRatio
	if totalFills == 0 {
		makerRatio = 0
	}

	washFlipRatio := 0.0
	if totalFills > 1 {
		washFlipRatio = finiteClamp(float64(washFlipCount)/float64(totalFills-1), 0, 1)
	}
	martingaleAddRatio := 0.0
	if addCount > 0 {
		martingaleAddRatio = finiteClamp(float64(martingaleAdds)/float64(addCount), 0, 1)
	}

	// 计算资金费主导套利比例
	fundingDominance := 0.0
	if denom := math.Abs(realizedPnL) + math.Abs(fundingNet); denom > 0 {
		fundingDominance = finiteClamp(math.Abs(fundingNet)/denom, 0, 1)
	}

	// 计算真实胜率与有限盈亏比（严格杜绝 Inf / NaN）
	winRate := 0.0
	if closedTrades > 0 {
		winRate = finiteClamp(float64(winCount)/float64(closedTrades), 0, 1)
	}
	smoothedWinRate := finiteClamp((float64(winCount)+2.0)/(float64(closedTrades)+4.0), 0, 1)

	profitFactor, pfSmoothed, zeroLoss := ComputeFiniteProfitFactor(
		grossProfit,
		grossLossAbs,
		winCount,
		rs.AntiCheatThresholds.PriorLossTradesSmoothing,
		rs.AntiCheatThresholds.MaxProfitFactorCap,
	)

	avgWinLossRatio := 0.0
	if winCount > 0 {
		avgWin := grossProfit / float64(winCount)
		if lossCount > 0 && grossLossAbs > 0 {
			avgLoss := grossLossAbs / float64(lossCount)
			avgWinLossRatio = finiteClamp(avgWin/avgLoss, 0, rs.AntiCheatThresholds.MaxProfitFactorCap)
		} else {
			avgWinLossRatio = profitFactor
		}
	}

	ddBase := max(lastAccountValue, peakEquity, 1.0)
	maxDrawdown := finiteClamp(maxDrawdownAbs/ddBase, 0, 1)
	netPnL := finiteSanitize(realizedPnL + fundingNet - totalFees)
	retentionRate := finiteClamp(1.0-washFlipRatio*0.8, 0, 1)

	expectancy15sBps := 0.0
	if totalNotional > 0 {
		expectancy15sBps = finiteClamp((netPnL/totalNotional)*10000.0-4.0, -5000, 5000)
	}
	expectancy30sBps := finiteClamp(expectancy15sBps-1.5, -5000, 5000)

	// 按成交额取 Top 5 活跃币种
	activeCoins := topCoinsByNotional(coinNotional, 5)

	// 第一关：结构性不可跟单 & 僵尸空壳过滤（命中任意一条直接淘汰）
	antiCheatStatus := AntiCheatPassed
	reasons := make([]string, 0, 6)

	if trades7d < rs.PreFilterConfig.MinTrades7d {
		antiCheatStatus = AntiCheatRejectedInactive
		reasons = append(reasons, "inactive_below_20_trades_7d")
	}
	if rs.PreFilterConfig.MinClosedTrades > 0 && closedTrades < rs.PreFilterConfig.MinClosedTrades {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedLuckySparse
		}
		reasons = append(reasons, "closed_trades_below_min")
	}
	if rs.PreFilterConfig.MinAccountValueUSDC > 0 && lastAccountValue < rs.PreFilterConfig.MinAccountValueUSDC {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedInactive
		}
		reasons = append(reasons, "account_value_below_min")
	}
	if rs.PreFilterConfig.MinNotionalUSD90d > 0 && totalNotional < rs.PreFilterConfig.MinNotionalUSD90d {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedInactive
		}
		reasons = append(reasons, "notional_90d_below_min")
	}
	if maxSpotPerpHedge >= rs.AntiCheatThresholds.MaxSpotPerpHedgeRatio ||
		(hasNetDelta && minAbsNetDelta <= rs.AntiCheatThresholds.MinAbsNetDeltaForHedge && len(snapshots) > 0) {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedArbHedge
		}
		reasons = append(reasons, "spot_perp_or_delta_neutral_hedge")
	}
	if washFlipRatio >= rs.AntiCheatThresholds.MaxWashFlipRatio && totalFills >= 10 {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedArbHedge
		}
		reasons = append(reasons, "wash_trading_rapid_flip")
	}
	if fundingNet > 0 && fundingDominance >= rs.AntiCheatThresholds.MaxFundingDominance {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedArbHedge
		}
		reasons = append(reasons, "funding_fee_dominated_arbitrage")
	}
	if makerRatio >= rs.AntiCheatThresholds.MaxMakerRatioForMM && totalFees < 0 {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedMM
		}
		reasons = append(reasons, "market_maker_rebate_fingerprint")
	}

	// 计算双向扣除普通跟单摩擦（单边 6.5 bps = 4.5 taker + 2.0 滑点）后的边际期望与抗误杀风险统计
	forwardEdgeBps := 0.0
	reverseEdgeBps := 0.0
	if totalNotional > 0 {
		forwardEdgeBps = finiteClamp((realizedPnL/totalNotional)*10000.0-6.5, -5000, 5000)
		reverseEdgeBps = finiteClamp((-realizedPnL/totalNotional)*10000.0-6.5, -5000, 5000)
	}
	takerFeeAdjustedEdgeBps := forwardEdgeBps
	openToCloseRatio := 0.0
	if closedTrades > 0 {
		openToCloseRatio = finiteSanitize(float64(pureOpenCount) / float64(closedTrades))
	}
	lossAsymmetryRatio := computeBatchLossAsymmetry(closedBatches)
	p90LossAsymmetry, maxLossShare := computeLossDistributionStats(closedBatches)

	// 计算综合参考分与风格标签（评分不再用于拦人入榜，仅作内部字段兼容与研究参考）
	pfNorm := finiteClamp(profitFactor/rs.AntiCheatThresholds.MaxProfitFactorCap, 0, 1)
	ddNorm := finiteClamp(1.0-maxDrawdown, 0, 1)
	expNorm := finiteClamp((expectancy15sBps+20.0)/60.0, 0, 1)
	w := rs.CopyabilityWeights
	weightSum := w.WinRate + w.ProfitFactor + w.Drawdown + w.Retention + w.Expectancy
	copyabilityScore := finiteClamp(
		((smoothedWinRate*w.WinRate)+(pfNorm*w.ProfitFactor)+(ddNorm*w.Drawdown)+(retentionRate*w.Retention)+(expNorm*w.Expectancy))/weightSum*100.0,
		0,
		100,
	)
	score := finiteClamp((winRate*40.0)+(pfNorm*35.0)+(ddNorm*25.0), 0, 100)
	styleTag := ClassifyTradingStyle(avgLeverage, maxDrawdown, takerRatio, rs.StyleClassifierConfig)
	candStyleTag := classifyCandidateStyle(len(distinctCoins), styleTag, washFlipRatio)

	// 第二关（L4）：1h 初筛 -> 15m+资金费精验 + 路线 2 双模式 + 跨期去极值 + 双阈值迟滞保级
	status := WhaleStatusEliminated
	tier := WhaleTierEliminated
	followDirection := FollowDirectionNone
	demotionReason := ""
	fillsTruncated := cand.FillsTruncated || totalFills >= 2000
	blindTested := false
	hysteresisRetained := false
	precision15mChecked := false
	var blindSummary BlindSimSummary
	verifiedModes := []string{}

	if antiCheatStatus != AntiCheatPassed {
		if existingDir != "" {
			status = WhaleStatusDemoted
		}
		demotionReason = strings.Join(reasons, ",")
	} else {
		isMartingale := martingaleAddRatio >= rs.AntiCheatThresholds.MaxMartingaleAddRatio && addCount >= 3
		isDeepFloatLoss := minUnrealizedRatio <= rs.AntiCheatThresholds.MaxUnrealizedLossRatio
		if isMartingale || isDeepFloatLoss {
			tier = WhaleTierEliminated
			followDirection = FollowDirectionNone
			antiCheatStatus = AntiCheatRejectedFloatingLoss
			if existingDir != "" {
				status = WhaleStatusDemoted
			} else {
				status = WhaleStatusEliminated
			}
			if isMartingale {
				reasons = append(reasons, "high_martingale_add_ratio")
			}
			if isDeepFloatLoss {
				reasons = append(reasons, "deep_floating_loss")
			}
			demotionReason = strings.Join(reasons, ",")
		} else {
			blindTested = true
			blindSummary = RunBlindCopyMatrix(sortedFills, fundings, lastAccountValue, candles1h, asOfMs, "1h")

			// 若 1h 初筛存在任意方向可能入榜或同向保级，则按币种加载 15m K 线精验（缺 15m 的单个币回退 1h）。
			if blindSummary.AnyCandidatePass(existingDir) && fetch15m != nil {
				coins30d := recentFilteredCoins(sortedFills, asOfMs-thirtyDaysMs, asOfMs)
				if len(coins30d) > 0 {
					if c15m, err15 := fetch15m(coins30d); err15 == nil && len(c15m) > 0 {
						merged := make(map[string][]CandleBar, len(coins30d))
						for _, c := range coins30d {
							if bars := c15m[c]; len(bars) > 0 {
								merged[c] = bars
							} else if bars1h := candles1h[c]; len(bars1h) > 0 {
								merged[c] = bars1h
							}
						}
						blindSummary = RunBlindCopyMatrix(sortedFills, fundings, lastAccountValue, merged, asOfMs, "15m")
						precision15mChecked = true
					}
				}
			}

			switch {
			case existingDir == FollowDirectionForward && blindSummary.ForwardRetainPass:
				status = WhaleStatusWhitelisted
				tier = WhaleTierA
				followDirection = FollowDirectionForward
				antiCheatStatus = AntiCheatPassed
				hysteresisRetained = !blindSummary.ForwardPass
				verifiedModes = blindSummary.FwdVerifiedModes
			case existingDir == FollowDirectionReverse && blindSummary.ReverseRetainPass:
				status = WhaleStatusWhitelisted
				tier = WhaleTierB
				followDirection = FollowDirectionReverse
				antiCheatStatus = AntiCheatPassed
				hysteresisRetained = !blindSummary.ReversePass
				verifiedModes = blindSummary.RevVerifiedModes
			case blindSummary.ForwardPass && (!blindSummary.ReversePass || blindSummary.FwdMinRet > blindSummary.RevMinRet):
				status = WhaleStatusWhitelisted
				tier = WhaleTierA
				followDirection = FollowDirectionForward
				antiCheatStatus = AntiCheatPassed
				verifiedModes = blindSummary.FwdVerifiedModes
			case blindSummary.ReversePass:
				status = WhaleStatusWhitelisted
				tier = WhaleTierB
				followDirection = FollowDirectionReverse
				antiCheatStatus = AntiCheatPassed
				verifiedModes = blindSummary.RevVerifiedModes
			default:
				tier = WhaleTierEliminated
				followDirection = FollowDirectionNone
				antiCheatStatus = AntiCheatRejectedMediocre
				if existingDir != "" {
					status = WhaleStatusDemoted
					reasons = append(reasons, "demoted_blind_sim_degraded")
				} else {
					status = WhaleStatusEliminated
					reasons = append(reasons, "blind_sim_not_consistently_profitable")
				}
				demotionReason = strings.Join(reasons, ",")
			}
		}
	}
	if verifiedModes == nil {
		verifiedModes = []string{}
	}

	primaryReason := ""
	if len(reasons) > 0 {
		primaryReason = reasons[0]
	}
	// 修复 ROI 分母：严禁除以低残值 lastAccountValue 放大成几十万%/负亿%！
	var roiPct *float64
	roiReliable := false
	capitalBase := max(peakEquity, lastAccountValue)
	if capitalBase >= max(rs.PreFilterConfig.MinAccountValueUSDC, 100.0) && lastAccountValue >= max(rs.PreFilterConfig.MinAccountValueUSDC, 100.0) {
		rawROI := finiteSanitize(netPnL / capitalBase * 100.0)
		// 对异常出金导致的极端 ROI（绝对值 > 5000%）标不可靠避免前端失真
		if math.Abs(rawROI) <= 5000 {
			roiPct = &rawROI
			roiReliable = true
		}
	}

	metricsSnapshot := map[string]any{
		"trades_7d":                   trades7d,
		"trades_90d":                  totalFills,
		"fills_truncated":             fillsTruncated,
		"roi_reliable":                roiReliable,
		"closed_trades":               closedTrades,
		"win_count":                   winCount,
		"loss_count":                  lossCount,
		"realized_pnl_usdc":           finiteSanitize(realizedPnL),
		"funding_net_usdc":            finiteSanitize(fundingNet),
		"net_pnl_usdc":                netPnL,
		"total_fees_usdc":             finiteSanitize(totalFees),
		"account_value_usdc":          finiteSanitize(lastAccountValue),
		"roi_pct":                     roiPct,
		"win_rate":                    winRate,
		"smoothed_win_rate":           smoothedWinRate,
		"profit_factor":               profitFactor,
		"profit_factor_smoothed":      pfSmoothed,
		"has_zero_loss_samples":       zeroLoss,
		"avg_win_loss_ratio":          avgWinLossRatio,
		"max_drawdown":                maxDrawdown,
		"avg_leverage":                avgLeverage,
		"taker_ratio":                 takerRatio,
		"retention_rate_60s":          retentionRate,
		"wash_flip_ratio":             washFlipRatio,
		"funding_dominance":           fundingDominance,
		"martingale_add_ratio":        martingaleAddRatio,
		"open_to_close_ratio":         openToCloseRatio,
		"loss_asymmetry_ratio":        lossAsymmetryRatio,
		"p90_loss_asymmetry":          p90LossAsymmetry,
		"max_loss_share":              maxLossShare,
		"forward_edge_bps":            forwardEdgeBps,
		"reverse_edge_bps":            reverseEdgeBps,
		"follow_direction":            followDirection,
		"previous_direction":          existingDir,
		"hysteresis_retained":         hysteresisRetained,
		"blind_tested":                blindTested,
		"blind_precision":             blindSummary.Precision,
		"blind_verified_modes":        verifiedModes,
		"blind_fwd_pass":              blindSummary.ForwardPass,
		"blind_fwd_retain_pass":       blindSummary.ForwardRetainPass,
		"blind_fwd_verified_modes":    nonNilStrings(blindSummary.FwdVerifiedModes),
		"blind_fwd_5x_ret_pct":        finiteSanitize(blindSummary.Fwd5xRet * 100),
		"blind_fwd_min_ret_pct":       finiteSanitize(blindSummary.FwdMinRet * 100),
		"blind_fwd_7d_ret_pct":        finiteSanitize(blindSummary.Fwd7dRet * 100),
		"blind_fwd_h1_ret_pct":        finiteSanitize(blindSummary.FwdH1Ret * 100),
		"blind_fwd_h2_ret_pct":        finiteSanitize(blindSummary.FwdH2Ret * 100),
		"blind_fwd_ex_max_ret_pct":    finiteSanitize(blindSummary.FwdExMaxRet * 100),
		"blind_fwd_max_dd_pct":        finiteSanitize(blindSummary.FwdMaxDD * 100),
		"blind_fwd_liqs":              blindSummary.FwdLiqs,
		"blind_fwd_trades":            blindSummary.FwdTrades,
		"blind_fwd_fund_net_usdc":     finiteSanitize(blindSummary.FwdFundNet),
		"blind_rev_pass":              blindSummary.ReversePass,
		"blind_rev_retain_pass":       blindSummary.ReverseRetainPass,
		"blind_rev_verified_modes":    nonNilStrings(blindSummary.RevVerifiedModes),
		"blind_rev_5x_ret_pct":        finiteSanitize(blindSummary.Rev5xRet * 100),
		"blind_rev_min_ret_pct":       finiteSanitize(blindSummary.RevMinRet * 100),
		"blind_rev_7d_ret_pct":        finiteSanitize(blindSummary.Rev7dRet * 100),
		"blind_rev_h1_ret_pct":        finiteSanitize(blindSummary.RevH1Ret * 100),
		"blind_rev_h2_ret_pct":        finiteSanitize(blindSummary.RevH2Ret * 100),
		"blind_rev_ex_max_ret_pct":    finiteSanitize(blindSummary.RevExMaxRet * 100),
		"blind_rev_max_dd_pct":        finiteSanitize(blindSummary.RevMaxDD * 100),
		"blind_rev_liqs":              blindSummary.RevLiqs,
		"blind_rev_trades":            blindSummary.RevTrades,
		"blind_rev_fund_net_usdc":     finiteSanitize(blindSummary.RevFundNet),
		"taker_fee_adjusted_edge_bps": takerFeeAdjustedEdgeBps,
		"min_unrealized_ratio":        finiteSanitize(minUnrealizedRatio),
		"distinct_coins":              len(distinctCoins),
		"active_coins":                activeCoins,
		"style_tag":                   styleTag,
		"primary_anti_cheat_reason":   primaryReason,
		"anti_cheat_reasons":          reasons,
	}
	metricsJSON := MarshalRawJSON(metricsSnapshot)

	source := cand.DiscoverySource
	if source == "" {
		source = "trades_slice_funnel"
	}
	whale := WhaleRecord{
		Network:          network,
		Address:          addr,
		Source:           source,
		Status:           status,
		Tier:             tier,
		FollowDirection:  followDirection,
		StyleTag:         styleTag,
		Score:            score,
		CopyabilityScore: copyabilityScore,
		AntiCheatStatus:  antiCheatStatus,
		PnL90dUSDC:       decimal.NewFromFloat(netPnL),
		WinRate:          winRate,
		RetentionRate60s: retentionRate,
		MaxDrawdown:      maxDrawdown,
		AvgLeverage:      avgLeverage,
		RulesetHash:      rs.RulesetHash,
		DemotionReason:   demotionReason,
		MetricsSnapshot:  metricsJSON,
	}

	var earliestPtr, latestPtr *int64
	if earliestMs > 0 {
		v := earliestMs
		earliestPtr = &v
	}
	if latestMs > 0 {
		v := latestMs
		latestPtr = &v
	}
	firstSeen := cand.FirstSeenMs
	if firstSeen <= 0 {
		firstSeen = asOfMs
	}
	lastSeen := max(cand.LastSeenMs, latestMs, firstSeen)
	backfillStatus := cand.BackfillStatus
	if backfillStatus == "" {
		backfillStatus = "backfilled"
	}

	updatedCand := TraderCandidate{
		Network:                    network,
		Address:                    addr,
		DiscoverySource:            source,
		FirstSeenMs:                firstSeen,
		LastSeenMs:                 lastSeen,
		StreamFillCount24h:         cand.StreamFillCount24h,
		StreamActiveMinutes24h:     cand.StreamActiveMinutes24h,
		StreamDistinctCoins24h:     cand.StreamDistinctCoins24h,
		StreamNotionalUSD24h:       cand.StreamNotionalUSD24h,
		StreamMaxSingleNtlUSD:      cand.StreamMaxSingleNtlUSD,
		StreamTakerRatio:           cand.StreamTakerRatio,
		PriorityScore:              copyabilityScore,
		BackfillStatus:             backfillStatus,
		FillsEarliestMs:            earliestPtr,
		FillsLatestMs:              latestPtr,
		FillsCount90d:              totalFills,
		FillsTruncated:             fillsTruncated,
		AntiCheatStatus:            antiCheatStatus,
		AntiCheatReasons:           reasons,
		CopyabilityScore:           copyabilityScore,
		NetCopyExpectancy15sRawBps: expectancy15sBps,
		NetCopyExpectancy15sAllBps: expectancy15sBps,
		NetCopyExpectancy30sRawBps: expectancy30sBps,
		NetCopyExpectancy30sAllBps: expectancy30sBps,
		StyleTag:                   candStyleTag,
		RulesetHash:                rs.RulesetHash,
		MetricsSnapshot:            metricsJSON,
	}

	snapDate := time.UnixMilli(asOfMs).UTC().Truncate(24 * time.Hour)
	dailySnap := DailySnapshotRecord{
		SnapshotDate:   snapDate,
		Network:        network,
		Address:        addr,
		FirstSeenMs:    firstSeen,
		BackfillStatus: backfillStatus,
		RulesetHash:    rs.RulesetHash,
	}

	return EvaluationResult{
		Address:               addr,
		Status:                status,
		Tier:                  tier,
		FollowDirection:       followDirection,
		StyleTag:              styleTag,
		CandidateStyleTag:     candStyleTag,
		AntiCheatStatus:        antiCheatStatus,
		AntiCheatReasons:       reasons,
		PrimaryAntiCheatReason: primaryReason,
		DemotionReason:         demotionReason,
		AccountValueUSDC:       finiteSanitize(lastAccountValue),
		ROIPct:                 roiPct,
		FillsTruncated:         fillsTruncated,
		Trades7d:               trades7d,
		Trades90d:             totalFills,
		ClosedTrades:          closedTrades,
		WinCount:              winCount,
		LossCount:             lossCount,
		RealizedPnL:           finiteSanitize(realizedPnL),
		FundingNetUSDC:        finiteSanitize(fundingNet),
		NetPnL:                netPnL,
		TotalFees:             finiteSanitize(totalFees),
		WinRate:               winRate,
		SmoothedWinRate:       smoothedWinRate,
		ProfitFactor:          profitFactor,
		ProfitFactorSmoothed:  pfSmoothed,
		HasZeroLossSamples:    zeroLoss,
		AvgWinLossRatio:       avgWinLossRatio,
		MaxDrawdown:           maxDrawdown,
		AvgLeverage:           avgLeverage,
		TakerRatio:            takerRatio,
		RetentionRate60s:      retentionRate,
		WashFlipRatio:         washFlipRatio,
		FundingDominanceRatio: fundingDominance,
		MartingaleAddRatio:    martingaleAddRatio,
		Score:                 score,
		CopyabilityScore:      copyabilityScore,
		NetExpectancy15sBps:   expectancy15sBps,
		NetExpectancy30sBps:   expectancy30sBps,
		BlindTested:           blindTested,
		HysteresisRetained:    hysteresisRetained,
		Precision15mChecked:   precision15mChecked,
		BlindSummary:          blindSummary,
		MetricsJSON:           metricsJSON,
		Whale:                 whale,
		Candidate:             updatedCand,
		Snapshot:              dailySnap,
	}
}

type closedBatch struct {
	coin       string
	lastTimeMs int64
	pnl        float64
}

func computeBatchLossAsymmetry(batches []closedBatch) float64 {
	var (
		winBatches  int
		winSum      float64
		maxLossAbs  float64
	)
	for _, b := range batches {
		if b.pnl > 0 {
			winBatches++
			winSum += b.pnl
		} else if b.pnl < 0 {
			if abs := math.Abs(b.pnl); abs > maxLossAbs {
				maxLossAbs = abs
			}
		}
	}
	if winBatches == 0 || winSum <= 0 {
		return 0
	}
	avgWin := winSum / float64(winBatches)
	if avgWin <= 0 {
		return 0
	}
	return finiteSanitize(maxLossAbs / avgWin)
}

func computeLossDistributionStats(batches []closedBatch) (p90Asym float64, maxLossShare float64) {
	var (
		winBatches int
		winSum     float64
		losses     []float64
		lossSum    float64
		maxLoss    float64
	)
	for _, b := range batches {
		if b.pnl > 0 {
			winBatches++
			winSum += b.pnl
		} else if b.pnl < 0 {
			abs := math.Abs(b.pnl)
			losses = append(losses, abs)
			lossSum += abs
			if abs > maxLoss {
				maxLoss = abs
			}
		}
	}
	if lossSum > 0 {
		maxLossShare = finiteClamp(maxLoss/lossSum, 0, 1)
	}
	if len(losses) == 0 || winBatches == 0 || winSum <= 0 {
		return 0, maxLossShare
	}
	slices.Sort(losses)
	idx := int(math.Ceil(float64(len(losses))*0.90)) - 1
	idx = max(0, min(idx, len(losses)-1))
	avgWin := winSum / float64(winBatches)
	if avgWin > 0 {
		p90Asym = finiteSanitize(losses[idx] / avgWin)
	}
	return p90Asym, maxLossShare
}

func topCoinsByNotional(coinNotional map[string]float64, limit int) []string {
	if len(coinNotional) == 0 || limit <= 0 {
		return []string{}
	}
	type pair struct {
		coin string
		ntl  float64
	}
	items := make([]pair, 0, len(coinNotional))
	for c, n := range coinNotional {
		items = append(items, pair{coin: c, ntl: n})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].ntl != items[j].ntl {
			return items[i].ntl > items[j].ntl
		}
		return items[i].coin < items[j].coin
	})
	if len(items) > limit {
		items = items[:limit]
	}
	out := make([]string, len(items))
	for i := range items {
		out[i] = items[i].coin
	}
	return out
}

func isPositionIncreasing(f TraderFill) bool {
	if strings.Contains(strings.ToLower(f.Dir), "open") {
		return true
	}
	if f.Side == "B" && f.StartPosition > 0 {
		return true
	}
	if f.Side == "A" && f.StartPosition < 0 {
		return true
	}
	return false
}

func finiteSanitize(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

func recentFilteredCoins(fills []TraderFill, fromMs, toMs int64) []string {
	seen := make(map[string]struct{}, 8)
	out := make([]string, 0, 8)
	for _, f := range fills {
		if f.FillTimeMs < fromMs || f.FillTimeMs > toMs || isFilteredCoin(f.Coin) {
			continue
		}
		if _, dup := seen[f.Coin]; dup {
			continue
		}
		seen[f.Coin] = struct{}{}
		out = append(out, f.Coin)
	}
	slices.Sort(out)
	return out
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func finiteClamp(v, minV, maxV float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return minV
	}
	if v < minV {
		return minV
	}
	if v > maxV {
		return maxV
	}
	return v
}
