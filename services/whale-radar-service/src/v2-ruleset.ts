import type {
  KoiRulesetStatus,
  PromotionGateCheck,
  RulesetPromotionDecision,
  RulesetPromotionGateResult,
} from '@echelonfi/contracts';

export const BASELINE_V2_RULESET_VERSION = 'v2.0.0-baseline';

/** L1 公开成交流预滤配置 */
export interface KoiPreFilterConfig {
  dustMaxSingleNotionalUsd: number;
  dustTotalNotional24hUsd: number;
  alwaysOnActiveMinutes24h: number;
  hftActiveMinutes24h: number;
  hftFillCount24h: number;
  matrixActiveMinutes24h: number;
  matrixDistinctCoins24h: number;
  matrixMakerRatio: number;
}

/** 四大反作弊检测器阈值配置（全部可参数化版本管理） */
export interface KoiAntiCheatThresholds {
  // A. 对冲/期现/资金费套利
  spotPerpHedgeRatioMin: number;
  spotPerpShortNotionalMinUsd: number;
  perpNetDeltaMax: number;
  perpDeltaMinPositionsMultiSnap: number;
  perpDeltaMinPositionsSingleSnap: number;
  perpDeltaMinNotionalUsd: number;
  perpDeltaBreachShareMin: number;
  fundingDominanceMinNetUsd: number;
  fundingDominanceShareMin: number;
  lowTurnoverFundingMinNetUsd: number;
  lowTurnoverMaxCompleteRts: number;
  lowTurnover30dMax: number;
  crossVenueSoftMinSignals: number;
  crossVenueSoftPenalty: number;
  crossVenueHardMinSignals: number;
  crossVenueUniDirShareMin: number;
  crossVenueMedHoldDaysMin: number;
  crossVenueMakerRatioMin: number;
  crossVenueTwapRatioMin: number;

  // B. 做市/高频/微利机器人
  rebateRatioMin: number;
  makerHftRatioMin: number;
  makerHftOpsPerDayMin: number;
  maxOpsPerDay: number;
  fills30dTruncatedCap: number;
  minMedianHoldMinutes: number;
  minRtsForHoldCheck: number;
  b5BaseFrictionMultiplier: number;
  /** B5 硬淘汰底线是否包含平台 Builder Fee（默认 false 以保留可覆盖交易所摩擦的 B 级观察池；A/S 级另强制校验含 Builder 净期望 > 0） */
  b5IncludeBuilderFeeInHardReject: boolean;
  b5MinCompleteRts: number;
  quoteMatrixOpenPositionsMin: number;
  quoteMatrixMakerRatioMin: number;

  // C. 扛单浮亏/爆仓/马丁炸弹
  maxAccountUnrealizedLossRatio: number;
  maxPerpUnrealizedLossRatio: number;
  perpUnrealizedLossMinUsd: number;
  maxSinglePositionPriceLossRatio: number;
  fakeWinRateThreshold: number;
  fakeWinRateUnrealizedToGrossWinRatio: number;
  maxMtmDrawdown: number;
  maxMedianRtMaePct: number;
  martingaleAddRatioHardReject: number;
  martingaleMinTotalAdds: number;
  deepEscalationRtRatioHardReject: number;
  martingaleSoftRatioStart: number;
  martingaleSoftMaxPenalty: number;
  maxSelfLiquidationCount: number;

  // D. 运气暴击 / 样本不足 / 覆盖率 / 活跃度
  minCompleteRtsLongWindow: number;
  minCompleteRtsShortWindow: number;
  shortWindowMaxDays: number;
  minActiveDays: number;
  top1ProfitShareMaxSmallSample: number;
  top1ProfitShareMaxLargeSample: number;
  largeSampleCompleteRtMin: number;
  requireExTop1PositiveLargeSample: boolean;
  maxIdleDays: number;
  minRecentOps7d: number;
  minEffectiveAccountValueUsd: number;
  fallbackMedianEntryNotionalDivisor: number;
  fallbackMinProxyCapitalUsd: number;
  /** A/S 级硬门槛要求本地 K 线覆盖率 >= 85% */
  minCandleCoverageForAS: number;
  /** 低于该覆盖率时直接反作弊拦截为 rejected_price_coverage */
  minCandleCoverageHardReject: number;

  // Phase 4 Walk-Forward 推敲新增可配置防漏杀/防误杀护栏（基线默认值 100% 向后兼容 v2.0.0-baseline）
  /** 窗口内首末成交最小历史跨度天数（短窗 <= shortWindowMaxDays），0 表示不启用 */
  minHistorySpanDaysShort: number;
  /** 窗口内首末成交最小历史跨度天数（长窗 > shortWindowMaxDays），0 表示不启用 */
  minHistorySpanDaysLong: number;
  /** 低频长波段判定阈值（中位持仓分钟数，默认 1440 = 24h） */
  lowFreqHoldMinutesThreshold: number;
  /** 低频长波段在短窗（<= shortWindowMaxDays）下的最低完整轮次数 */
  lowFreqShortWindowMinRts: number;
  /** 低频长波段在短窗下的最低活跃天数 */
  lowFreqShortWindowMinActiveDays: number;
  /** 低频长波段短窗自适应要求的最低 15s all-in 净期望（bps） */
  lowFreqShortWindowMinAllIn15sBps: number;
  /** 低频长波段最大允许空闲天数（防止持仓/空仓耐心期被误判为休眠） */
  lowFreqMaxIdleDays: number;
  /** 低频长波段近 7 天最低操作次数 */
  lowFreqMinRecentOps7d: number;
  /** 是否开启 D2 趋势肥尾保护轨道（防低胜率高盈亏比趋势大师被小样本 Top1 一刀切误杀） */
  enableFatTailTrendD2Guard: boolean;
  /** 趋势肥尾保护轨道允许的 Top1 盈利占比上限（常规窗口） */
  fatTailMaxTop1Share: number;
  /** 长周期验证（跨度 >= 30d、PF >= 3、盈利轮次 >= 4、Ex-Top1 含费净赚）允许的 Top1 占比上限 */
  fatTailLongSpanMaxTop1Share: number;
  /** 趋势肥尾保护轨道要求的最低已实现 Profit Factor */
  fatTailMinPf: number;
  /** 趋势肥尾保护轨道要求的最低含费净盈利轮次数 */
  fatTailMinWinRts: number;
  /** 趋势肥尾保护轨道要求的最低中位持仓时长（分钟） */
  fatTailMinHoldMinutes: number;
  /** 趋势肥尾保护轨道允许的最大马丁加仓率 */
  fatTailMaxMartingaleRatio: number;
  /** 大样本（>= largeSampleCompleteRtMin）Ex-Top1 校验是否允许固定保证金等权正期望兜底（仅 Top1 <= exTop1EqFallbackMaxTop1Share） */
  enableExTop1EqFallbackLargeSample: boolean;
  /** 大样本 Ex-Top1 等权兜底允许的最高 Top1 占比 */
  exTop1EqFallbackMaxTop1Share: number;
  /** 是否修复多仓位未平仓浮亏裸相加，改用名义加权平均与单仓最差浮亏保守估算 */
  useWeightedOpenMtmLoss: boolean;

