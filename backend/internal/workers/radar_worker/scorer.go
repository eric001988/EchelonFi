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
			MaxFundingDominance:      0.50,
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

// EvaluateTrader 对单个候选交易者执行活跃度硬过滤、反作弊检测、有限指标计算与风格打标。
func EvaluateTrader(
	cand TraderCandidate,
	fills []TraderFill,
	fundings []FundingPayment,
	snapshots []PositionSnapshot,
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

	// 反作弊与硬性活跃度门禁判定
	antiCheatStatus := AntiCheatPassed
	reasons := make([]string, 0, 4)

	if trades7d < rs.PreFilterConfig.MinTrades7d {
		antiCheatStatus = AntiCheatRejectedInactive
		reasons = append(reasons, "inactive_below_20_trades_7d")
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
	if martingaleAddRatio >= rs.AntiCheatThresholds.MaxMartingaleAddRatio && addCount >= 3 {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedFloatingLoss
		}
		reasons = append(reasons, "high_martingale_add_ratio")
	}
	if minUnrealizedRatio <= rs.AntiCheatThresholds.MaxUnrealizedLossRatio {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedFloatingLoss
		}
		reasons = append(reasons, "deep_floating_loss")
	}

	// 反扛单强化门禁（消除“S 级高胜率扛单幻觉”与 VIP 费率假盈利）：
	openToCloseRatio := 0.0
	if closedTrades > 0 {
		openToCloseRatio = finiteSanitize(float64(pureOpenCount) / float64(closedTrades))
	}
	lossAsymmetryRatio := computeBatchLossAsymmetry(closedBatches)
	// 普通跟单者承受双边 13 bps（4.5 taker + 2.0 slip 每边）真实摩擦
	takerFeeAdjustedEdgeBps := 0.0
	if totalNotional > 0 {
		takerFeeAdjustedEdgeBps = finiteClamp((realizedPnL/totalNotional)*10000.0-6.5, -5000, 5000)
	}
	if rs.AntiCheatThresholds.MaxOpenToCloseRatio > 0 && closedTrades >= 10 && openToCloseRatio > rs.AntiCheatThresholds.MaxOpenToCloseRatio {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedFloatingLoss
		}
		reasons = append(reasons, "high_open_to_close_bagholder")
	}
	if rs.AntiCheatThresholds.MaxLossAsymmetryRatio > 0 && lossCount > 0 && winCount >= 5 && lossAsymmetryRatio > rs.AntiCheatThresholds.MaxLossAsymmetryRatio {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedFloatingLoss
		}
		reasons = append(reasons, "severe_loss_asymmetry_bagholder")
	}
	if rs.AntiCheatThresholds.MinLossesForReliableEdge > 0 && closedTrades >= 20 && lossCount < rs.AntiCheatThresholds.MinLossesForReliableEdge {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedLuckySparse
		}
		reasons = append(reasons, "insufficient_loss_samples_unverified")
	}
	if rs.AntiCheatThresholds.RequirePositiveTakerEdge && totalNotional > 0 && closedTrades >= 10 && takerFeeAdjustedEdgeBps <= 0 {
		if antiCheatStatus == AntiCheatPassed {
			antiCheatStatus = AntiCheatRejectedMM
		}
		reasons = append(reasons, "non_positive_taker_adjusted_edge")
	}

	// 计算综合评分与可跟单评分（均严格归一化到 [0, 100]）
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

	// 交易风格标签（aggressive / balanced / conservative）
	styleTag := ClassifyTradingStyle(avgLeverage, maxDrawdown, takerRatio, rs.StyleClassifierConfig)
	candStyleTag := classifyCandidateStyle(len(distinctCoins), styleTag, washFlipRatio)

	// 状态与分层判定：任一反作弊或 <20 笔命中直接淘汰，严禁进入活跃锦鲤池
	status := WhaleStatusEliminated
	tier := WhaleTierEliminated
	demotionReason := ""
	if antiCheatStatus != AntiCheatPassed {
		demotionReason = strings.Join(reasons, ",")
	} else {
		switch {
		case copyabilityScore >= 75 && closedTrades >= rs.PreFilterConfig.MinClosedTrades && netPnL > 0:
			status = WhaleStatusWhitelisted
			tier = WhaleTierS
		case copyabilityScore >= 60 && closedTrades >= rs.PreFilterConfig.MinClosedTrades && netPnL >= 0:
			status = WhaleStatusWhitelisted
			tier = WhaleTierA
		default:
			status = WhaleStatusCandidate
			tier = WhaleTierB
		}
	}

	fillsTruncated := cand.FillsTruncated || totalFills >= 2000
	primaryReason := ""
	if len(reasons) > 0 {
		primaryReason = reasons[0]
	}
	var roiPct *float64
	if lastAccountValue > 0 {
		v := finiteSanitize(netPnL / lastAccountValue * 100.0)
		roiPct = &v
	}

	metricsSnapshot := map[string]any{
		"trades_7d":                   trades7d,
		"trades_90d":                  totalFills,
		"fills_truncated":             fillsTruncated,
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
		"taker_fee_adjusted_edge_bps": takerFeeAdjustedEdgeBps,
		"min_unrealized_ratio":        finiteSanitize(minUnrealizedRatio),
		"distinct_coins":              len(distinctCoins),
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
		Address:          addr,
		Source:           source,
		Status:           status,
		Tier:             tier,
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
	if antiCheatStatus == AntiCheatRejectedInactive {
		backfillStatus = "excluded_pre_filter"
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