  // ======== v3.0.0-arena-fusion 跨流派共识融合参数（基线默认关闭，100% 向后兼容 v2.0~v2.2） ========
  /** [koi-exp-3] 全可观测历史（严格 < asOfMs）零自身强平，防止老爆仓户出窗洗白 */
  zeroSelfLiqAllObservedHistory: boolean;
  /** [koi-exp-3] 启用真实价格浮亏马丁门控（按加仓瞬间浮亏 <= realLossMartingaleThreshold 判定，修复 BTC 低 ATR 正常分批误杀） */
  useRealLossMartingaleGate: boolean;
  /** [koi-exp-3] 真实浮亏加仓判定阈值（默认 -0.015 = -1.5%） */
  realLossMartingaleThreshold: number;
  /** [koi-exp-3] 真实浮亏加仓占总独立加仓占比硬上限（默认 0.12 = 12%） */
  realLossMartingaleMaxRatio: number;
  /** [koi-exp-3] 真实浮亏马丁检测最少总独立加仓数（默认 3） */
  realLossMartingaleMinAdds: number;
  /** [koi-exp-3] 无快照 Fill-Implied 多空镜像对冲零容忍开关 */
  enableFillImpliedHedgeGuard: boolean;
  /** [koi-exp-3] Fill-Implied 近似 Delta-Neutral (|L-S|/(L+S)<=0.30) 时间占比硬上限 */
  maxFillImpliedDeltaNeutralRatio: number;
  /** [koi-exp-3] Fill-Implied 多空双向同时持仓时间占比硬上限 */
  maxFillImpliedBothSideRatio: number;
  /** [koi-exp-9] 启用账本 user vs destination 精确方向解析充提剥离 TWR */
  usePreciseLedgerDirectionTwr: boolean;
  /** [koi-exp-9] 止损尾损断裂红线：亏损轮次 >= 3 且 p90 亏损 >= tailLossMinP90Bps 时 p90LossBps / max(p50LossBps, 25) 上限（0 表示禁用，v3=4.5） */
  maxTailLossRatio: number;
  /** [koi-exp-9] 尾损断裂红线的绝对大尾损门槛（bps，防止平时止损极小导致比值虚高误杀；v3=500 即 5%） */
  tailLossMinP90Bps: number;
  /** [koi-exp-2] 启用 True SL-8% 截断跟单视角与扛单反弹幻觉硬拦截 */
  enableTrueSl8Gate: boolean;
  /** [koi-exp-2] True SL-8% 截断止损幅度（默认 0.08 = 8%） */
  trueSl8StopLossPct: number;
  /** [koi-exp-2] 扛单反弹幻觉（盘中 MAE>=8% 但原交易者硬扛回正）最大允许次数（默认 999 禁用，v3=0） */
  maxReboundIllusionCount: number;
  /** [koi-exp-2] PIT 影子 8% 止损单仓权重曲线最大允许回撤百分比（0..100，默认 100 禁用，v3=22） */
  maxShadowSl8MddPct: number;
  /** [koi-exp-4] 启用微结构真实轮次日耗与低流动延迟抗性护栏 */
  enableMicrostructureResilienceGate: boolean;
  /** [koi-exp-4] 最高允许真实轮次日均摩擦消耗 rtDailyBurn = rtsPerDay * avgCost30sBps（bps/天） */
  maxRtDailyFrictionBurnBps: number;
  /** [koi-exp-4] 最高允许日均完整轮次数（区分大资金分批慢拆单 vs 高频开平仓） */
  maxRtsPerDay: number;
}

/** 双口径摩擦模型、五维权重与 S/A/B 准入阈值配置 */
export interface KoiCopyabilityConfig {
  takerFeeBpsPerSide: number;
  hip3TakerFeeBpsPerSide: number;
  builderFeeBpsPerSide: number;
  slippageTier1BpsPerSide: number;
  slippageTier2BpsPerSide: number;
  slippageTier3BpsPerSide: number;
  slippageTier4BpsPerSide: number;
  tier2MinDayNtlVlmUsd: number;
  delayKappaTaker: number;
  delayKappaMaker: number;
  fallbackLongFundingBpsPer8h: number;
  fallbackShortFundingBpsPer8h: number;
  expectancyWeight: number;
  riskWeight: number;
  consistencyWeight: number;
  executionWeight: number;
  recencyWeight: number;
  tierS: {
    minScore: number;
    minAllIn15sBps: number;
    minAllIn30sBps: number;
    minCopyPfAllIn15s: number;
    maxMtmMdd: number;
    minCompleteRts: number;
    minCandleCoverage: number;
  };
  tierA: {
    minScore: number;
    minAllIn15sBps: number;
    minAllIn30sBps: number;
    minCopyPfAllIn15s: number;
    maxMtmMdd: number;
    minCompleteRts: number;
    minCandleCoverage: number;
  };
  tierB: {
    minScore: number;
    minRaw15sBps: number;
    /** B 级可跟单池最低 15s 含 Builder Fee 净期望（bps，基线 -9999 保持兼容） */
    minAllIn15sBps: number;
  };
  /** A/S 级硬门槛允许的最高日均操作频次（防止高频磨损账户进入高评级） */
  maxOpsPerDayForAS: number;
  /** 是否启用 Phase 4 校准五维评分（45/38 bps 期望饱和、纯 30s 延迟留存率、8% 止损截断视角 Calmar/CopyPF 与肥尾一致性兼容） */
  useCalibratedV21Scoring: boolean;
  /** 校准评分中模拟跟单单轮止损截断幅度（默认 0.08 = 8%） */
  scoreStopLossCapPct: number;

  // ======== v3.0.0-arena-fusion 跨流派共识准入与状态参数（基线默认关闭，100% 向后兼容） ========
  /** [koi-exp-2] True SL-8% 真实 8% 止损截断保守净期望最低门槛（bps，-9999 表示禁用） */
  minTrueSl8ConservativeBps: number;
  /** [koi-exp-4] 优先使用严格 PIT 1h K 线滚动 24h 成交额判定流动性分档 */
  usePitRolling24hLiquidity: boolean;
  /** [koi-exp-4] 60s 强延迟压力（融合 15m 局部波动率）最低含 Builder Fee 净期望（bps，-9999 表示禁用） */
  minPitAllIn60sBps: number;
  /** [koi-exp-4] 60s 有效延迟留存率下限（结合 8% SL 截断视角消除分母扭曲，0 表示禁用） */
  minEffectiveRet60: number;
  /** [koi-exp-4] PIT 高流动（Tier1 + Tier2）名义成交占比下限（0 表示禁用，v3=0.50） */
  minPitHighLiqShare: number;
  /** [koi-exp-4] 15m 局部波动率延迟压力融合权重（0..1） */
  localVolStressBlend: number;
  /** [koi-exp-8] 启用快慢双半衰期热手衰退拦截 SlumpGuard 与时间衰减评分 */
  enableHotHandSlumpGuard: boolean;
  /** [koi-exp-8] 主半衰期（天，宽高原 [10, 16] 中心 14d） */
  ewMainHalfLifeDays: number;
  /** [koi-exp-8] 快半衰期（天，默认 7d） */
  ewFastHalfLifeDays: number;
  /** [koi-exp-8] 慢半衰期（天，默认 28d） */
  ewSlowHalfLifeDays: number;
  /** [koi-exp-8] SlumpGuard 触发所需近 14d 最少闭环轮次 */
  slumpMinRecent14dRts: number;
  /** [koi-exp-8] 启用冷连败冷却期拦截（trailingLosses >= K && fastEw < mainEw） */
  enableColdStreakGuard: boolean;
  /** [koi-exp-8] 冷连败冷却期触发连败阈值（默认 4） */
  coldStreakMinTrailingLosses: number;
  /** [koi-exp-8] 启用 Kish ESS 有效样本收缩 */
  enableEssShrinkage: boolean;
  /** [koi-exp-8] ESS 收缩锚点 k（N_eff / (N_eff + k)，默认 1.5） */
  essShrinkageK: number;
  /** [koi-exp-8] 融合评估中时间衰减期望混合权重 alpha（0..1，用于近况与热手评分） */
  ewBlendAlpha: number;
}

/** 确定性 PIT 6 枚举风格分类树阈值配置 */
export interface KoiStyleClassifierConfig {
  minCompleteRts: number;
  minCandleMatchRatio: number;
  singleAssetHhiMin: number;
  singleAssetTop1ShareMin: number;
  breakoutRatioMin: number;
  breakoutTrendMin: number;
  trendSwingRatioMin: number;
  trendSwingMinHoldMinutes: number;
  meanReversionRatioMin: number;
  meanReversionMaxTrendRatio: number;
  meanReversionAtrThreshold: number;
  multiAssetMinCoins: number;
  multiAssetMaxHhi: number;
  fallbackTrendRatioMin: number;
}

/** 锦鲤雷达 V2 完整可版本化规则集配置 */
export interface KoiFilterRulesetConfig {
  rulesetVersion: string;
  name: string;
  description: string;
  preFilter: KoiPreFilterConfig;
  antiCheat: KoiAntiCheatThresholds;
  copyability: KoiCopyabilityConfig;
  styleClassifier: KoiStyleClassifierConfig;
}

export const DEFAULT_KOI_PRE_FILTER_CONFIG: KoiPreFilterConfig = {
  dustMaxSingleNotionalUsd: 1_000,
  dustTotalNotional24hUsd: 5_000,
  alwaysOnActiveMinutes24h: 90,
  hftActiveMinutes24h: 35,
  hftFillCount24h: 400,
  matrixActiveMinutes24h: 20,
  matrixDistinctCoins24h: 8,
  matrixMakerRatio: 0.85,
};

export const DEFAULT_KOI_ANTI_CHEAT_THRESHOLDS: KoiAntiCheatThresholds = {
  spotPerpHedgeRatioMin: 0.35,
  spotPerpShortNotionalMinUsd: 10_000,
  perpNetDeltaMax: 0.25,
  perpDeltaMinPositionsMultiSnap: 2,
  perpDeltaMinPositionsSingleSnap: 4,
  perpDeltaMinNotionalUsd: 50_000,
  perpDeltaBreachShareMin: 0.6,
  fundingDominanceMinNetUsd: 500,
  fundingDominanceShareMin: 0.45,
  lowTurnoverFundingMinNetUsd: 500,
  lowTurnoverMaxCompleteRts: 5,
  lowTurnover30dMax: 2.0,
  crossVenueSoftMinSignals: 2,
  crossVenueSoftPenalty: 25,
  crossVenueHardMinSignals: 3,
  crossVenueUniDirShareMin: 0.9,
  crossVenueMedHoldDaysMin: 7,
  crossVenueMakerRatioMin: 0.7,
  crossVenueTwapRatioMin: 0.5,

  rebateRatioMin: 0.25,
  makerHftRatioMin: 0.78,
  makerHftOpsPerDayMin: 10,
  maxOpsPerDay: 35,
  fills30dTruncatedCap: 9_900,
  minMedianHoldMinutes: 5,
  minRtsForHoldCheck: 5,
  b5BaseFrictionMultiplier: 1.25,
  b5IncludeBuilderFeeInHardReject: false,
  b5MinCompleteRts: 5,
  quoteMatrixOpenPositionsMin: 20,
  quoteMatrixMakerRatioMin: 0.5,

  maxAccountUnrealizedLossRatio: -0.15,
  maxPerpUnrealizedLossRatio: -0.25,
  perpUnrealizedLossMinUsd: 5_000,
  maxSinglePositionPriceLossRatio: -0.12,
  fakeWinRateThreshold: 0.85,
  fakeWinRateUnrealizedToGrossWinRatio: 0.4,
  maxMtmDrawdown: 0.3,
  maxMedianRtMaePct: 0.08,
  martingaleAddRatioHardReject: 0.45,
  martingaleMinTotalAdds: 4,
  deepEscalationRtRatioHardReject: 0.2,
  martingaleSoftRatioStart: 0.2,
  martingaleSoftMaxPenalty: 12,
  maxSelfLiquidationCount: 0,

  minCompleteRtsLongWindow: 8,
  minCompleteRtsShortWindow: 6,
  shortWindowMaxDays: 35,
  minActiveDays: 5,
  top1ProfitShareMaxSmallSample: 0.45,
  top1ProfitShareMaxLargeSample: 0.55,
  largeSampleCompleteRtMin: 20,
  requireExTop1PositiveLargeSample: true,
  maxIdleDays: 7,
  minRecentOps7d: 2,
  minEffectiveAccountValueUsd: 10_000,
  fallbackMedianEntryNotionalDivisor: 5,
  fallbackMinProxyCapitalUsd: 5_000,
  minCandleCoverageForAS: 0.85,
  minCandleCoverageHardReject: 0.5,
  minHistorySpanDaysShort: 0,
  minHistorySpanDaysLong: 0,
  lowFreqHoldMinutesThreshold: 1_440,
  lowFreqShortWindowMinRts: 6,
  lowFreqShortWindowMinActiveDays: 5,
  lowFreqShortWindowMinAllIn15sBps: 30,
  lowFreqMaxIdleDays: 7,
  lowFreqMinRecentOps7d: 2,
  enableFatTailTrendD2Guard: false,
  fatTailMaxTop1Share: 0.45,
  fatTailLongSpanMaxTop1Share: 0.45,
  fatTailMinPf: 2.0,
  fatTailMinWinRts: 3,
  fatTailMinHoldMinutes: 360,
  fatTailMaxMartingaleRatio: 0.15,
  enableExTop1EqFallbackLargeSample: false,
  exTop1EqFallbackMaxTop1Share: 0.35,
  useWeightedOpenMtmLoss: false,

  zeroSelfLiqAllObservedHistory: false,
  useRealLossMartingaleGate: false,
  realLossMartingaleThreshold: -0.015,
  realLossMartingaleMaxRatio: 0.12,
  realLossMartingaleMinAdds: 3,
  enableFillImpliedHedgeGuard: false,
  maxFillImpliedDeltaNeutralRatio: 0.15,
  maxFillImpliedBothSideRatio: 0.4,
  usePreciseLedgerDirectionTwr: false,
  maxTailLossRatio: 0,
  tailLossMinP90Bps: 0,
  enableTrueSl8Gate: false,
  trueSl8StopLossPct: 0.08,
  maxReboundIllusionCount: 999,
  maxShadowSl8MddPct: 100,
  enableMicrostructureResilienceGate: false,
  maxRtDailyFrictionBurnBps: 9_999,
  maxRtsPerDay: 99,
};

export const DEFAULT_KOI_COPYABILITY_CONFIG: KoiCopyabilityConfig = {
  takerFeeBpsPerSide: 4.5,
  hip3TakerFeeBpsPerSide: 9.0,
  builderFeeBpsPerSide: 5.0,
  slippageTier1BpsPerSide: 2.5,
  slippageTier2BpsPerSide: 8.0,
  slippageTier3BpsPerSide: 15.0,
  slippageTier4BpsPerSide: 20.0,
  tier2MinDayNtlVlmUsd: 10_000_000,
  delayKappaTaker: 0.35,
  delayKappaMaker: 0.15,
  fallbackLongFundingBpsPer8h: 1.0,
  fallbackShortFundingBpsPer8h: 0,
  expectancyWeight: 0.35,
  riskWeight: 0.25,
  consistencyWeight: 0.15,
  executionWeight: 0.15,
  recencyWeight: 0.1,
  tierS: {
    minScore: 78,
    minAllIn15sBps: 12,
    minAllIn30sBps: 8,
    minCopyPfAllIn15s: 1.25,
    maxMtmMdd: 0.15,
    minCompleteRts: 12,
    minCandleCoverage: 0.85,
  },
  tierA: {
    minScore: 62,
    minAllIn15sBps: 3,
    minAllIn30sBps: 0,
    minCopyPfAllIn15s: 1.1,
    maxMtmMdd: 0.22,
    minCompleteRts: 8,
    minCandleCoverage: 0.85,
  },
  tierB: {
    minScore: 45,
    minRaw15sBps: 0,
    minAllIn15sBps: -9_999,
  },
  maxOpsPerDayForAS: 35,
  useCalibratedV21Scoring: false,
  scoreStopLossCapPct: 0.08,

  minTrueSl8ConservativeBps: -9_999,
  usePitRolling24hLiquidity: false,
  minPitAllIn60sBps: -9_999,
  minEffectiveRet60: 0,
  minPitHighLiqShare: 0,
  localVolStressBlend: 0,
  enableHotHandSlumpGuard: false,
  ewMainHalfLifeDays: 14,
  ewFastHalfLifeDays: 7,
  ewSlowHalfLifeDays: 28,
  slumpMinRecent14dRts: 3,
  enableColdStreakGuard: false,
  coldStreakMinTrailingLosses: 4,
  enableEssShrinkage: false,
  essShrinkageK: 1.5,
  ewBlendAlpha: 0,
};

export const DEFAULT_KOI_STYLE_CLASSIFIER_CONFIG: KoiStyleClassifierConfig = {
  minCompleteRts: 5,
  minCandleMatchRatio: 0.5,
  singleAssetHhiMin: 0.72,
  singleAssetTop1ShareMin: 0.85,
  breakoutRatioMin: 0.45,
  breakoutTrendMin: 0.55,
  trendSwingRatioMin: 0.6,
  trendSwingMinHoldMinutes: 120,
  meanReversionRatioMin: 0.45,
  meanReversionMaxTrendRatio: 0.5,
  meanReversionAtrThreshold: 1.2,
  multiAssetMinCoins: 5,
  multiAssetMaxHhi: 0.35,
  fallbackTrendRatioMin: 0.5,
};

export const DEFAULT_KOI_RULESET_V2_BASELINE: KoiFilterRulesetConfig = {
  rulesetVersion: BASELINE_V2_RULESET_VERSION,
  name: '锦鲤雷达 V2 零排行榜基线规则集',
  description:
    '基于本地数据中心 + Round-Trip 四大硬核反作弊（对冲/做市返佣/防洗白浮亏与马丁/样本活跃与覆盖率）及双口径全摩擦净可跟单期望的 V2 基线规则集',
  preFilter: DEFAULT_KOI_PRE_FILTER_CONFIG,
  antiCheat: DEFAULT_KOI_ANTI_CHEAT_THRESHOLDS,
  copyability: DEFAULT_KOI_COPYABILITY_CONFIG,
  styleClassifier: DEFAULT_KOI_STYLE_CLASSIFIER_CONFIG,
};

/** Phase 4 Round K2 候选规则集：封杀短跨度高频暴冲新号 + B 级含费正期望 + 趋势肥尾 D2 护栏 + 低频短窗自适应 + 校准五维评分 */
export const KOI_RULESET_V2_1_0_CANDIDATE: KoiFilterRulesetConfig = {
  rulesetVersion: 'v2.1.0-candidate',
  name: '锦鲤雷达 V2.1 Walk-Forward 首轮推敲候选',
  description:
    '基于 Round K1 归因升级：新增最小观察跨度护栏(14d/18d)与可跟单频次上限(14 ops/d)、修复多仓浮亏裸加、引入趋势肥尾 D2 保护与低频大波段短窗自适应、收紧 B 级 all-in>=0、校准五维可跟单评分',
  preFilter: DEFAULT_KOI_PRE_FILTER_CONFIG,
  antiCheat: {
    ...DEFAULT_KOI_ANTI_CHEAT_THRESHOLDS,
    maxOpsPerDay: 14,
    minHistorySpanDaysShort: 14,
    minHistorySpanDaysLong: 18,
    lowFreqHoldMinutesThreshold: 1_440,
    lowFreqShortWindowMinRts: 3,
    lowFreqShortWindowMinActiveDays: 3,
    lowFreqShortWindowMinAllIn15sBps: 30,
    lowFreqMaxIdleDays: 7,
    lowFreqMinRecentOps7d: 2,
    enableFatTailTrendD2Guard: true,
    fatTailMaxTop1Share: 0.72,
    fatTailLongSpanMaxTop1Share: 0.72,
    fatTailMinPf: 2.0,
    fatTailMinWinRts: 3,
    fatTailMinHoldMinutes: 360,
    fatTailMaxMartingaleRatio: 0.15,
    enableExTop1EqFallbackLargeSample: false,
    useWeightedOpenMtmLoss: true,
  },
  copyability: {
    ...DEFAULT_KOI_COPYABILITY_CONFIG,
    maxOpsPerDayForAS: 12,
    useCalibratedV21Scoring: true,
    scoreStopLossCapPct: 0.08,
    tierA: {
      ...DEFAULT_KOI_COPYABILITY_CONFIG.tierA,
      maxMtmMdd: 0.25,
    },
    tierB: {
      minScore: 45,
      minRaw15sBps: 0,
      minAllIn15sBps: 0,
    },
  },
  styleClassifier: DEFAULT_KOI_STYLE_CLASSIFIER_CONFIG,
};

/** Phase 4 Round K3 终版推荐候选规则集：在 V2.1 基础上精修低频长波段休眠容忍、大样本等权 Ex-Top1 护栏、长周期肥尾保护与低噪五维权重 */
export const KOI_RULESET_V2_2_0_CANDIDATE: KoiFilterRulesetConfig = {
  rulesetVersion: 'v2.2.0-candidate',
  name: '锦鲤雷达 V2.2 Walk-Forward 精修推荐候选',
  description:
    '基于 Round K2 二次归因精修：进一步收紧可跟单频次上限至 12 ops/d、为 24h+ 低频大波段提供 12d 休眠自适应、新增大样本等权 Ex-Top1 双视角护栏与 30d+ 超级趋势肥尾保护、优化五维评分权重降低短期噪声干扰',
  preFilter: DEFAULT_KOI_PRE_FILTER_CONFIG,
  antiCheat: {
    ...KOI_RULESET_V2_1_0_CANDIDATE.antiCheat,
    maxOpsPerDay: 12,
    lowFreqMaxIdleDays: 12,
    lowFreqMinRecentOps7d: 0,
    fatTailLongSpanMaxTop1Share: 0.8,
    enableExTop1EqFallbackLargeSample: true,
    exTop1EqFallbackMaxTop1Share: 0.35,
  },
  copyability: {
    ...KOI_RULESET_V2_1_0_CANDIDATE.copyability,
    expectancyWeight: 0.35,
    riskWeight: 0.25,
    consistencyWeight: 0.18,
    executionWeight: 0.17,
    recencyWeight: 0.05,
    maxOpsPerDayForAS: 12,
  },
  styleClassifier: DEFAULT_KOI_STYLE_CLASSIFIER_CONFIG,
};

/** 10 路赛马跨流派共识终版融合规则集（v3.0.0-arena-fusion）：吸收 koi-exp-2/3/4/6/7/8/9/10 五大正交精华 */
export const KOI_RULESET_V3_0_0_ARENA_FUSION: KoiFilterRulesetConfig = {
  rulesetVersion: 'v3.0.0-arena-fusion',
  name: '锦鲤雷达 V3 十路赛马跨流派共识终版融合规则集',
  description:
    '融合 10 路赛马交叉印证的五大正交共识：L1-V3/L2-V3 漏斗升级 + 铁板反作弊零容忍与真实浮亏马丁/尾损断裂/精确TWR + True SL-8% 零扛单反弹幻觉与微结构60s延迟抗性/真实轮次日耗 + 快慢双半衰期热手衰退拦截与冷连败冷却 + 组合级 PIT 相关性与持仓时间重叠去重',
  preFilter: {
    dustMaxSingleNotionalUsd: 1_000,
    dustTotalNotional24hUsd: 5_000,
    alwaysOnActiveMinutes24h: 65,
    hftActiveMinutes24h: 30,
    hftFillCount24h: 350,
    matrixActiveMinutes24h: 18,
    matrixDistinctCoins24h: 8,
    matrixMakerRatio: 0.82,
  },
  antiCheat: {
    ...KOI_RULESET_V2_2_0_CANDIDATE.antiCheat,
    // [koi-exp-3 + koi-exp-9] 铁板反作弊零容忍 + 真实行为纪律
    maxOpsPerDay: 12,
    maxMtmDrawdown: 0.28,
    minCandleCoverageHardReject: 0.75,
    zeroSelfLiqAllObservedHistory: true,
    useRealLossMartingaleGate: true,
    realLossMartingaleThreshold: -0.015,
    realLossMartingaleMaxRatio: 0.12,
    realLossMartingaleMinAdds: 3,
    deepEscalationRtRatioHardReject: 0.05,
    enableFillImpliedHedgeGuard: true,
    maxFillImpliedDeltaNeutralRatio: 0.15,
    maxFillImpliedBothSideRatio: 0.4,
    usePreciseLedgerDirectionTwr: true,
    maxTailLossRatio: 4.5,
    tailLossMinP90Bps: 500,
    // [koi-exp-2] True SL-8% 零扛单反弹幻觉 + 影子 8% 止损回撤视角
    enableTrueSl8Gate: true,
    trueSl8StopLossPct: 0.08,
    maxReboundIllusionCount: 0,
    maxShadowSl8MddPct: 22,
    // [koi-exp-4] 真实轮次日耗 rtDailyBurn 防高频磨损
    enableMicrostructureResilienceGate: true,
    maxRtDailyFrictionBurnBps: 80,
    maxRtsPerDay: 2.5,
  },
  copyability: {
    ...KOI_RULESET_V2_2_0_CANDIDATE.copyability,
    expectancyWeight: 0.30,
    riskWeight: 0.28,
    consistencyWeight: 0.17,
    executionWeight: 0.15,
    recencyWeight: 0.10,
    maxOpsPerDayForAS: 12,
    // [koi-exp-2] True SL-8% 真实止损截断净期望门槛
    minTrueSl8ConservativeBps: 5,
    // [koi-exp-4] PIT 滚动 24h 流动性 + 60s 强延迟留存检验
    usePitRolling24hLiquidity: true,
    minPitAllIn60sBps: 5,
    minEffectiveRet60: 0.65,
    minPitHighLiqShare: 0.45,
    localVolStressBlend: 0.75,
    // [koi-exp-8] 快慢双半衰期热手衰退拦截 SlumpGuard + 冷连败冷却（HL=14d 宽高原中心）
    enableHotHandSlumpGuard: true,
    ewMainHalfLifeDays: 14,
    ewFastHalfLifeDays: 7,
    ewSlowHalfLifeDays: 28,
    slumpMinRecent14dRts: 3,
    enableColdStreakGuard: true,
    coldStreakMinTrailingLosses: 4,
    enableEssShrinkage: true,
    essShrinkageK: 1.5,
    ewBlendAlpha: 0.6,
  },
  styleClassifier: DEFAULT_KOI_STYLE_CLASSIFIER_CONFIG,
};

function mergePlainObject<T extends object>(base: T, raw: unknown): T {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base };
  }
  const src = raw as Record<string, unknown>;
  const out = { ...base } as Record<string, unknown>;
  for (const [key, baseVal] of Object.entries(base as Record<string, unknown>)) {
    const incoming = src[key];
    if (incoming === undefined || incoming === null) continue;
    if (typeof baseVal === 'number') {
      if (typeof incoming === 'number' && Number.isFinite(incoming)) {
        out[key] = incoming;
      }
    } else if (typeof baseVal === 'boolean') {
      if (typeof incoming === 'boolean') {
        out[key] = incoming;
      }
    } else if (typeof baseVal === 'object' && baseVal !== null && !Array.isArray(baseVal)) {
      out[key] = mergePlainObject(baseVal as Record<string, unknown>, incoming);
    }
  }
  return out as T;
}

/** 安全地将数据库 JSONB 配置合并至完整的强类型 KoiFilterRulesetConfig */
export function buildRulesetConfigFromJson(params: {
  rulesetVersion: string;
  name?: string;
  description?: string;
  preFilterConfig?: unknown;
  antiCheatThresholds?: unknown;
  copyabilityWeights?: unknown;
  styleClassifierConfig?: unknown;
}): KoiFilterRulesetConfig {
  return {
    rulesetVersion: params.rulesetVersion,
    name: params.name ?? params.rulesetVersion,
    description: params.description ?? '',
    preFilter: mergePlainObject(DEFAULT_KOI_PRE_FILTER_CONFIG, params.preFilterConfig),
    antiCheat: mergePlainObject(DEFAULT_KOI_ANTI_CHEAT_THRESHOLDS, params.antiCheatThresholds),
    copyability: mergePlainObject(DEFAULT_KOI_COPYABILITY_CONFIG, params.copyabilityWeights),
    styleClassifier: mergePlainObject(
      DEFAULT_KOI_STYLE_CLASSIFIER_CONFIG,
      params.styleClassifierConfig,
    ),
  };
}

/** 样本外 OOS 评估指标摘要（用于 Promotion Gate 晋级检验） */
export interface RulesetOosMetrics {
  /** 15s 延迟含 Builder Fee 全摩擦净可跟单期望（bps） */
  oosNetCopyExpectancyAllIn15sBps: number;
  /** 30s 延迟含 Builder Fee 全摩擦净可跟单期望（bps） */
  oosNetCopyExpectancyAllIn30sBps?: number;
  /** OOS 年化/窗口夏普比率 */
  oosSharpe: number;
  /** OOS 组合含浮亏最大回撤（0..1，越小越好） */
  oosMaxDrawdown: number;
  /** OOS 踩雷率（出现单账户浮亏 >25% 或强平的占比，0..1） */
  oosBlowupRate?: number;
  /** 相对随机活跃交易者 Bootstrap 检验单侧 p 值 */
  pValueVsRandom?: number;
}

/** Promotion Gate 评估输入 */
export interface RulesetPromotionGateInput {
  rulesetVersion: string;
  /** 相对线上基线新增评估的独立候选交易者样本数 */
  newCandidateSamples: number;
  /** 样本外 OOS 跟随完整轮次总数 */
  oosRoundTripCount: number;
  /** 样本外 OOS 活跃锦鲤人数 */
  oosQualifiedKoiCount: number;
  /** 零前视未来扰动审计是否 100% 通过 */
  leakageAuditPassed: boolean;
  /** 待晋级候选规则集 OOS 表现 */
  candidate: RulesetOosMetrics;
  /** 当前线上 Active 基线规则集 OOS 表现 */
  activeBaseline: RulesetOosMetrics;
  /** 原 HL 排行榜基准 OOS 表现 */
  leaderboardBaseline: RulesetOosMetrics;
  /** 可选评估时间戳（ISO），缺省取当前时间 */
  evaluatedAt?: string;
}

/** Promotion Gate 晋级硬门槛配置 */
export interface RulesetPromotionGateThresholds {
  minNewCandidateSamples: number;
  minOosRoundTripCount: number;
  minOosQualifiedKoiCount: number;
  minCandidateExpectancy15sAllInBps: number;
  minExpectancyLiftVsActiveBps: number;
  minExpectancyLiftVsLeaderboardBps: number;
  minCandidateSharpe: number;
  minSharpeLiftVsActive: number;
  minSharpeLiftVsLeaderboard: number;
  maxCandidateDrawdown: number;
  minDrawdownReductionVsLeaderboardRatio: number;
  maxDrawdownIncreaseVsActive: number;
  maxOosBlowupRate: number;
  maxPValueVsRandom: number;
}

export const DEFAULT_PROMOTION_GATE_THRESHOLDS: RulesetPromotionGateThresholds = {
  minNewCandidateSamples: 30,
  minOosRoundTripCount: 40,
  minOosQualifiedKoiCount: 3,
  minCandidateExpectancy15sAllInBps: 0.01,
  minExpectancyLiftVsActiveBps: 2.0,
  minExpectancyLiftVsLeaderboardBps: 5.0,
  minCandidateSharpe: 0.5,
  minSharpeLiftVsActive: 0.15,
  minSharpeLiftVsLeaderboard: 0.3,
  maxCandidateDrawdown: 0.25,
  minDrawdownReductionVsLeaderboardRatio: 0.3,
  maxDrawdownIncreaseVsActive: 0.02,
  maxOosBlowupRate: 0.1,
  maxPValueVsRandom: 0.05,
};

function r4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

/**
 * 纯函数：锦鲤规则集 Promotion Gate（晋级闸门）
 * 严格核验：
 * 1. 新增样本量与 OOS 交易样本量门槛；
 * 2. 零前视未来扰动审计通过；
 * 3. 样本外 OOS 净可跟单期望（含 Builder Fee）、夏普比率、最大回撤相对线上基线与原排行榜基准均有显著提升；
 * 仅当全部硬门槛同时满足时允许提交 pending_approval（数据库落 validation），否则归档 rejected（数据库落 archived）并给出逐项原因。
 */
export function evaluateRulesetPromotionGate(
  input: RulesetPromotionGateInput,
  thresholds: Partial<RulesetPromotionGateThresholds> = {},
): RulesetPromotionGateResult {
  const cfg: RulesetPromotionGateThresholds = {
    ...DEFAULT_PROMOTION_GATE_THRESHOLDS,
    ...thresholds,
  };
  const checks: PromotionGateCheck[] = [];

  const addCheck = (
    id: string,
    passed: boolean,
    actual: number | boolean | string | null,
    threshold: number | boolean | string,
    detail: string,
  ) => {
    checks.push({ id, passed, actual, threshold, detail });
  };

  // 1. 样本量与零前视门槛
  addCheck(
    'min_new_candidate_samples',
    input.newCandidateSamples >= cfg.minNewCandidateSamples,
    input.newCandidateSamples,
    `>= ${cfg.minNewCandidateSamples}`,
    `新增候选样本量 ${input.newCandidateSamples}（要求 >= ${cfg.minNewCandidateSamples}）`,
  );
  addCheck(
    'min_oos_round_trips',
    input.oosRoundTripCount >= cfg.minOosRoundTripCount,
    input.oosRoundTripCount,
    `>= ${cfg.minOosRoundTripCount}`,
    `样本外完整轮次数 ${input.oosRoundTripCount}（要求 >= ${cfg.minOosRoundTripCount}）`,
  );
  addCheck(
    'min_oos_qualified_kois',
    input.oosQualifiedKoiCount >= cfg.minOosQualifiedKoiCount,
    input.oosQualifiedKoiCount,
    `>= ${cfg.minOosQualifiedKoiCount}`,
    `样本外入围活跃锦鲤数 ${input.oosQualifiedKoiCount}（要求 >= ${cfg.minOosQualifiedKoiCount}）`,
  );
  addCheck(
    'leakage_audit_passed',
    input.leakageAuditPassed === true,
    input.leakageAuditPassed,
    true,
    input.leakageAuditPassed ? '零前视扰动审计 100% 通过' : '零前视扰动审计未通过，严禁晋级',
  );

  // 2. OOS 净可跟单期望（含 Builder Fee）绝对值与双基线提升
  const expLiftActive =
    input.candidate.oosNetCopyExpectancyAllIn15sBps -
    input.activeBaseline.oosNetCopyExpectancyAllIn15sBps;
  const expLiftLb =
    input.candidate.oosNetCopyExpectancyAllIn15sBps -
    input.leaderboardBaseline.oosNetCopyExpectancyAllIn15sBps;

  addCheck(
    'oos_expectancy_positive',
    input.candidate.oosNetCopyExpectancyAllIn15sBps >= cfg.minCandidateExpectancy15sAllInBps,
    r4(input.candidate.oosNetCopyExpectancyAllIn15sBps),
    `>= ${cfg.minCandidateExpectancy15sAllInBps} bps`,
    `OOS 全摩擦 15s 净期望 ${r4(input.candidate.oosNetCopyExpectancyAllIn15sBps)} bps（要求严格为正 >= ${cfg.minCandidateExpectancy15sAllInBps} bps）`,
  );
  addCheck(
    'oos_expectancy_lift_vs_active',
    expLiftActive >= cfg.minExpectancyLiftVsActiveBps,
    r4(expLiftActive),
    `>= +${cfg.minExpectancyLiftVsActiveBps} bps`,
    `相对线上基线 OOS 净期望提升 ${r4(expLiftActive)} bps（要求 >= +${cfg.minExpectancyLiftVsActiveBps} bps）`,
  );
  addCheck(
    'oos_expectancy_lift_vs_leaderboard',
    expLiftLb >= cfg.minExpectancyLiftVsLeaderboardBps,
    r4(expLiftLb),
    `>= +${cfg.minExpectancyLiftVsLeaderboardBps} bps`,
    `相对排行榜基准 OOS 净期望提升 ${r4(expLiftLb)} bps（要求 >= +${cfg.minExpectancyLiftVsLeaderboardBps} bps）`,
  );

  // 3. OOS 夏普比率绝对值与双基线提升
  const sharpeLiftActive = input.candidate.oosSharpe - input.activeBaseline.oosSharpe;
  const sharpeLiftLb = input.candidate.oosSharpe - input.leaderboardBaseline.oosSharpe;

  addCheck(
    'oos_sharpe_min',
    input.candidate.oosSharpe >= cfg.minCandidateSharpe,
    r4(input.candidate.oosSharpe),
    `>= ${cfg.minCandidateSharpe}`,
    `OOS 夏普比率 ${r4(input.candidate.oosSharpe)}（要求 >= ${cfg.minCandidateSharpe}）`,
  );
  addCheck(
    'oos_sharpe_lift_vs_active',
    sharpeLiftActive >= cfg.minSharpeLiftVsActive,
    r4(sharpeLiftActive),
    `>= +${cfg.minSharpeLiftVsActive}`,
    `相对线上基线 OOS 夏普提升 ${r4(sharpeLiftActive)}（要求 >= +${cfg.minSharpeLiftVsActive}）`,
  );
  addCheck(
    'oos_sharpe_lift_vs_leaderboard',
    sharpeLiftLb >= cfg.minSharpeLiftVsLeaderboard,
    r4(sharpeLiftLb),
    `>= +${cfg.minSharpeLiftVsLeaderboard}`,
    `相对排行榜基准 OOS 夏普提升 ${r4(sharpeLiftLb)}（要求 >= +${cfg.minSharpeLiftVsLeaderboard}）`,
  );

  // 4. OOS 最大回撤硬上限、相对排行榜降幅 >= 30% 与相对线上基线不恶化
  const lbMdd = Math.max(input.leaderboardBaseline.oosMaxDrawdown, 1e-6);
  const mddReductionVsLbRatio = (lbMdd - input.candidate.oosMaxDrawdown) / lbMdd;
  const mddDeltaVsActive = input.candidate.oosMaxDrawdown - input.activeBaseline.oosMaxDrawdown;

  addCheck(
    'oos_max_drawdown_cap',
    input.candidate.oosMaxDrawdown <= cfg.maxCandidateDrawdown,
    r4(input.candidate.oosMaxDrawdown),
    `<= ${cfg.maxCandidateDrawdown}`,
    `OOS 最大回撤 ${(input.candidate.oosMaxDrawdown * 100).toFixed(2)}%（要求 <= ${(cfg.maxCandidateDrawdown * 100).toFixed(1)}%）`,
  );
  addCheck(
    'oos_drawdown_reduction_vs_leaderboard',
    mddReductionVsLbRatio >= cfg.minDrawdownReductionVsLeaderboardRatio,
    r4(mddReductionVsLbRatio),
    `>= ${cfg.minDrawdownReductionVsLeaderboardRatio}`,
    `相对排行榜基准 OOS 最大回撤降幅 ${(mddReductionVsLbRatio * 100).toFixed(1)}%（要求 >= ${(cfg.minDrawdownReductionVsLeaderboardRatio * 100).toFixed(0)}%）`,
  );
  addCheck(
    'oos_drawdown_vs_active',
    mddDeltaVsActive <= cfg.maxDrawdownIncreaseVsActive,
    r4(mddDeltaVsActive),
    `<= +${cfg.maxDrawdownIncreaseVsActive}`,
    `相对线上基线 OOS 回撤变化 ${(mddDeltaVsActive * 100).toFixed(2)}pp（要求 <= +${(cfg.maxDrawdownIncreaseVsActive * 100).toFixed(1)}pp）`,
  );

  // 5. 可选 OOS 踩雷率与随机组显著性检验
  if (input.candidate.oosBlowupRate !== undefined) {
    addCheck(
      'oos_blowup_rate',
      input.candidate.oosBlowupRate < cfg.maxOosBlowupRate,
      r4(input.candidate.oosBlowupRate),
      `< ${cfg.maxOosBlowupRate}`,
      `OOS 踩雷率 ${(input.candidate.oosBlowupRate * 100).toFixed(1)}%（要求 < ${(cfg.maxOosBlowupRate * 100).toFixed(0)}%）`,
    );
  }
  if (input.candidate.pValueVsRandom !== undefined) {
    addCheck(
      'oos_bootstrap_pvalue',
      input.candidate.pValueVsRandom < cfg.maxPValueVsRandom,
      r4(input.candidate.pValueVsRandom),
      `< ${cfg.maxPValueVsRandom}`,
      `相对随机组 Bootstrap 单侧检验 p=${r4(input.candidate.pValueVsRandom)}（要求 < ${cfg.maxPValueVsRandom}）`,
    );
  }

  const failedChecks = checks.filter((c) => !c.passed);
  const approvedForSubmission = failedChecks.length === 0;
  const decision: RulesetPromotionDecision = approvedForSubmission
    ? 'pending_approval'
    : 'rejected';
  const targetDbStatus: KoiRulesetStatus = approvedForSubmission ? 'validation' : 'archived';
  const reasons = failedChecks.map((c) => `[${c.id}] ${c.detail}`);
  const summary = approvedForSubmission
    ? `规则集 ${input.rulesetVersion} 通过全部 ${checks.length} 项 Promotion Gate 硬门槛，已提交 pending_approval 等待审批上线`
    : `规则集 ${input.rulesetVersion} 未通过 Promotion Gate（${failedChecks.length}/${checks.length} 项未达标），已归档为 rejected`;

  return {
    rulesetVersion: input.rulesetVersion,
    decision,
    approvedForSubmission,
    targetDbStatus,
    checks,
    reasons,
    summary,
    evaluatedAt: input.evaluatedAt ?? new Date().toISOString(),
  };
}
