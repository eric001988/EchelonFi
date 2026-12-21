import {
  buildDecisionFeatures,
  buildDecisionFeaturesSync,
  buildPrompt,
  classifyAssetClass,
  combineDecision,
  computeMarket,
  createArrayPitSource,
  createDecisionsApi,
  evaluateRules,
  evaluateWithModel,
  HOUR_MS,
  isModelUsable,
  KOI_LOOKBACK_DAYS,
  MODEL_NAME,
  PROB_THRESHOLD,
  type ArrayPitSource,
  type DecisionFeatures,
  type DecisionsApi,
  type PitCandle,
  type PitFill,
  type PitFunding,
  type RiskPreference,
} from '@echelonfi/decision-core';
import type { HlInfoReader } from '@echelonfi/hl-sdk';
import type { CandleSnapshotResponse, UserFillsResponse } from '@nktkas/hyperliquid/api/info';
import { DEFAULT_SIMULATOR_COSTS } from './backtest-simulator.js';
import type { ChDatasetLoader, LocalClickHouseDataset } from './ch-dataset-loader.js';

/*
 * 多锦鲤组合跟单历史回测（盲跟 vs 快速决策模型）
 *
 * 时点纪律（point-in-time，最高红线）：
 * 1. 决策特征、提示词、问题集、硬风控、模型调用与合成 100% 复用 @echelonfi/decision-core，
 *    数据源层强制截断：锦鲤成交严格 timeMs < asOfMs，1h K 线严格 openMs + 1h <= asOfMs && closeMs <= asOfMs，
 *    资金费严格 timeMs <= asOfMs。
 * 2. 回测模拟按同毫秒拆单聚合（gapMs = 0），决策时刻 asOfMs = ev.timeMs，与实盘逐笔决策同口径，
 *    绝不把 t 之后的后续成交混入 t 时刻信号。
 * 3. 不读取任何当前快照（radar.whales / clearinghouseState.accountValue / 实时 intel）。
 * 4. 提示词经 decision-core 匿名化：仅提供资产类别（major/altcoin/HIP-3），不含真实币种、地址、绝对价格或日期。
 * 5. 止损 / 止盈 / 强平只用已收盘 1h K 线判定；权益曲线按时间推进逐点记录，绝不事后回填。
 * 6. 决策模型无毫秒级延迟预算（仅保留 60s 防挂死兜底），模型不可用时按用户限制保守跳过，不降级为规则层。
 */

export type CopyBacktestRangePreset = '7d' | '30d' | '90d' | '180d' | 'custom';
export type CopyBacktestCandleInterval = '15m' | '1h' | '4h' | '1d';
export type CopyBacktestMode = 'fixed_amount' | 'proportional';
export type CopyBacktestRiskPreference = RiskPreference;
export type CopyBacktestDecisionEngine = 'gemini-decision-2' | 'rule_engine' | 'none';
export type CopyBacktestModelSource =
  | 'gemini-decision-2'
  | 'rule_engine'
  | 'model_error'
  | 'not_evaluated'
  | 'exempt_close';

export type CopyBacktestAction =
  | 'open_long'
  | 'open_short'
  | 'add_long'
  | 'add_short'
  | 'reduce_long'
  | 'reduce_short'
  | 'close_long'
  | 'close_short'
  | 'stop_loss'
  | 'take_profit'
  | 'liquidation'
  | 'skipped';

export type CopyBacktestDecisionFeatures = DecisionFeatures;

export interface CopyBacktestRequest {
  whaleAddress?: `0x${string}`;
  whaleAddresses?: `0x${string}`[];
  rangePreset: CopyBacktestRangePreset;
  startTimeMs?: number;
  endTimeMs?: number;
  initialCapitalUsdc?: number;
  copyMode?: CopyBacktestMode;
  fixedMarginUsdc?: number;
  proportionalRatio?: number;
  maxLeverage?: number;
  stopLossPct?: number;
  takeProfitPct?: number | null;
  dailyMaxLossPct?: number;
  delaySec?: number;
  riskPreference?: CopyBacktestRiskPreference;
  useDecisionModel?: boolean;
  useRealGemini?: boolean;
  /** 可选上限：不传 = 每个开/加仓信号都调用模型；传 N = 按时间顺序前 N 个，其余标记 not_evaluated */
  maxGeminiCalls?: number;
  coin?: string;
  candleInterval?: CopyBacktestCandleInterval;
  /** 决策内核版本：默认 v1 向后兼容，传 v2 启用多套 Skill + Prompt Assembler */
  decisionVersion?: 'v1' | 'v2';
  /** 可选限定启用的 Skill ID 列表（仅 decisionVersion='v2' 生效） */
  skillIds?: string[];
  /** 是否优先从本地 ClickHouse (echelon_research_ro) 高速加载 90d 数据集（无数据时平滑回退在线 HL REST） */
  useLocalClickHouse?: boolean;
  /** 单笔保证金占账户净值硬上限（例如 0.25；确保 1.25x 放大绝不突破用户风控硬上限） */
  maxSingleMarginRatio?: number;
  /** 用户策略允许的最高仓位倍数上限（1.0 或 1.25；保守档恒封顶 1.0） */
  userMaxAllowedMultiplier?: number;
}

export interface CopyBacktestCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CopyBacktestEquityPoint {
  time: number;
  equityUsdc: number;
  cumPnlUsdc: number;
  drawdownPct: number;
}

export interface CopyBacktestDecisionTrace {
  signalKey: string;
  modelSource: CopyBacktestModelSource;
  decisionTimeMs: number;
  latencyMs: number;
  decisionAction: 'follow' | 'reduce' | 'skip';
  allocatedRatio: number;
  followProbability: number | null;
  riskLevel: number;
  marketRegime: string | null;
  promptInput: string;
  features: DecisionFeatures;
  modelFeedback: Record<string, unknown>;
  summaryText: string;
  // —— 以下为 V2 决策内核与审计落盘可选血缘字段（完全向后兼容 V1） ——
  decisionVersion?: 'v1' | 'v2';
  assemblerVersion?: string;
  questionsSchemaVersion?: string;
  matchedSkillIds?: string[];
  skillVersions?: string[];
  promptHash?: string;
  isBoosted?: boolean;
  decisionBasis?: string;
  rawExpectedMultiplier?: number | null;
  featuresV2?: unknown;
  questionsJson?: string;
  rawResponseJson?: string;
  errorMessage?: string;
  hardVetoReasons?: string[];
}

export interface CopyBacktestOperation {
  id: number;
  timeMs: number;
  candleTimeSec: number;
  whaleAddress: `0x${string}`;
  coin: string;
  action: CopyBacktestAction;
  side: 'long' | 'short';
  whalePx: number;
  execPx: number;
  sz: number;
  notionalUsdc: number;
  marginUsdc: number;
  allocatedRatio: number;
  feeUsdc: number;
  realizedPnlUsdc: number | null;
  equityAfterUsdc: number;
  reason: string;
  decisionTrace: CopyBacktestDecisionTrace | null;
}

export interface CopyBacktestCoinStat {
  coin: string;
  operationCount: number;
  closedTrades: number;
  netPnlUsdc: number;
  winRatePct: number;
  hasCandles: boolean;
}

export interface CopyBacktestKoiContribution {
  whaleAddress: `0x${string}`;
  /** 回测有效结束时刻的按时点画像（仅展示，不参与任何历史决策） */
  freqLabel: string;
  tradesPerDay: number;
  winRate: number | null;
  profitFactor: number | null;
  totalSignals: number;
  followedCount: number;
  reducedCount: number;
  skippedByModelCount: number;
  avgAllocatedRatio: number;
  closedTrades: number;
  simWinRatePct: number;
  netPnlUsdc: number;
  dataStartMs: number | null;
  hitHl10kLimit: boolean;
}

export interface CopyBacktestDecisionEffect {
  useDecisionModel: boolean;
  decisionEngine: CopyBacktestDecisionEngine;
  /** 盲跟（无模型）结果，总是返回 */
  blindFinalEquityUsdc: number;
  blindReturnPct: number;
  blindMaxDrawdownPct: number;
  blindClosedTrades: number;
  /** 带决策模型结果，useDecisionModel=false 时为 null */
  modelFinalEquityUsdc: number | null;
  modelReturnPct: number | null;
  modelMaxDrawdownPct: number | null;
  modelClosedTrades: number | null;
  /** modelReturnPct − blindReturnPct（百分点） */
  returnDiffPct: number | null;
  modelEvaluatedSignals: number;
  modelErrorSkippedSignals: number;
  notModelEvaluatedSignals: number;
  ruleEngineSignals: number;
  // —— 兼容旧字段 ——
  baselineFinalEquityUsdc: number;
  baselineNetPnlUsdc: number;
  baselineReturnPct: number;
  baselineMaxDrawdownPct: number;
  baselineWinRatePct: number;
  baselineProfitFactor: number | null;
  modelProfitFactor: number | null;
  alphaPnlUsdc: number;
  drawdownReductionPct: number;
  followedSignals: number;
  reducedSignals: number;
  skippedByModelSignals: number;
  geminiRealCallCount: number;
  /** @deprecated 等于 ruleEngineSignals */
  ruleFallbackCount: number;
}

export interface CopyBacktestResponse {
  whaleAddress: `0x${string}`;
  whaleAddresses: `0x${string}`[];
  rangePreset: CopyBacktestRangePreset;
  riskPreference: CopyBacktestRiskPreference;
  requestedStartMs: number;
  requestedEndMs: number;
  /** 本次回测数据来源（本地库 / 在线兜底）与按需补齐入库报告 */
  dataSource?: CopyBacktestDataSource;
  dataCoverage: {
    actualStartMs: number | null;
    actualEndMs: number | null;
    effectiveStartMs: number;
    effectiveEndMs: number;
    effectiveDays: number;
    truncatedHeadDays: number;
    truncatedTailDays: number;
    rawFillCount: number;
    aggregatedSignalCount: number;
    hitHl10kLimit: boolean;
    /** 回测窗口是否与雷达近 30 天打分窗口重叠（样本内选择偏差标记） */
    inSampleOverlap: boolean;
    /** 同 inSampleOverlap（兼容别名） */
    selectionOverlap: boolean;
    skippedNoCandleSignals: number;
    noPriceDataSignals: number;
    usedRealFundingHistory: boolean;
    note: string;
    realismNotes: string[];
  };
  params: {
    initialCapitalUsdc: number;
    copyMode: CopyBacktestMode;
    fixedMarginUsdc: number;
    proportionalRatio: number;
    maxLeverage: number;
    stopLossPct: number;
    takeProfitPct: number | null;
    dailyMaxLossPct: number;
    delaySec: number;
    takerFeeBps: number;
    builderFeeBps: number;
    slippageBps: number;
    fundingRatePer8hBps: number;
  };
  summary: {
    initialCapitalUsdc: number;
    finalEquityUsdc: number;
    netPnlUsdc: number;
    returnPct: number;
    realizedPnlUsdc: number;
    unrealizedPnlUsdc: number;
    totalFeesUsdc: number;
    maxDrawdownPct: number;
    winRatePct: number;
    totalOperations: number;
    closedTrades: number;
    winningTrades: number;
    losingTrades: number;
    stopLossCount: number;
    takeProfitCount: number;
    liquidationCount: number;
    skippedCount: number;
  };
  decisionEffect: CopyBacktestDecisionEffect;
  whaleContributions: CopyBacktestKoiContribution[];
  coins: CopyBacktestCoinStat[];
  selectedCoin: string;
  candleInterval: CopyBacktestCandleInterval;
  candles: CopyBacktestCandle[];
  equityCurve: CopyBacktestEquityPoint[];
  baselineEquityCurve: CopyBacktestEquityPoint[];
  operations: CopyBacktestOperation[];
}

export interface RawSimFill {
  whaleAddress?: `0x${string}`;
  coin: string;
  side: 'B' | 'A';
  px: number;
  sz: number;
  timeMs: number;
  tid: number;
  feeUsdc: number;
  closedPnl?: number;
  /** 该笔成交前锦鲤在该币种的带符号净持仓（HL fill.startPosition，成交时即可观测） */
  startPosition?: number;
  /** 可选 V2 去碎单与行为语义元数据 */
  oid?: string | null;
  twapId?: string | null;
  dir?: string;
}

export interface AggregatedSignal {
  signalKey: string;
  whaleAddress: `0x${string}`;
  coin: string;
  side: 'B' | 'A';
  px: number;
  sz: number;
  timeMs: number;
  endTimeMs: number;
  feeUsdc: number;
  closedPnl: number;
  fillCount: number;
  startPosition: number | null;
  oid?: string | null;
  twapId?: string | null;
  dir?: string;
}

/** 决策时刻的用户组合与风控实时快照（严格零前视，与实盘 copy-engine 账本 100% 同构） */
export interface PortfolioSnapshotAtDecision {
  riskPreference: CopyBacktestRiskPreference;
  totalMarginUtilizationPct: number;
  sameDirectionExposurePct: number;
  sameAssetExistingExposurePct: number;
  openPositionsCount: number;
  dailyPnlPct: number;
  distanceToDailyCircuitBreakerPct: number;
  userMaxAllowedMultiplier: number;
}

/** 单笔开/加仓信号在模拟中的真实全摩擦闭环净盈亏归因 */
export interface SignalClosedOutcome {
  signalKey: string;
  roundtripId: string;
  coin: string;
  side: 'long' | 'short';
  entryPx: number;
  openedAtMs: number;
  closedAtMs: number;
  holdSec: number;
  marginUsdc: number;
  riskUnitUsdc: number;
  allocatedRatio: number;
  netPnlUsdc: number;
  isClosed: boolean;
}

/** 异步决策回调（用于 V2 在模拟时间推进中按实时组合上下文调用 Skill Router + Prompt Assembler + Model） */
export type AsyncDecisionResolver = (params: {
  signal: AggregatedSignal;
  action: 'open' | 'add';
  index: number;
  decisionTimeMs: number;
  portfolio: PortfolioSnapshotAtDecision;
  legacyContext: () => CopyBacktestDecisionContext;
}) => Promise<CopyBacktestDecisionTrace>;

/** 某个开/加仓信号在决策时刻的完整决策输入（全部由 @echelonfi/decision-core 生成） */
export interface CopyBacktestDecisionContext {
  signal: AggregatedSignal;
  decisionTimeMs: number;
  action: 'open' | 'add';
  features: DecisionFeatures;
  promptRaw: string;
  promptInput: string;
}

interface SimPositionContribution {
  signalKey: string;
  sz: number;
  marginUsdc: number;
  entryPx: number;
  openedAtMs: number;
  riskUnitUsdc: number;
  allocatedRatio: number;
}

interface SimPosition {
  key: string; // `${whaleAddress}:${coin}`
  roundtripId: string;
  whaleAddress: `0x${string}`;
  coin: string;
  side: 'long' | 'short';
  sz: number;
  entryPx: number;
  marginUsdc: number;
  effectiveLeverage: number;
  maintenanceMarginRate: number;
  stopLossPx: number;
  takeProfitPx: number | null;
  openedAtMs: number;
  lastUpdatedAtMs: number;
  /** 已累计但尚未在平仓时结算的资金费（正=应付成本，负=资金费收入） */
  accruedFundingUsdc: number;
  nextCandleIdx: number;
  contributions: SimPositionContribution[];
}

export type FundingHistoryFetcher = (
  coin: string,
  startTimeMs: number,
  endTimeMs: number,
) => Promise<PitFunding[]>;

const INTERVAL_SECONDS: Record<CopyBacktestCandleInterval, number> = {
  '15m': 900,
  '1h': 3600,
  '4h': 14_400,
  '1d': 86_400,
};

const DAY_MS = 86_400_000;
const SIM_CANDLE_INTERVAL: CopyBacktestCandleInterval = '1h';
const AGGREGATE_GAP_MS = 5_000;
const KOI_LOOKBACK_MS = KOI_LOOKBACK_DAYS * DAY_MS;
const FEATURE_WARMUP_BARS = 30;
/** Hyperliquid Tier 0 现行吃单费率（0.045% = 4.5 bps） */
const DEFAULT_COPY_TAKER_FEE_BPS = 4.5;
/** 缺省维持保证金率（无 metaAndAssetCtxs 时保守默认 2%，对应 25x 最大杠杆） */
const DEFAULT_MAINTENANCE_MARGIN_RATE = 0.02;
/** 无已收盘波动率时用于延迟漂移估算的保守每小时波动率（0.6%/h） */
const FALLBACK_HOURLY_VOL = 0.006;
const HL_MAX_FILLS = 10_000;
/** 放宽币种 K 线上限以覆盖多锦鲤组合内全部交易币种 */
const MAX_CANDLE_COINS = 100;
const MAX_EQUITY_POINTS = 1_500;
const GEMINI_HARD_MAX_CALLS = 2_000;
const GEMINI_CONCURRENCY = 6;
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 64;

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function round(val: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function dayKey(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10);
}

function numOr(val: unknown, fallback: number): number {
  const n = Number(val);
  return val !== undefined && val !== null && Number.isFinite(n) ? n : fallback;
}

function classifyFreq(tradesPerDay: number): string {
  if (tradesPerDay < 1) return '超低频波段';
  if (tradesPerDay <= 5) return '低频波段';
  if (tradesPerDay <= 20) return '中频日内';
  return '高频交易';
}

function computeProfitFactor(grossWin: number, grossLoss: number, count: number): number | null {
  if (count === 0) return null;
  if (grossLoss <= 0) return grossWin > 0 ? 99.9 : 0;
  return Math.min(99.9, round(grossWin / grossLoss, 2));
}

export function resolveDefaultCandleInterval(spanMs: number): CopyBacktestCandleInterval {
  const days = spanMs / DAY_MS;
  if (days <= 10) return '15m';
  if (days <= 45) return '1h';
  if (days <= 200) return '4h';
  return '1d';
}

export function resolveBacktestTimeRange(params: {
  rangePreset: CopyBacktestRangePreset;
  startTimeMs?: number;
  endTimeMs?: number;
  nowMs?: number;
}): { startTimeMs: number; endTimeMs: number } {
  const now = params.nowMs ?? Date.now();

  if (params.rangePreset === 'custom') {
    const endTimeMs = params.endTimeMs ?? now;
    const startTimeMs = params.startTimeMs ?? endTimeMs - 30 * DAY_MS;
    if (!Number.isFinite(startTimeMs) || !Number.isFinite(endTimeMs) || startTimeMs >= endTimeMs) {
      throw new Error('自定义回测区间无效：开始时间必须早于结束时间');
    }
    if (endTimeMs - startTimeMs > 366 * DAY_MS) {
      throw new Error('自定义回测区间最长支持 365 天');
    }
    return { startTimeMs, endTimeMs };
  }

  const daysMap: Record<Exclude<CopyBacktestRangePreset, 'custom'>, number> = {
    '7d': 7,
    '30d': 30,
    '90d': 90,
    '180d': 180,
  };
  const days = daysMap[params.rangePreset];
  return { startTimeMs: now - days * DAY_MS, endTimeMs: now };
}

/** 收盘时间 <= timeMs 的已收盘 K 线根数（K 线 time 为开盘时间，单位秒） */
function countClosedCandles(
  candles: readonly CopyBacktestCandle[],
  timeMs: number,
  intervalSec: number,
): number {
  const cutoffOpenSec = timeMs / 1000 - intervalSec;
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid]!.time <= cutoffOpenSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 操作在图表上的定位：所在展示 K 线（仅用于前端标记展示，不参与任何计算） */
function alignCandleTimeSec(
  timeMs: number,
  intervalSec: number,
  candles: readonly CopyBacktestCandle[] | undefined,
): number {
  const rawSec = Math.floor(timeMs / 1000);
  const bucketSec = Math.floor(rawSec / intervalSec) * intervalSec;
  if (!candles || candles.length === 0) return bucketSec;
  let lo = 0;
  let hi = candles.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid]!.time <= rawSec) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? candles[best]!.time : candles[0]!.time;
}

/**
 * 聚合碎单：固定窗口 [首笔, 首笔 + gapMs]（禁止链式无限延长）。
 * 回测主流程传 gapMs = 0（只合并同一毫秒撮合的拆单，绝不把 t 之后的成交并入 t 时刻信号）。
 */
export function aggregateWhaleFills(
  rawFills: readonly RawSimFill[],
  defaultWhaleAddress: `0x${string}` = '0x0000000000000000000000000000000000000000',
  gapMs = AGGREGATE_GAP_MS,
): AggregatedSignal[] {
  const cleaned = rawFills
    .filter((f) => Boolean(f.coin) && !f.coin.startsWith('@') && f.px > 0 && f.sz > 0)
    .map((f) => ({
      ...f,
      whaleAddress: (f.whaleAddress ?? defaultWhaleAddress).toLowerCase() as `0x${string}`,
    }))
    .sort((a, b) => a.timeMs - b.timeMs || a.tid - b.tid);

  const signals: AggregatedSignal[] = [];
  for (const fill of cleaned) {
    const prev = signals[signals.length - 1];
    const pnl = Number.isFinite(fill.closedPnl ?? 0) ? (fill.closedPnl ?? 0) : 0;
    if (
      prev &&
      prev.whaleAddress === fill.whaleAddress &&
      prev.coin === fill.coin &&
      prev.side === fill.side &&
      fill.timeMs - prev.timeMs <= gapMs
    ) {
      const totalSz = prev.sz + fill.sz;
      prev.px = (prev.px * prev.sz + fill.px * fill.sz) / totalSz;
      prev.sz = totalSz;
      prev.endTimeMs = fill.timeMs;
      prev.feeUsdc += fill.feeUsdc;
      prev.closedPnl += pnl;
      prev.fillCount += 1;
    } else {
      signals.push({
        signalKey: `${fill.whaleAddress}:${fill.coin}:${fill.timeMs}:${fill.tid}`,
        whaleAddress: fill.whaleAddress,
        coin: fill.coin,
        side: fill.side,
        px: fill.px,
        sz: fill.sz,
        timeMs: fill.timeMs,
        endTimeMs: fill.timeMs,
        feeUsdc: fill.feeUsdc,
        closedPnl: pnl,
        fillCount: 1,
        startPosition:
          fill.startPosition !== undefined && Number.isFinite(fill.startPosition)
            ? fill.startPosition
            : null,
        ...(fill.oid !== undefined ? { oid: fill.oid } : {}),
        ...(fill.twapId !== undefined ? { twapId: fill.twapId } : {}),
        ...(fill.dir !== undefined ? { dir: fill.dir } : {}),
      });
    }
  }
  return signals;
}

/** 每个信号发生前锦鲤在该币种的带符号净持仓：优先用 HL startPosition（成交时可观测），否则按已见成交累加 */
function computeWhalePrevPositions(signals: readonly AggregatedSignal[]): number[] {
  const running = new Map<string, number>();
  return signals.map((s) => {
    const key = `${s.whaleAddress}:${s.coin}`;
    const prev = s.startPosition ?? running.get(key) ?? 0;
    const next = prev + (s.side === 'B' ? s.sz : -s.sz);
    running.set(key, Math.abs(next) < 1e-10 ? 0 : next);
    return prev;
  });
}

function classifySignalAction(signal: AggregatedSignal, prevWhale: number): 'open' | 'add' | null {
  const delta = signal.side === 'B' ? signal.sz : -signal.sz;
  if (prevWhale === 0) return 'open';
  if ((prevWhale > 0 && delta > 0) || (prevWhale < 0 && delta < 0)) return 'add';
  // 反手：平掉旧仓后剩余部分为新开仓
  if (Math.abs(delta) > Math.abs(prevWhale) * 1.001) return 'open';
  return null;
}

/** 按资产类别计算吃单费率 + Builder 费率（HIP-3 部署者分成按 2x 吃单费估算） */
function effectiveFeeRateForCoin(coin: string, takerFeeBps: number, builderFeeBps: number): number {
  const isHip3 = coin.includes(':');
  const effectiveTakerBps = isHip3 ? takerFeeBps * 2 : takerFeeBps;
  return (effectiveTakerBps + builderFeeBps) / 10_000;
}

/** 按资产类别与名义额分档滑点（主流 1x、山寨 2x、HIP-3 4x，超 $5k 叠加冲击） */
function effectiveSlippageRateForCoin(coin: string, baseSlippageBps: number, notionalUsdc = 0): number {
  if (baseSlippageBps <= 0) return 0;
  const isHip3 = coin.includes(':');
  const upper = coin.toUpperCase();
  const isMajor = !isHip3 && (upper === 'BTC' || upper === 'ETH' || upper === 'SOL');
  let bps = isHip3 ? baseSlippageBps * 4 : isMajor ? baseSlippageBps : baseSlippageBps * 2;
  if (notionalUsdc > 5_000) {
    const excessRatio = notionalUsdc / 5_000 - 1;
    const impactCap = isMajor ? 20 : 80;
    const impactSlope = isHip3 ? 10 : isMajor ? 1 : 4;
    bps += Math.min(impactCap, excessRatio * impactSlope);
  }
  return bps / 10_000;
}

/** 按已收盘 1h K 线波动率与 delaySec 估算跟单延迟逆向漂移（严格无前视） */
function computeDelayDriftRate(
  pitSource: ArrayPitSource,
  coin: string,
  decisionTimeMs: number,
  delaySec: number,
): number {
  if (delaySec <= 0) return 0;
  const closedBars = pitSource.closedCandlesSync(coin, '1h', 25, decisionTimeMs);
  const market = computeMarket(closedBars, decisionTimeMs);
  const vol1h = market.vol24h !== null && market.vol24h > 0 ? market.vol24h : FALLBACK_HOURLY_VOL;
  return clamp(0.25 * vol1h * Math.sqrt(delaySec / 3600), 0, 0.01);
}

/**
 * 规则引擎（非模型）参考基线：只在 useRealGemini=false 时使用，明确标注非模型裁决。
 * 复用 decision-core 的硬风控（evaluateRules）与风险偏好阈值（PROB_THRESHOLD）。
 */
export function evaluateRuleDecisionTrace(
  ctx: CopyBacktestDecisionContext,
  riskPreference: CopyBacktestRiskPreference,
): CopyBacktestDecisionTrace {
  const f = ctx.features;
  const hardRule = evaluateRules(f, { riskPreference });
  const threshold = PROB_THRESHOLD[riskPreference];

  if (hardRule.hardVeto) {
    return {
      signalKey: ctx.signal.signalKey,
      modelSource: 'rule_engine',
      decisionTimeMs: ctx.decisionTimeMs,
      latencyMs: 0,
      decisionAction: 'skip',
      allocatedRatio: 0,
      followProbability: 0,
      riskLevel: 5,
      marketRegime: f.market.regime,
      promptInput: ctx.promptInput,
      features: f,
      modelFeedback: {
        source: 'rule_engine',
        basis: 'hard_veto',
        vetoReasons: hardRule.vetoReasons,
        probThreshold: threshold,
      },
      summaryText: `规则引擎（非模型）硬风控否决：${hardRule.vetoReasons.join('；')} → 拦截跳过 (0%)`,
    };
  }

  let score = 62;
  const reasons: string[] = [];

  if (f.koi.tradesPerDay > 25) {
    score -= 28;
    reasons.push(`高频交易(${f.koi.tradesPerDay}次/天)滑点磨损大`);
  } else if (f.koi.tradesPerDay <= 5 && f.koi.tradesPerDay > 0) {
    score += 12;
    reasons.push(`低频波段(${f.koi.tradesPerDay}次/天)易跟单`);
  }

  const sampleWeight = f.koi.closedTradeCount >= 5 ? 1 : 0.5;
  if (f.koi.winRate !== null) {
    if (f.koi.winRate >= 0.65) {
      score += Math.round(14 * sampleWeight);
      reasons.push(`近30天胜率${(f.koi.winRate * 100).toFixed(1)}%`);
    } else if (f.koi.winRate < 0.4) {
      score -= Math.round(20 * sampleWeight);
      reasons.push(`近30天胜率偏低${(f.koi.winRate * 100).toFixed(1)}%`);
    }
  } else {
    reasons.push('无历史平仓样本');
  }

  if (f.koi.profitFactor !== null) {
    if (f.koi.profitFactor >= 2) {
      score += Math.round(14 * sampleWeight);
      reasons.push(`盈亏比${f.koi.profitFactor.toFixed(2)}`);
    } else if (f.koi.profitFactor < 1) {
      score -= Math.round(26 * sampleWeight);
      reasons.push(`盈亏比<1(${f.koi.profitFactor.toFixed(2)})`);
    }
  }

  if (f.market.regime === 'extreme') {
    score -= 22;
    reasons.push('极端波动行情');
  } else if (f.market.ret6h !== null) {
    const isBuy = f.signal.side === 'buy';
    if ((isBuy && f.market.ret6h <= -0.05) || (!isBuy && f.market.ret6h >= 0.05)) {
      score -= 14;
      reasons.push('逆短期急跌/急涨接刀');
    } else if ((isBuy && f.market.ret6h >= 0.015) || (!isBuy && f.market.ret6h <= -0.015)) {
      score += 8;
      reasons.push('顺势动量');
    }
  }

  if (riskPreference === 'conservative') score -= 10;
  else if (riskPreference === 'aggressive') score += 8;

  const clampedScore = clamp(Math.round(score), 5, 98);
  const prob = round(clampedScore / 100, 4);

  let allocatedRatio = 0;
  if (prob >= threshold) {
    if (clampedScore >= 82) allocatedRatio = 1;
    else if (clampedScore >= 68) allocatedRatio = 0.75;
    else if (clampedScore >= 52) allocatedRatio = 0.5;
    else allocatedRatio = 0.25;
  }

  const decisionAction: 'follow' | 'reduce' | 'skip' =
    allocatedRatio <= 0 ? 'skip' : allocatedRatio < 1 ? 'reduce' : 'follow';
  const riskLevel =
    clampedScore >= 80 ? 1 : clampedScore >= 65 ? 2 : clampedScore >= 50 ? 3 : clampedScore >= 35 ? 4 : 5;
  const summaryText = `规则引擎（非模型）评分 ${clampedScore}/100（${reasons.join('，') || '常规信号'}）→ ${
    decisionAction === 'skip' ? '拦截跳过 (0%)' : `分配 ${(allocatedRatio * 100).toFixed(0)}% 仓位`
  }`;

  return {
    signalKey: ctx.signal.signalKey,
    modelSource: 'rule_engine',
    decisionTimeMs: ctx.decisionTimeMs,
    latencyMs: 0,
    decisionAction,
    allocatedRatio,
    followProbability: prob,
    riskLevel,
    marketRegime: f.market.regime,
    promptInput: ctx.promptInput,
    features: f,
    modelFeedback: {
      source: 'rule_engine',
      ruleScore: clampedScore,
      probThreshold: threshold,
      suggestedRatio: `${Math.round(allocatedRatio * 100)}%`,
      riskLevel,
      marketRegime: f.market.regime,
      factors: reasons,
    },
    summaryText,
  };
}

function buildNonModelTrace(
  ctx: CopyBacktestDecisionContext,
  source: 'model_error' | 'not_evaluated',
  detail: string,
): CopyBacktestDecisionTrace {
  const isError = source === 'model_error';
  return {
    signalKey: ctx.signal.signalKey,
    modelSource: source,
    decisionTimeMs: ctx.decisionTimeMs,
    latencyMs: 0,
    decisionAction: isError ? 'skip' : 'follow',
    allocatedRatio: isError ? 0 : 1,
    followProbability: null,
    riskLevel: isError ? 5 : 3,
    marketRegime: ctx.features.market.regime,
    promptInput: ctx.promptInput,
    features: ctx.features,
    modelFeedback: { source, detail },
    summaryText: isError
      ? detail
      : `未经模型评估（${detail}），按盲跟 100% 执行，不计入模型效果`,
  };
}

export interface SimulateCopyPreviewInput {
  whaleAddress: `0x${string}`;
  whaleAddresses?: `0x${string}`[];
  rangePreset: CopyBacktestRangePreset;
  riskPreference?: CopyBacktestRiskPreference;
  useDecisionModel?: boolean;
  /** 决策引擎：默认有 precomputedDecisions 时为 gemini-decision-2，否则 rule_engine */
  decisionEngine?: Exclude<CopyBacktestDecisionEngine, 'none'>;
  requestedStartMs: number;
  requestedEndMs: number;
  /** 实际有效模拟起止（受 10k 截断时收紧至数据完整区间）；起点之前的成交仅用于按时点锦鲤画像 */
  simStartMs?: number;
  simEndMs?: number;
  /** 用于计算 inSampleOverlap 提示字段（不参与任何决策逻辑） */
  nowMs?: number;
  /** 每位锦鲤历史数据最早覆盖时间（仅用于画像频率分母） */
  whaleDataStartMs?: Map<string, number>;
  whaleHitLimit?: Map<string, boolean>;
  rawFills: readonly RawSimFill[];
  hitHl10kLimit: boolean;
  /** 1h K 线：决策特征、延迟波动率与止损 / 止盈 / 强平 / 估值统一使用 */
  candlesByCoin: Map<string, CopyBacktestCandle[]>;
  /** 展示用 K 线周期（仅影响图表与 candleTimeSec 定位，不影响决策或成交） */
  candleInterval: CopyBacktestCandleInterval;
  /** 展示用 K 线（缺省时用 candlesByCoin） */
  displayCandlesByCoin?: Map<string, CopyBacktestCandle[]>;
  /** 可选：各币种历史小时资金费率（传入后按真实多空方向逐小时结算并喂给 decision-core） */
  fundingByCoin?: Map<string, PitFunding[]>;
  /** 可选：各币种 HL 最大允许杠杆（用于杠杆截断与动态维持保证金率 1/(2*maxLev)） */
  assetMaxLeverageByCoin?: Map<string, number>;
  selectedCoin?: string;
  precomputedDecisions?: Map<string, CopyBacktestDecisionTrace>;
  params: {
    initialCapitalUsdc: number;
    copyMode: CopyBacktestMode;
    fixedMarginUsdc: number;
    proportionalRatio: number;
    maxLeverage: number;
    stopLossPct: number;
    takeProfitPct: number | null;
    dailyMaxLossPct: number;
    delaySec: number;
    takerFeeBps?: number;
    builderFeeBps?: number;
    slippageBps?: number;
    fundingRatePer8hBps?: number;
    /** 单笔保证金占当前净值硬上限（如 0.25；不传保持既有 V1 兼容，传值时 1.25x 绝不突破该硬上限） */
    maxSingleMarginRatio?: number | null;
    /** 用户策略允许最高仓位倍数（1.0 或 1.25；保守档自动封顶 1.0） */
    userMaxAllowedMultiplier?: number;
  };
}

export interface CopyBacktestLiveSideSummary {
  equityUsdc: number;
  netPnlUsdc: number;
  returnPct: number;
  maxDrawdownPct: number;
  closedTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number | null;
  totalFeesUsdc: number;
  followedSignals: number;
  reducedSignals: number;
  skippedByModelSignals: number;
  modelEvaluatedSignals: number;
  modelErrorSkippedSignals: number;
  notModelEvaluatedSignals: number;
}

export interface CopyBacktestLiveSummary {
  initialCapitalUsdc: number;
  requestedStartMs: number;
  requestedEndMs: number;
  currentTimeMs: number | null;
  inSampleOverlap: boolean;
  useDecisionModel: boolean;
  blind: CopyBacktestLiveSideSummary;
  model: CopyBacktestLiveSideSummary | null;
  returnDiffPct: number | null;
  alphaPnlUsdc: number | null;
  drawdownReductionPct: number | null;
}

export interface SimulateCopyPreviewAsyncInput extends SimulateCopyPreviewInput {
  /** 可选异步决策回调（每次开/加仓信号按实时零前视组合快照现场决策） */
  decisionResolver?: AsyncDecisionResolver;
  /** 可选取消信号：每个事件前检查，已取消则抛出 CopyBacktestCancelledError */
  signal?: AbortSignal;
  /** 可选暂停闸门：每个事件前等待恢复 */
  waitIfPaused?: () => Promise<void>;
  /** 可选进度回调：双引擎同时间点推进时回传进度、新增交易记录与实时汇总对比 */
  onProgress?: (event: CopyBacktestSimProgress) => void;
}

/** 回测逐事件进度 */
export interface CopyBacktestSimProgress {
  processedEvents: number;
  totalEvents: number;
  /** 自上次回调以来新增的交易记录（按时间顺序） */
  newOperations: CopyBacktestOperation[];
  /** 当前时间点的盲跟与决策模型实时汇总对比 */
  liveSummary: CopyBacktestLiveSummary;
}

/** 用户取消回测 */
export class CopyBacktestCancelledError extends Error {
  constructor() {
    super('回测已取消');
    this.name = 'CopyBacktestCancelledError';
  }
}

/** 回测数据来源报告 */
export interface CopyBacktestDataSource {
  mode: 'local' | 'online_fallback';
  traders: Array<{
    address: string;
    status: 'local_hit' | 'backfilled' | 'incremental' | 'failed';
    fillsWritten: number;
    error?: string;
  }>;
  coinsBackfilled: number;
  candleRowsWritten: number;
  notes: string[];
}

export interface SimulateCopyPreviewAsyncResult {
  response: CopyBacktestResponse;
  blindSignalOutcomes: Map<string, SignalClosedOutcome>;
  modelSignalOutcomes: Map<string, SignalClosedOutcome>;
}

interface ResolvedParams {
  initialCapital: number;
  copyMode: CopyBacktestMode;
  fixedMargin: number;
  proportionalRatio: number;
  maxLeverage: number;
  stopLossPct: number;
  takeProfitPct: number | null;
  dailyMaxLossPct: number;
  delaySec: number;
  takerFeeBps: number;
  builderFeeBps: number;
  slippageBps: number;
  fundingRatePer8hBps: number;
  maxSingleMarginRatio: number | null;
  userMaxAllowedMultiplier: number | null;
}

function resolveParams(p: SimulateCopyPreviewInput['params']): ResolvedParams {
  return {
    initialCapital: Math.max(10, numOr(p.initialCapitalUsdc, 100)),
    copyMode: p.copyMode ?? 'fixed_amount',
    fixedMargin: Math.max(1, numOr(p.fixedMarginUsdc, 20)),
    proportionalRatio: clamp(numOr(p.proportionalRatio, 1), 0.05, 20),
    maxLeverage: clamp(Math.round(numOr(p.maxLeverage, 5)), 1, 50),
    stopLossPct: clamp(numOr(p.stopLossPct, 0.08), 0.005, 0.9),
    takeProfitPct:
      p.takeProfitPct !== null && p.takeProfitPct !== undefined && p.takeProfitPct > 0
        ? clamp(Number(p.takeProfitPct), 0.005, 5)
        : null,
    dailyMaxLossPct: clamp(numOr(p.dailyMaxLossPct, 0.1), 0.01, 1),
    delaySec: clamp(Math.round(numOr(p.delaySec, 15)), 0, 300),
    takerFeeBps: p.takerFeeBps ?? DEFAULT_COPY_TAKER_FEE_BPS,
    builderFeeBps: p.builderFeeBps ?? DEFAULT_SIMULATOR_COSTS.builderFeeBps,
    slippageBps: p.slippageBps ?? DEFAULT_SIMULATOR_COSTS.slippageBps,
    fundingRatePer8hBps: p.fundingRatePer8hBps ?? DEFAULT_SIMULATOR_COSTS.fundingRatePer8hBps,
    maxSingleMarginRatio:
      p.maxSingleMarginRatio !== undefined &&
      p.maxSingleMarginRatio !== null &&
      Number.isFinite(p.maxSingleMarginRatio) &&
      p.maxSingleMarginRatio > 0
        ? clamp(p.maxSingleMarginRatio, 0.01, 1)
        : null,
    userMaxAllowedMultiplier:
      p.userMaxAllowedMultiplier !== undefined &&
      Number.isFinite(p.userMaxAllowedMultiplier) &&
      p.userMaxAllowedMultiplier > 0
        ? clamp(p.userMaxAllowedMultiplier, 0.25, 1.25)
        : null,
  };
}

interface PreparedSimulation {
  whaleAddresses: `0x${string}`[];
  riskPreference: CopyBacktestRiskPreference;
  signals: AggregatedSignal[];
  prevWhale: number[];
  pitSource: ArrayPitSource;
  simStartMs: number;
  simEndMs: number;
  sortedFundingByCoin: Map<string, PitFunding[]>;
  contextForSync: (index: number) => CopyBacktestDecisionContext;
  contextForAsync: (index: number) => Promise<CopyBacktestDecisionContext>;
}

function buildPitSourceFromInput(
  input: SimulateCopyPreviewInput,
  whaleAddresses: readonly `0x${string}`[],
): { pitSource: ArrayPitSource; sortedFundingByCoin: Map<string, PitFunding[]> } {
  const fillsRecord: Record<string, PitFill[]> = {};
  for (const addr of whaleAddresses) fillsRecord[addr] = [];
  for (const f of input.rawFills) {
    if (!f.coin || f.coin.startsWith('@') || f.px <= 0 || f.sz <= 0) continue;
    const addr = (f.whaleAddress ?? whaleAddresses[0]!).toLowerCase();
    const list = fillsRecord[addr] ?? (fillsRecord[addr] = []);
    list.push({
      timeMs: f.timeMs,
      coin: f.coin,
      side: f.side,
      px: f.px,
      sz: f.sz,
      closedPnl: Number.isFinite(f.closedPnl ?? 0) ? (f.closedPnl ?? 0) : 0,
    });
  }

  const candlesRecord: Record<string, PitCandle[]> = {};
  for (const [coin, bars] of input.candlesByCoin.entries()) {
    candlesRecord[coin] = bars.map((b) => ({
      openMs: b.time * 1000,
      closeMs: b.time * 1000 + HOUR_MS,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
    }));
  }

  const fundingRecord: Record<string, PitFunding[]> = {};
  const sortedFundingByCoin = new Map<string, PitFunding[]>();
  if (input.fundingByCoin) {
    for (const [coin, rows] of input.fundingByCoin.entries()) {
      const sorted = [...rows]
        .filter((r) => Number.isFinite(r.timeMs) && Number.isFinite(r.rate))
        .sort((a, b) => a.timeMs - b.timeMs);
      fundingRecord[coin] = sorted;
      sortedFundingByCoin.set(coin, sorted);
      sortedFundingByCoin.set(coin.toUpperCase(), sorted);
    }
  }

  const dataStartMsByWhale: Record<string, number> = {};
  if (input.whaleDataStartMs) {
    for (const [k, v] of input.whaleDataStartMs.entries()) {
      dataStartMsByWhale[k.toLowerCase()] = v;
    }
  }

  return {
    pitSource: createArrayPitSource({
      fills: fillsRecord,
      candles1h: candlesRecord,
      funding: fundingRecord,
      dataStartMsByWhale,
    }),
    sortedFundingByCoin,
  };
}

function prepareSimulation(input: SimulateCopyPreviewInput): PreparedSimulation {
  const whaleAddresses = Array.from(
    new Set(
      (input.whaleAddresses && input.whaleAddresses.length > 0
        ? input.whaleAddresses
        : [input.whaleAddress]
      ).map((a) => a.toLowerCase() as `0x${string}`),
    ),
  );
  const riskPreference: CopyBacktestRiskPreference = input.riskPreference ?? 'balanced';
  // 模拟采用同毫秒聚单（gapMs = 0），杜绝跨秒未来碎单混入当前决策信号
  const signals = aggregateWhaleFills(input.rawFills, whaleAddresses[0]!, 0);
  const prevWhale = computeWhalePrevPositions(signals);
  const { pitSource, sortedFundingByCoin } = buildPitSourceFromInput(input, whaleAddresses);
  const simStartMs = Math.max(input.requestedStartMs, input.simStartMs ?? input.requestedStartMs);
  const simEndMs = Math.min(input.requestedEndMs, input.simEndMs ?? input.requestedEndMs);

  const ctxCache = new Map<number, CopyBacktestDecisionContext>();

  const makeSignalInput = (index: number) => {
    const ev = signals[index]!;
    const action = classifySignalAction(ev, prevWhale[index]!) ?? 'open';
    return {
      ev,
      action,
      signalInput: {
        whale: ev.whaleAddress,
        coin: ev.coin,
        side: (ev.side === 'B' ? 'buy' : 'sell') as 'buy' | 'sell',
        action,
        whalePx: ev.px,
        whaleSz: ev.sz,
        asOfMs: ev.timeMs,
      },
    };
  };

  const contextForSync = (index: number): CopyBacktestDecisionContext => {
    const cached = ctxCache.get(index);
    if (cached) return cached;
    const { ev, action, signalInput } = makeSignalInput(index);
    const features = buildDecisionFeaturesSync(pitSource, signalInput);
    const prompt = buildPrompt(features, riskPreference);
    const ctx: CopyBacktestDecisionContext = {
      signal: ev,
      decisionTimeMs: ev.timeMs,
      action,
      features,
      promptRaw: prompt.input,
      promptInput: prompt.promptInput,
    };
    ctxCache.set(index, ctx);
    return ctx;
  };

  const contextForAsync = async (index: number): Promise<CopyBacktestDecisionContext> => {
    const cached = ctxCache.get(index);
    if (cached) return cached;
    const { ev, action, signalInput } = makeSignalInput(index);
    const features = await buildDecisionFeatures(pitSource, signalInput);
    const prompt = buildPrompt(features, riskPreference);
    const ctx: CopyBacktestDecisionContext = {
      signal: ev,
      decisionTimeMs: ev.timeMs,
      action,
      features,
      promptRaw: prompt.input,
      promptInput: prompt.promptInput,
    };
    ctxCache.set(index, ctx);
    return ctx;
  };

  return {
    whaleAddresses,
    riskPreference,
    signals,
    prevWhale,
    pitSource,
    simStartMs,
    simEndMs: Math.max(simStartMs, simEndMs),
    sortedFundingByCoin,
    contextForSync,
    contextForAsync,
  };
}

function listDecisionCandidates(
  prep: PreparedSimulation,
  candlesByCoin: Map<string, CopyBacktestCandle[]>,
  delaySec: number,
): number[] {
  const out: number[] = [];
  prep.signals.forEach((s, i) => {
    const execTimeMs = s.timeMs + delaySec * 1000;
    if (s.timeMs < prep.simStartMs || execTimeMs > prep.simEndMs) return;
    if ((candlesByCoin.get(s.coin)?.length ?? 0) === 0) return;
    if (classifySignalAction(s, prep.prevWhale[i]!) !== null) out.push(i);
  });
  return out;
}

/**
 * 导出每个开/加仓决策点的完整决策输入（同步，通过 @echelonfi/decision-core 生成），用于未来投毒不变量测试。
 */
export function computeDecisionInputs(input: SimulateCopyPreviewInput): Array<{
  signalKey: string;
  decisionTimeMs: number;
  promptInput: string;
  features: DecisionFeatures;
  allocatedRatio: number;
}> {
  const prep = prepareSimulation(input);
  const p = resolveParams(input.params);
  return listDecisionCandidates(prep, input.candlesByCoin, p.delaySec).map((i) => {
    const ctx = prep.contextForSync(i);
    const trace = evaluateRuleDecisionTrace(ctx, prep.riskPreference);
    return {
      signalKey: ctx.signal.signalKey,
      decisionTimeMs: ctx.decisionTimeMs,
      promptInput: ctx.promptInput,
      features: ctx.features,
      allocatedRatio: trace.allocatedRatio,
    };
  });
}

/**
 * 异步导出每个开/加仓决策点的完整决策输入（走 PointInTimeSource 异步 buildDecisionFeatures）。
 */
export async function computeDecisionInputsAsync(input: SimulateCopyPreviewInput): Promise<
  Array<{
    signalKey: string;
    decisionTimeMs: number;
    promptInput: string;
    features: DecisionFeatures;
    allocatedRatio: number;
  }>
> {
  const prep = prepareSimulation(input);
  const p = resolveParams(input.params);
  const indices = listDecisionCandidates(prep, input.candlesByCoin, p.delaySec);
  const results = [];
  for (const i of indices) {
    const ctx = await prep.contextForAsync(i);
    const trace = evaluateRuleDecisionTrace(ctx, prep.riskPreference);
    results.push({
      signalKey: ctx.signal.signalKey,
      decisionTimeMs: ctx.decisionTimeMs,
      promptInput: ctx.promptInput,
      features: ctx.features,
      allocatedRatio: trace.allocatedRatio,
    });
  }
  return results;
}

/** 计算区间 (fromMs, toMs] 内的真实或恒定资金费（正=支出成本，负=资金费收入） */
function computeIntervalFundingUsdc(params: {
  side: 'long' | 'short';
  sz: number;
  fromMs: number;
  toMs: number;
  refPx: number;
  fundingRows: readonly PitFunding[] | undefined;
  priceAt: (timeMs: number) => number;
  fallbackFundingRatePerMs: number;
}): number {
  const { side, sz, fromMs, toMs, refPx, fundingRows, priceAt, fallbackFundingRatePerMs } = params;
  if (toMs <= fromMs || sz <= 0) return 0;
  if (fundingRows && fundingRows.length > 0) {
    // 二分找第一个 timeMs > fromMs 的结算点，只用 (fromMs, toMs] 区间内的记录
    let lo = 0;
    let hi = fundingRows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (fundingRows[mid]!.timeMs <= fromMs) lo = mid + 1;
      else hi = mid;
    }
    let cost = 0;
    for (let i = lo; i < fundingRows.length; i += 1) {
      const row = fundingRows[i]!;
      if (row.timeMs > toMs) break;
      const px = priceAt(row.timeMs) || refPx;
      // 正资金费率：多头付、空头收；负资金费率：空头付、多头收
      const signed = side === 'long' ? sz * px * row.rate : -sz * px * row.rate;
      cost += signed;
    }
    return cost;
  }
  return sz * refPx * (toMs - fromMs) * fallbackFundingRatePerMs;
}

function resolveCoinAssetMaxLeverage(
  coin: string,
  map: Map<string, number> | undefined,
): number | null {
  if (!map) return null;
  const direct = map.get(coin) ?? map.get(coin.toUpperCase());
  return direct !== undefined && Number.isFinite(direct) && direct >= 1 ? direct : null;
}

function findDisplayCoinKey(
  requested: string | undefined,
  displayCandles: Map<string, CopyBacktestCandle[]>,
): string | null {
  const trimmed = requested?.trim();
  if (!trimmed) return null;
  if (displayCandles.has(trimmed)) return trimmed;
  const upper = trimmed.toUpperCase();
  if (displayCandles.has(upper)) return upper;
  for (const k of displayCandles.keys()) {
    if (k.toUpperCase() === upper) return k;
  }
  return null;
}

interface InternalSimRunResult {
  finalEquityUsdc: number;
  netPnlUsdc: number;
  returnPct: number;
  realizedPnlUsdc: number;
  unrealizedPnlUsdc: number;
  totalFeesUsdc: number;
  maxDrawdownPct: number;
  winRatePct: number;
  profitFactor: number | null;
  closedTrades: number;
  winningTrades: number;
  losingTrades: number;
  stopLossCount: number;
  takeProfitCount: number;
  liquidationCount: number;
  skippedCount: number;
  skippedNoCandleSignals: number;
  skippedNoCashSignals: number;
  followedSignals: number;
  reducedSignals: number;
  skippedByModelSignals: number;
  modelEvaluatedSignals: number;
  modelErrorSkippedSignals: number;
  notModelEvaluatedSignals: number;
  ruleEngineSignals: number;
  coins: CopyBacktestCoinStat[];
  selectedCoin: string;
  equityCurve: CopyBacktestEquityPoint[];
  operations: CopyBacktestOperation[];
  whaleContributions: CopyBacktestKoiContribution[];
  signalOutcomes: Map<string, SignalClosedOutcome>;
}

/**
 * 内部单源组合模拟引擎（同时支撑同步 V1 与异步 V2 实时组合感知决策，零代码重复）
 */
function createPortfolioSimEngine(
  input: SimulateCopyPreviewInput,
  prep: PreparedSimulation,
  applyDecisionModel: boolean,
  decisionEngine: Exclude<CopyBacktestDecisionEngine, 'none'>,
  decisionCache: Map<string, CopyBacktestDecisionTrace>,
) {
  const { whaleAddresses, signals, prevWhale, pitSource, simStartMs, simEndMs, riskPreference, sortedFundingByCoin } =
    prep;
  const simIntervalSec = INTERVAL_SECONDS[SIM_CANDLE_INTERVAL];
  const simIntervalMs = simIntervalSec * 1000;
  const displayIntervalSec = INTERVAL_SECONDS[input.candleInterval];
  const displayCandles = input.displayCandlesByCoin ?? input.candlesByCoin;
  const p = resolveParams(input.params);
  const initialCapital = p.initialCapital;
  const fallbackFundingRatePerMs = p.fundingRatePer8hBps / 10_000 / (8 * 3600 * 1000);

  let availableCash = initialCapital;
  let realizedPnlTotal = 0;
  let grossWinTotal = 0;
  let grossLossTotal = 0;
  let totalFees = 0;
  let winningTrades = 0;
  let losingTrades = 0;
  let stopLossCount = 0;
  let takeProfitCount = 0;
  let liquidationCount = 0;
  let skippedCount = 0;
  let skippedNoCandleSignals = 0;
  let skippedNoCashSignals = 0;
  let followedSignals = 0;
  let reducedSignals = 0;
  let skippedByModelSignals = 0;
  let modelEvaluatedSignals = 0;
  let modelErrorSkippedSignals = 0;
  let notModelEvaluatedSignals = 0;
  let ruleEngineSignals = 0;

  const positions = new Map<string, SimPosition>();
  const lastTrade = new Map<string, { px: number; timeMs: number }>();
  const dailyLossMap = new Map<string, number>();
  const dailyStartEquityMap = new Map<string, number>();
  const signalOutcomes = new Map<string, SignalClosedOutcome>();
  const operations: CopyBacktestOperation[] = [];
  const equitySamples: Array<{ time: number; equityUsdc: number }> = [];
  let livePeakEquity = initialCapital;
  let liveMaxDrawdownPct = 0;
  const pushEquitySample = (timeSec: number, eq: number) => {
    equitySamples.push({ time: timeSec, equityUsdc: eq });
    const roundedEq = round(eq, 2);
    if (roundedEq > livePeakEquity) livePeakEquity = roundedEq;
    const dd =
      livePeakEquity > 0 ? round(((livePeakEquity - roundedEq) / livePeakEquity) * 100, 2) : 0;
    if (dd > liveMaxDrawdownPct) liveMaxDrawdownPct = dd;
  };
  const coinAgg = new Map<
    string,
    { operationCount: number; closedTrades: number; winningTrades: number; netPnlUsdc: number }
  >();
  const koiAgg = new Map<
    string,
    {
      totalSignals: number;
      followedCount: number;
      reducedCount: number;
      skippedByModelCount: number;
      sumRatio: number;
      closedTrades: number;
      winningTrades: number;
      netPnlUsdc: number;
    }
  >();
  let opSeq = 1;

  const ensureCoinAgg = (coin: string) => {
    let agg = coinAgg.get(coin);
    if (!agg) {
      agg = { operationCount: 0, closedTrades: 0, winningTrades: 0, netPnlUsdc: 0 };
      coinAgg.set(coin, agg);
    }
    return agg;
  };
  const ensureKoiAgg = (addr: string) => {
    let agg = koiAgg.get(addr);
    if (!agg) {
      agg = {
        totalSignals: 0,
        followedCount: 0,
        reducedCount: 0,
        skippedByModelCount: 0,
        sumRatio: 0,
        closedTrades: 0,
        winningTrades: 0,
        netPnlUsdc: 0,
      };
      koiAgg.set(addr, agg);
    }
    return agg;
  };
  for (const addr of whaleAddresses) ensureKoiAgg(addr);

  /** 时点可知价格：最近已收盘 1h K 线收盘价与最近已发生成交价中较新的一个 */
  const priceAt = (coin: string, timeMs: number): number => {
    let px = 0;
    let at = -Infinity;
    const candles = input.candlesByCoin.get(coin);
    if (candles && candles.length > 0) {
      const n = countClosedCandles(candles, timeMs, simIntervalSec);
      if (n > 0) {
        px = candles[n - 1]!.close;
        at = (candles[n - 1]!.time + simIntervalSec) * 1000;
      }
    }
    const lt = lastTrade.get(coin);
    if (lt && lt.timeMs <= timeMs && lt.timeMs >= at) px = lt.px;
    return px;
  };

  const fundingRowsFor = (coin: string): readonly PitFunding[] | undefined =>
    sortedFundingByCoin.get(coin) ?? sortedFundingByCoin.get(coin.toUpperCase());

  const accrueFunding = (pos: SimPosition, toMs: number, refPx: number): number => {
    const delta = computeIntervalFundingUsdc({
      side: pos.side,
      sz: pos.sz,
      fromMs: pos.lastUpdatedAtMs,
      toMs,
      refPx,
      fundingRows: fundingRowsFor(pos.coin),
      priceAt: (t) => priceAt(pos.coin, t),
      fallbackFundingRatePerMs,
    });
    return delta;
  };

  const computeEquityAt = (timeMs: number, deductEstCloseCosts = false): number => {
    let equity = availableCash;
    for (const pos of positions.values()) {
      const markPx = priceAt(pos.coin, timeMs);
      const mark = markPx > 0 ? markPx : pos.entryPx;
      const grossUnrealized =
        pos.side === 'long' ? (mark - pos.entryPx) * pos.sz : (pos.entryPx - mark) * pos.sz;
      const pendingFunding = pos.accruedFundingUsdc + accrueFunding(pos, timeMs, mark);
      let estCloseCost = 0;
      if (deductEstCloseCosts) {
        const notional = pos.sz * mark;
        const closeFeeRate = effectiveFeeRateForCoin(pos.coin, p.takerFeeBps, p.builderFeeBps);
        const closeSlipRate = effectiveSlippageRateForCoin(pos.coin, p.slippageBps, notional);
        estCloseCost = notional * (closeFeeRate + closeSlipRate);
      }
      const netUnrealized = grossUnrealized - pendingFunding - estCloseCost;
      equity += Math.max(0, pos.marginUsdc + netUnrealized);
    }
    return Math.max(0, equity);
  };

  const recordEquity = (timeMs: number, deductEstCloseCosts = false) => {
    const eq = computeEquityAt(timeMs, deductEstCloseCosts);
    const dk = dayKey(timeMs);
    if (!dailyStartEquityMap.has(dk)) {
      dailyStartEquityMap.set(dk, Math.max(1, eq));
    }
    pushEquitySample(Math.floor(timeMs / 1000), eq);
  };

  /** 计算决策时刻零前视用户组合与风控快照（含浮亏口径 dailyPnlPct 与同向/同标的重叠敞口） */
  const buildPortfolioSnapshot = (
    timeMs: number,
    coin: string,
    targetSide: 'long' | 'short',
  ): PortfolioSnapshotAtDecision => {
    const equityNow = Math.max(1, computeEquityAt(timeMs, false));
    const dk = dayKey(timeMs);
    const dayStartEq = dailyStartEquityMap.get(dk) ?? equityNow;
    if (!dailyStartEquityMap.has(dk)) dailyStartEquityMap.set(dk, dayStartEq);

    let totalMargin = 0;
    let sameDirMargin = 0;
    let sameAssetSameDirMargin = 0;
    for (const pos of positions.values()) {
      totalMargin += pos.marginUsdc;
      if (pos.side === targetSide) {
        sameDirMargin += pos.marginUsdc;
        if (pos.coin === coin) {
          sameAssetSameDirMargin += pos.marginUsdc;
        }
      }
    }

    const dailyPnlPct = (equityNow - dayStartEq) / Math.max(1, dayStartEq);
    const realizedDailyLossPct = (dailyLossMap.get(dk) ?? 0) / Math.max(1, initialCapital);
    const effectiveDrawdown = Math.min(dailyPnlPct, -realizedDailyLossPct);
    const distanceToDailyCircuitBreakerPct = clamp(
      (p.dailyMaxLossPct + Math.min(0, effectiveDrawdown)) / Math.max(0.001, p.dailyMaxLossPct),
      0,
      1,
    );

    // 客观账户允许上限不与 riskPreference 耦合（保证 conservative/balanced/aggressive 共享同一 promptHash），
    // conservative 恒封顶 1.0x 严格在 combineDecisionV2 后处理与下单执行层强制截断
    const userMaxAllowedMultiplier = p.userMaxAllowedMultiplier ?? 1.25;

    return {
      riskPreference,
      totalMarginUtilizationPct: round(clamp(totalMargin / equityNow, 0, 2), 6),
      sameDirectionExposurePct: round(clamp(sameDirMargin / equityNow, 0, 2), 6),
      sameAssetExistingExposurePct: round(clamp(sameAssetSameDirMargin / equityNow, 0, 2), 6),
      openPositionsCount: positions.size,
      dailyPnlPct: round(dailyPnlPct, 6),
      distanceToDailyCircuitBreakerPct: round(distanceToDailyCircuitBreakerPct, 6),
      userMaxAllowedMultiplier,
    };
  };

  const liquidationPx = (pos: SimPosition): number => {
    const mmr = pos.maintenanceMarginRate;
    const effectiveMargin = Math.max(0, pos.marginUsdc - Math.max(0, pos.accruedFundingUsdc));
    return pos.side === 'long'
      ? Math.max(0, (pos.entryPx * pos.sz - effectiveMargin) / (pos.sz * (1 - mmr)))
      : (pos.entryPx * pos.sz + effectiveMargin) / (pos.sz * (1 + mmr));
  };

  const closePositionSlice = (params: {
    pos: SimPosition;
    closeSz: number;
    execPx: number;
    whalePx: number;
    timeMs: number;
    action:
      | 'reduce_long'
      | 'reduce_short'
      | 'close_long'
      | 'close_short'
      | 'stop_loss'
      | 'take_profit'
      | 'liquidation';
    reason: string;
  }) => {
    const { pos, closeSz, execPx, timeMs } = params;
    // 先结算到当前时刻的应计资金费，再按减仓比例分摊（避免微碎单承担整仓资金费）
    pos.accruedFundingUsdc += accrueFunding(pos, timeMs, execPx);
    pos.lastUpdatedAtMs = timeMs;

    const ratio = clamp(closeSz / pos.sz, 0, 1);
    const releasedMargin = pos.marginUsdc * ratio;
    const settledFunding = pos.accruedFundingUsdc * ratio;
    const notional = closeSz * execPx;
    const coinFeeRate = effectiveFeeRateForCoin(pos.coin, p.takerFeeBps, p.builderFeeBps);
    const tradeFee = notional * coinFeeRate;
    const totalCloseCost = tradeFee + settledFunding;

    const grossPnl =
      pos.side === 'long' ? (execPx - pos.entryPx) * closeSz : (pos.entryPx - execPx) * closeSz;
    const effectiveNetPnl =
      params.action === 'liquidation'
        ? -releasedMargin
        : Math.max(-releasedMargin, grossPnl - totalCloseCost);

    availableCash = Math.max(0, availableCash + releasedMargin + effectiveNetPnl);
    realizedPnlTotal += effectiveNetPnl;
    // 手续费汇总：吃单/Builder 费 + 净资金费支出（收入为负抵减费用）
    totalFees += params.action === 'liquidation' ? 0 : totalCloseCost;

    if (effectiveNetPnl > 0) grossWinTotal += effectiveNetPnl;
    else if (effectiveNetPnl < 0) {
      grossLossTotal += Math.abs(effectiveNetPnl);
      const dk = dayKey(timeMs);
      dailyLossMap.set(dk, (dailyLossMap.get(dk) ?? 0) + Math.abs(effectiveNetPnl));
    }

    // 按仓位贡献比例将本笔平仓/止损净盈亏精确归因至每笔开/加仓信号
    const totalContribSz = pos.contributions.reduce((s, c) => s + c.sz, 0);
    if (totalContribSz > 0) {
      for (const c of pos.contributions) {
        const share = c.sz / totalContribSz;
        const out = signalOutcomes.get(c.signalKey);
        if (out) {
          out.netPnlUsdc += effectiveNetPnl * share;
          out.closedAtMs = timeMs;
          out.holdSec = Math.max(0, Math.round((timeMs - c.openedAtMs) / 1000));
          if (ratio >= 0.9999) out.isClosed = true;
        }
        c.sz *= 1 - ratio;
      }
    }

    if (ratio >= 0.9999) {
      positions.delete(pos.key);
    } else {
      pos.sz -= closeSz;
      pos.marginUsdc = Math.max(0, pos.marginUsdc - releasedMargin);
      pos.accruedFundingUsdc -= settledFunding;
    }

    const cAgg = ensureCoinAgg(pos.coin);
    cAgg.operationCount += 1;
    cAgg.closedTrades += 1;
    cAgg.netPnlUsdc += effectiveNetPnl;
    const kAgg = ensureKoiAgg(pos.whaleAddress);
    kAgg.closedTrades += 1;
    kAgg.netPnlUsdc += effectiveNetPnl;
    if (effectiveNetPnl >= 0) {
      winningTrades += 1;
      cAgg.winningTrades += 1;
      kAgg.winningTrades += 1;
    } else {
      losingTrades += 1;
    }
    if (params.action === 'stop_loss') stopLossCount += 1;
    if (params.action === 'take_profit') takeProfitCount += 1;
    if (params.action === 'liquidation') liquidationCount += 1;

    const equityAfter = computeEquityAt(timeMs);
    operations.push({
      id: opSeq++,
      timeMs,
      candleTimeSec: alignCandleTimeSec(timeMs, displayIntervalSec, displayCandles.get(pos.coin)),
      whaleAddress: pos.whaleAddress,
      coin: pos.coin,
      action: params.action,
      side: pos.side,
      whalePx: round(params.whalePx, 6),
      execPx: round(execPx, 6),
      sz: round(closeSz, 6),
      notionalUsdc: round(notional, 2),
      marginUsdc: round(releasedMargin, 2),
      allocatedRatio: 1,
      feeUsdc: round(params.action === 'liquidation' ? 0 : totalCloseCost, 4),
      realizedPnlUsdc: round(effectiveNetPnl, 2),
      equityAfterUsdc: round(equityAfter, 2),
      reason: params.reason,
      decisionTrace: null,
    });
    pushEquitySample(Math.floor(timeMs / 1000), equityAfter);
  };

  /**
   * 仅用收盘时间 <= upToMs 的已收盘 1h K 线判定止损 / 止盈 / 强平。
   * 入场所在 K 线（partial=true）不判定止盈且禁用 c.open（防止使用入场前价格），仅按触发价保守判止损/强平。
   */
  const scanStops = (upToMs: number) => {
    for (const pos of [...positions.values()]) {
      const candles = input.candlesByCoin.get(pos.coin);
      if (!candles) continue;
      while (pos.nextCandleIdx < candles.length) {
        const c = candles[pos.nextCandleIdx]!;
        const candleEndMs = (c.time + simIntervalSec) * 1000;
        if (candleEndMs > upToMs) break;
        pos.nextCandleIdx += 1;
        const partial = c.time * 1000 < pos.lastUpdatedAtMs;
        const bookMs = Math.max(pos.lastUpdatedAtMs + 1, candleEndMs - 1);
        const liqPx = liquidationPx(pos);
        const slipRate = effectiveSlippageRateForCoin(pos.coin, p.slippageBps, pos.sz * c.close);
        const slPct = (p.stopLossPct * 100).toFixed(1);
        const tpPct = ((p.takeProfitPct ?? 0) * 100).toFixed(1);

        if (pos.side === 'long') {
          const triggerPx = Math.max(pos.stopLossPx, liqPx);
          if (c.low <= triggerPx) {
            const stopFill = (partial ? pos.stopLossPx : Math.min(pos.stopLossPx, c.open)) * (1 - slipRate);
            if (liqPx >= pos.stopLossPx || stopFill <= liqPx) {
              closePositionSlice({
                pos,
                closeSz: pos.sz,
                execPx: liqPx,
                whalePx: liqPx,
                timeMs: bookMs,
                action: 'liquidation',
                reason: `触发维持保证金强平（MMR ${(pos.maintenanceMarginRate * 100).toFixed(2)}%，逐仓保证金全部损失）`,
              });
            } else {
              closePositionSlice({
                pos,
                closeSz: pos.sz,
                execPx: Math.max(0.000001, stopFill),
                whalePx: pos.stopLossPx,
                timeMs: bookMs,
                action: 'stop_loss',
                reason: `触发原生止损 (-${slPct}%)`,
              });
            }
            break;
          }
          if (!partial && pos.takeProfitPx !== null && c.high >= pos.takeProfitPx) {
            const fill = Math.max(pos.takeProfitPx, c.open) * (1 - slipRate);
            closePositionSlice({
              pos,
              closeSz: pos.sz,
              execPx: fill,
              whalePx: pos.takeProfitPx,
              timeMs: bookMs,
              action: 'take_profit',
              reason: `触发止盈 (+${tpPct}%)`,
            });
            break;
          }
        } else {
          const triggerPx = Math.min(pos.stopLossPx, liqPx);
          if (c.high >= triggerPx) {
            const stopFill = (partial ? pos.stopLossPx : Math.max(pos.stopLossPx, c.open)) * (1 + slipRate);
            if (liqPx <= pos.stopLossPx || stopFill >= liqPx) {
              closePositionSlice({
                pos,
                closeSz: pos.sz,
                execPx: liqPx,
                whalePx: liqPx,
                timeMs: bookMs,
                action: 'liquidation',
                reason: `触发维持保证金强平（MMR ${(pos.maintenanceMarginRate * 100).toFixed(2)}%，逐仓保证金全部损失）`,
              });
            } else {
              closePositionSlice({
                pos,
                closeSz: pos.sz,
                execPx: stopFill,
                whalePx: pos.stopLossPx,
                timeMs: bookMs,
                action: 'stop_loss',
                reason: `触发原生止损 (-${slPct}%)`,
              });
            }
            break;
          }
          if (!partial && pos.takeProfitPx !== null && c.low <= pos.takeProfitPx) {
            const fill = Math.max(0.000001, Math.min(pos.takeProfitPx, c.open) * (1 + slipRate));
            closePositionSlice({
              pos,
              closeSz: pos.sz,
              execPx: fill,
              whalePx: pos.takeProfitPx,
              timeMs: bookMs,
              action: 'take_profit',
              reason: `触发止盈 (+${tpPct}%)`,
            });
            break;
          }
        }
      }
    }
  };

  // 按时间网格推进采样权益曲线（绝不事后回填）
  const spanMs = Math.max(simIntervalMs, simEndMs - simStartMs);
  const gridStepMs = simIntervalMs * Math.max(1, Math.ceil(spanMs / simIntervalMs / MAX_EQUITY_POINTS));
  let nextGridMs = Math.floor(simStartMs / simIntervalMs) * simIntervalMs + gridStepMs;
  const advanceTo = (timeMs: number) => {
    while (nextGridMs <= timeMs && nextGridMs <= simEndMs) {
      scanStops(nextGridMs);
      recordEquity(nextGridMs);
      nextGridMs += gridStepMs;
    }
    scanStops(timeMs);
  };

  const getDecision = (index: number): CopyBacktestDecisionTrace => {
    const s = signals[index]!;
    const cached = decisionCache.get(s.signalKey);
    if (cached) return cached;
    const ctx = prep.contextForSync(index);
    const trace =
      decisionEngine === 'rule_engine'
        ? evaluateRuleDecisionTrace(ctx, riskPreference)
        : buildNonModelTrace(ctx, 'not_evaluated', '超出模型调用上限或未预先评估');
    decisionCache.set(s.signalKey, trace);
    return trace;
  };

  const pushSkip = (
    ev: AggregatedSignal,
    timeMs: number,
    side: 'long' | 'short',
    execPx: number,
    allocatedRatio: number,
    reason: string,
    trace: CopyBacktestDecisionTrace | null,
    extra?: { notional: number; margin: number },
  ) => {
    skippedCount += 1;
    ensureCoinAgg(ev.coin).operationCount += 1;
    operations.push({
      id: opSeq++,
      timeMs,
      candleTimeSec: alignCandleTimeSec(timeMs, displayIntervalSec, displayCandles.get(ev.coin)),
      whaleAddress: ev.whaleAddress,
      coin: ev.coin,
      action: 'skipped',
      side,
      whalePx: round(ev.px, 6),
      execPx: round(execPx, 6),
      sz: 0,
      notionalUsdc: round(Math.max(0, extra?.notional ?? 0), 2),
      marginUsdc: round(Math.max(0, extra?.margin ?? 0), 2),
      allocatedRatio,
      feeUsdc: 0,
      realizedPnlUsdc: null,
      equityAfterUsdc: round(computeEquityAt(timeMs), 2),
      reason,
      decisionTrace: trace,
    });
  };

  const tryOpenOrAdd = (params: {
    index: number;
    targetSide: 'long' | 'short';
    delayDriftRate: number;
    timeMs: number;
    isAdd: boolean;
    reasonPrefix?: string;
    resolvedTrace?: CopyBacktestDecisionTrace | null;
  }) => {
    const ev = signals[params.index]!;
    const estBaseSlip = effectiveSlippageRateForCoin(ev.coin, p.slippageBps);
    const previewExecPx =
      params.targetSide === 'long'
        ? ev.px * (1 + estBaseSlip + params.delayDriftRate)
        : ev.px * Math.max(0.0001, 1 - estBaseSlip - params.delayDriftRate);

    if ((input.candlesByCoin.get(ev.coin)?.length ?? 0) === 0) {
      skippedNoCandleSignals += 1;
      pushSkip(
        ev,
        params.timeMs,
        params.targetSide,
        previewExecPx,
        0,
        '该币种无 K 线数据，无法按时点模拟止损/估值，跳过开仓（绝不免止损）',
        null,
      );
      return;
    }

    const kAgg = ensureKoiAgg(ev.whaleAddress);
    kAgg.totalSignals += 1;

    let allocatedRatio = 1;
    let trace: CopyBacktestDecisionTrace | null = null;
    if (applyDecisionModel) {
      trace = params.resolvedTrace ?? getDecision(params.index);
      const maxAllowed =
        riskPreference === 'conservative'
          ? 1.0
          : (p.userMaxAllowedMultiplier ?? 1.25);
      allocatedRatio = clamp(trace.allocatedRatio, 0, maxAllowed);
      if (trace.modelSource === 'gemini-decision-2') modelEvaluatedSignals += 1;
      else if (trace.modelSource === 'model_error') modelErrorSkippedSignals += 1;
      else if (trace.modelSource === 'not_evaluated') notModelEvaluatedSignals += 1;
      else if (trace.modelSource === 'rule_engine') ruleEngineSignals += 1;

      if (allocatedRatio <= 0) {
        if (trace.modelSource !== 'model_error') {
          skippedByModelSignals += 1;
          kAgg.skippedByModelCount += 1;
        }
        pushSkip(
          ev,
          params.timeMs,
          params.targetSide,
          previewExecPx,
          0,
          trace.modelSource === 'model_error'
            ? trace.summaryText
            : `决策拦截 (0%)：${trace.summaryText}`,
          trace,
        );
        return;
      }
      if (allocatedRatio < 1) {
        reducedSignals += 1;
        kAgg.reducedCount += 1;
      } else {
        followedSignals += 1;
        kAgg.followedCount += 1;
      }
      kAgg.sumRatio += allocatedRatio;
    } else {
      followedSignals += 1;
      kAgg.followedCount += 1;
      kAgg.sumRatio += 1;
    }

    const dk = dayKey(params.timeMs);
    if ((dailyLossMap.get(dk) ?? 0) >= initialCapital * p.dailyMaxLossPct) {
      pushSkip(
        ev,
        params.timeMs,
        params.targetSide,
        previewExecPx,
        allocatedRatio,
        `触发单日熔断上限 (${(p.dailyMaxLossPct * 100).toFixed(0)}%)，跳过新开仓`,
        trace,
      );
      return;
    }

    const assetMaxLev = resolveCoinAssetMaxLeverage(ev.coin, input.assetMaxLeverageByCoin);
    const effectiveLeverage = assetMaxLev ? Math.min(p.maxLeverage, assetMaxLev) : p.maxLeverage;
    const mmr = assetMaxLev ? 1 / (2 * assetMaxLev) : DEFAULT_MAINTENANCE_MARGIN_RATE;
    const coinFeeRate = effectiveFeeRateForCoin(ev.coin, p.takerFeeBps, p.builderFeeBps);

    // 比例模式：历史时点锦鲤资金规模不可得（HL 仅提供当前值，属未来数据），与实盘缺快照时一致按固定保证金×比例系数近似
    const baseMargin =
      p.copyMode === 'fixed_amount'
        ? p.fixedMargin
        : Math.max(p.fixedMargin * 0.25, p.fixedMargin * p.proportionalRatio);
    // 1.25x 高确信放大严格受用户单笔保证金比例上限 (maxSingleMarginRatio) 与可用现金双重硬截断
    const singleMarginHardCap =
      p.maxSingleMarginRatio !== null
        ? Math.max(0, computeEquityAt(params.timeMs, false) * p.maxSingleMarginRatio)
        : Number.POSITIVE_INFINITY;
    const targetMargin = Math.min(baseMargin * allocatedRatio, singleMarginHardCap, availableCash);
    // 开仓手续费精确守恒：actualMargin + openFee === targetMargin 且 notional = actualMargin * effectiveLeverage
    const actualMargin = targetMargin / (1 + effectiveLeverage * coinFeeRate);
    const notional = actualMargin * effectiveLeverage;
    const openFee = targetMargin - actualMargin;

    if (actualMargin <= 0.1 || notional < 10) {
      if (availableCash < 10 / effectiveLeverage) skippedNoCashSignals += 1;
      pushSkip(
        ev,
        params.timeMs,
        params.targetSide,
        previewExecPx,
        allocatedRatio,
        availableCash < 10 / effectiveLeverage
          ? `可用保证金不足 (${availableCash.toFixed(2)} USDC)`
          : '分配后名义价值低于 Hyperliquid 10 USDC 最小下单门槛',
        trace,
        { notional, margin: targetMargin },
      );
      return;
    }

    const coinSlipRate = effectiveSlippageRateForCoin(ev.coin, p.slippageBps, notional);
    const execPx =
      params.targetSide === 'long'
        ? ev.px * (1 + coinSlipRate + params.delayDriftRate)
        : ev.px * Math.max(0.0001, 1 - coinSlipRate - params.delayDriftRate);

    const posKey = `${ev.whaleAddress}:${ev.coin}`;
    const sz = notional / execPx;
    availableCash = Math.max(0, availableCash - targetMargin);
    totalFees += openFee;

    const riskUnitUsdc = Math.max(0.01, actualMargin * effectiveLeverage * p.stopLossPct);
    const contrib: SimPositionContribution = {
      signalKey: ev.signalKey,
      sz,
      marginUsdc: actualMargin,
      entryPx: execPx,
      openedAtMs: params.timeMs,
      riskUnitUsdc,
      allocatedRatio,
    };

    const existing = positions.get(posKey);
    let activeRoundtripId: string;
    if (existing && existing.side === params.targetSide) {
      activeRoundtripId = existing.roundtripId;
      existing.accruedFundingUsdc += accrueFunding(existing, params.timeMs, execPx);
      const totalSz = existing.sz + sz;
      existing.entryPx = (existing.entryPx * existing.sz + execPx * sz) / totalSz;
      existing.sz = totalSz;
      existing.marginUsdc += actualMargin;
      existing.stopLossPx =
        params.targetSide === 'long'
          ? existing.entryPx * (1 - p.stopLossPct)
          : existing.entryPx * (1 + p.stopLossPct);
      existing.takeProfitPx =
        p.takeProfitPct === null
          ? null
          : params.targetSide === 'long'
            ? existing.entryPx * (1 + p.takeProfitPct)
            : existing.entryPx * (1 - p.takeProfitPct);
      existing.lastUpdatedAtMs = params.timeMs;
      existing.contributions.push(contrib);
    } else {
      const candles = input.candlesByCoin.get(ev.coin)!;
      activeRoundtripId = `${posKey}:${params.timeMs}`;
      positions.set(posKey, {
        key: posKey,
        roundtripId: activeRoundtripId,
        whaleAddress: ev.whaleAddress,
        coin: ev.coin,
        side: params.targetSide,
        sz,
        entryPx: execPx,
        marginUsdc: actualMargin,
        effectiveLeverage,
        maintenanceMarginRate: mmr,
        stopLossPx:
          params.targetSide === 'long' ? execPx * (1 - p.stopLossPct) : execPx * (1 + p.stopLossPct),
        takeProfitPx:
          p.takeProfitPct === null
            ? null
            : params.targetSide === 'long'
              ? execPx * (1 + p.takeProfitPct)
              : execPx * (1 - p.takeProfitPct),
        openedAtMs: params.timeMs,
        lastUpdatedAtMs: params.timeMs,
        accruedFundingUsdc: 0,
        nextCandleIdx: countClosedCandles(candles, params.timeMs, simIntervalSec),
        contributions: [contrib],
      });
    }

    // 记入开仓手续费到该信号归因（与后续平仓/期末估值净盈亏合计即精确等于该信号全摩擦净盈亏）
    signalOutcomes.set(ev.signalKey, {
      signalKey: ev.signalKey,
      roundtripId: activeRoundtripId,
      coin: ev.coin,
      side: params.targetSide,
      entryPx: execPx,
      openedAtMs: params.timeMs,
      closedAtMs: params.timeMs,
      holdSec: 0,
      marginUsdc: actualMargin,
      riskUnitUsdc,
      allocatedRatio,
      netPnlUsdc: -openFee,
      isClosed: false,
    });
    ensureCoinAgg(ev.coin).operationCount += 1;

    const action: CopyBacktestAction = params.isAdd
      ? params.targetSide === 'long'
        ? 'add_long'
        : 'add_short'
      : params.targetSide === 'long'
        ? 'open_long'
        : 'open_short';
    const equityAfter = computeEquityAt(params.timeMs);
    const modelTag = trace
      ? trace.modelSource === 'gemini-decision-2'
        ? `Gemini 分配 ${(allocatedRatio * 100).toFixed(0)}%`
        : trace.modelSource === 'not_evaluated'
          ? '未经模型评估 · 盲跟 100%'
          : `规则引擎（非模型）分配 ${(allocatedRatio * 100).toFixed(0)}%`
      : '盲跟基线 100%';
    operations.push({
      id: opSeq++,
      timeMs: params.timeMs,
      candleTimeSec: alignCandleTimeSec(params.timeMs, displayIntervalSec, displayCandles.get(ev.coin)),
      whaleAddress: ev.whaleAddress,
      coin: ev.coin,
      action,
      side: params.targetSide,
      whalePx: round(ev.px, 6),
      execPx: round(execPx, 6),
      sz: round(sz, 6),
      notionalUsdc: round(notional, 2),
      marginUsdc: round(actualMargin, 2),
      allocatedRatio,
      feeUsdc: round(openFee, 4),
      realizedPnlUsdc: null,
      equityAfterUsdc: round(equityAfter, 2),
      reason: `${params.reasonPrefix ?? ''}${modelTag} · ${effectiveLeverage}x（延迟 ${p.delaySec}s）`,
      decisionTrace: trace,
    });
    pushEquitySample(Math.floor(params.timeMs / 1000), equityAfter);
  };

  recordEquity(simStartMs);

  const events = signals
    .map((s, index) => ({ index, execTimeMs: s.timeMs + p.delaySec * 1000 }))
    .filter(({ index, execTimeMs }) => {
      const s = signals[index]!;
      return s.timeMs >= simStartMs && execTimeMs <= simEndMs;
    })
    .sort((a, b) => a.execTimeMs - b.execTimeMs || a.index - b.index);

  const prepareEvent = (index: number, execTimeMs: number) => {
    const ev = signals[index]!;
    advanceTo(execTimeMs);

    const delayDriftRate = computeDelayDriftRate(pitSource, ev.coin, ev.timeMs, p.delaySec);
    lastTrade.set(ev.coin, { px: ev.px, timeMs: ev.timeMs });

    const posKey = `${ev.whaleAddress}:${ev.coin}`;
    const prev = prevWhale[index]!;
    const signedDelta = ev.side === 'B' ? ev.sz : -ev.sz;
    const myPos = positions.get(posKey);
    const targetSide: 'long' | 'short' = ev.side === 'B' ? 'long' : 'short';
    const sameDirAsWhale =
      prev === 0 || (prev > 0 && signedDelta > 0) || (prev < 0 && signedDelta < 0);

    if (sameDirAsWhale) {
      const isAdd = Boolean(myPos && myPos.side === targetSide);
      const hasCandles = (input.candlesByCoin.get(ev.coin)?.length ?? 0) > 0;
      return {
        ev,
        index,
        execTimeMs,
        delayDriftRate,
        targetSide,
        needsOpenOrAdd: true,
        isAdd,
        isFlip: false,
        hasCandles,
        reasonPrefix: ev.fillCount > 1 ? `同刻拆单 ${ev.fillCount} 笔 · ` : '',
        portfolio:
          applyDecisionModel && hasCandles
            ? buildPortfolioSnapshot(execTimeMs, ev.coin, targetSide)
            : null,
      };
    }

    const prevAbs = Math.abs(prev);
    const deltaAbs = Math.abs(signedDelta);
    const isFlip = deltaAbs > prevAbs * 1.001;
    const isFullClose = !isFlip && deltaAbs >= prevAbs * 0.99;

    if (myPos && myPos.side !== targetSide) {
      const reduceRatio = isFullClose || isFlip ? 1 : clamp(deltaAbs / prevAbs, 0, 1);
      const closeSz = myPos.sz * reduceRatio;
      const closeSlip = effectiveSlippageRateForCoin(ev.coin, p.slippageBps, closeSz * ev.px);
      const closeExecPx =
        ev.side === 'B'
          ? ev.px * (1 + closeSlip + delayDriftRate)
          : ev.px * Math.max(0.0001, 1 - closeSlip - delayDriftRate);
      closePositionSlice({
        pos: myPos,
        closeSz,
        execPx: closeExecPx,
        whalePx: ev.px,
        timeMs: execTimeMs,
        action:
          isFullClose || isFlip
            ? myPos.side === 'long'
              ? 'close_long'
              : 'close_short'
            : myPos.side === 'long'
              ? 'reduce_long'
              : 'reduce_short',
        reason: isFlip
          ? '跟随锦鲤反手先平旧仓（豁免决策）'
          : isFullClose
            ? '跟随锦鲤全平仓位（豁免决策）'
            : `跟随锦鲤减仓 ${(reduceRatio * 100).toFixed(0)}%（豁免决策）`,
      });
    }

    const hasCandles = (input.candlesByCoin.get(ev.coin)?.length ?? 0) > 0;
    return {
      ev,
      index,
      execTimeMs,
      delayDriftRate,
      targetSide,
      needsOpenOrAdd: isFlip,
      isAdd: false,
      isFlip,
      hasCandles,
      reasonPrefix: '跟随锦鲤反手开新仓 · ',
      portfolio:
        isFlip && applyDecisionModel && hasCandles
          ? buildPortfolioSnapshot(execTimeMs + 1, ev.coin, targetSide)
          : null,
    };
  };

  const applyPreparedEvent = (
    prepared: ReturnType<typeof prepareEvent>,
    resolvedTrace?: CopyBacktestDecisionTrace | null,
  ) => {
    if (!prepared.needsOpenOrAdd) return;
    tryOpenOrAdd({
      index: prepared.index,
      targetSide: prepared.targetSide,
      delayDriftRate: prepared.delayDriftRate,
      timeMs: prepared.isFlip ? prepared.execTimeMs + 1 : prepared.execTimeMs,
      isAdd: prepared.isAdd,
      reasonPrefix: prepared.reasonPrefix,
      resolvedTrace,
    });
  };

  const finalize = (): InternalSimRunResult => {
    advanceTo(simEndMs);

    // 期末未平仓按净清算价值归因到对应信号（扣除应计资金费与预估平仓成本）
    for (const pos of positions.values()) {
      const markPx = priceAt(pos.coin, simEndMs);
      const mark = markPx > 0 ? markPx : pos.entryPx;
      const grossUnrealized =
        pos.side === 'long' ? (mark - pos.entryPx) * pos.sz : (pos.entryPx - mark) * pos.sz;
      const pendingFunding = pos.accruedFundingUsdc + accrueFunding(pos, simEndMs, mark);
      const notional = pos.sz * mark;
      const closeFeeRate = effectiveFeeRateForCoin(pos.coin, p.takerFeeBps, p.builderFeeBps);
      const closeSlipRate = effectiveSlippageRateForCoin(pos.coin, p.slippageBps, notional);
      const estCloseCost = notional * (closeFeeRate + closeSlipRate);
      const netUnrealized = Math.max(-pos.marginUsdc, grossUnrealized - pendingFunding - estCloseCost);
      const totalContribSz = pos.contributions.reduce((s, c) => s + c.sz, 0);
      if (totalContribSz > 0) {
        for (const c of pos.contributions) {
          const share = c.sz / totalContribSz;
          const out = signalOutcomes.get(c.signalKey);
          if (out) {
            out.netPnlUsdc += netUnrealized * share;
            out.closedAtMs = simEndMs;
            out.holdSec = Math.max(0, Math.round((simEndMs - c.openedAtMs) / 1000));
          }
        }
      }
    }

    const coins: CopyBacktestCoinStat[] = [...coinAgg.entries()]
      .map(([coin, agg]) => ({
        coin,
        operationCount: agg.operationCount,
        closedTrades: agg.closedTrades,
        netPnlUsdc: round(agg.netPnlUsdc, 2),
        winRatePct: agg.closedTrades > 0 ? round((agg.winningTrades / agg.closedTrades) * 100, 1) : 0,
        hasCandles: (input.candlesByCoin.get(coin)?.length ?? 0) > 0,
      }))
      .sort(
        (a, b) =>
          Number(b.hasCandles) - Number(a.hasCandles) ||
          Number(b.closedTrades > 0) - Number(a.closedTrades > 0) ||
          b.closedTrades - a.closedTrades ||
          b.operationCount - a.operationCount,
      );

    let selectedCoin = findDisplayCoinKey(input.selectedCoin, displayCandles) ?? '';
    if (!selectedCoin || ((displayCandles.get(selectedCoin)?.length ?? 0) === 0 && coins.length > 0)) {
      selectedCoin =
        coins.find((c) => (displayCandles.get(c.coin)?.length ?? 0) > 0)?.coin ??
        coins[0]?.coin ??
        [...displayCandles.keys()][0] ??
        'BTC';
    }

    // 期末未平仓按净清算价值估值（扣除应计未结资金费与预估平仓手续费 + 滑点）
    const finalEquity = computeEquityAt(simEndMs, true);
    const openMargin = [...positions.values()].reduce((s, pos) => s + pos.marginUsdc, 0);
    const unrealizedPnlTotal = finalEquity - availableCash - openMargin;
    recordEquity(simEndMs, true);

    const equityBySec = new Map<number, number>();
    for (const pt of equitySamples) {
      if (!Number.isFinite(pt.time) || !Number.isFinite(pt.equityUsdc)) continue;
      equityBySec.set(pt.time, pt.equityUsdc);
    }
    const sortedTimes = [...equityBySec.keys()].sort((a, b) => a - b);
    let peakEquity = initialCapital;
    let maxDrawdownPct = 0;
    const equityCurve: CopyBacktestEquityPoint[] = sortedTimes.map((time) => {
      const equityUsdc = round(equityBySec.get(time) ?? initialCapital, 2);
      if (equityUsdc > peakEquity) peakEquity = equityUsdc;
      const drawdownPct =
        peakEquity > 0 ? round(((peakEquity - equityUsdc) / peakEquity) * 100, 2) : 0;
      if (drawdownPct > maxDrawdownPct) maxDrawdownPct = drawdownPct;
      return { time, equityUsdc, cumPnlUsdc: round(equityUsdc - initialCapital, 2), drawdownPct };
    });

    const finalEquityUsdc = round(finalEquity, 2);
    const netPnlUsdc = round(finalEquityUsdc - initialCapital, 2);
    const returnPct = round((netPnlUsdc / initialCapital) * 100, 2);
    const closedTrades = winningTrades + losingTrades;
    const winRatePct = closedTrades > 0 ? round((winningTrades / closedTrades) * 100, 1) : 0;
    const profitFactor = computeProfitFactor(grossWinTotal, grossLossTotal, closedTrades);

    const whaleContributions: CopyBacktestKoiContribution[] = whaleAddresses.map((addr) => {
      const agg = ensureKoiAgg(addr);
      // 展示用：有效结束时刻的按时点画像（经 decision-core 统一口径，不参与任何历史决策）
      const endFeatures = buildDecisionFeaturesSync(pitSource, {
        whale: addr,
        coin: 'BTC',
        side: 'buy',
        action: 'open',
        whalePx: 1,
        whaleSz: 1,
        asOfMs: simEndMs + 1,
      });
      const executedCount = agg.followedCount + agg.reducedCount;
      return {
        whaleAddress: addr,
        freqLabel: endFeatures.koi.fillCount > 0 ? classifyFreq(endFeatures.koi.tradesPerDay) : '无成交',
        tradesPerDay: endFeatures.koi.tradesPerDay,
        winRate: endFeatures.koi.winRate,
        profitFactor: endFeatures.koi.profitFactor,
        totalSignals: agg.totalSignals,
        followedCount: agg.followedCount,
        reducedCount: agg.reducedCount,
        skippedByModelCount: agg.skippedByModelCount,
        avgAllocatedRatio: executedCount > 0 ? round(agg.sumRatio / executedCount, 2) : 0,
        closedTrades: agg.closedTrades,
        simWinRatePct:
          agg.closedTrades > 0 ? round((agg.winningTrades / agg.closedTrades) * 100, 1) : 0,
        netPnlUsdc: round(agg.netPnlUsdc, 2),
        dataStartMs: input.whaleDataStartMs?.get(addr) ?? null,
        hitHl10kLimit: input.whaleHitLimit?.get(addr) ?? false,
      };
    });

    return {
      finalEquityUsdc,
      netPnlUsdc,
      returnPct,
      realizedPnlUsdc: round(realizedPnlTotal, 2),
      unrealizedPnlUsdc: round(unrealizedPnlTotal, 2),
      totalFeesUsdc: round(totalFees, 4),
      maxDrawdownPct,
      winRatePct,
      profitFactor,
      closedTrades,
      winningTrades,
      losingTrades,
      stopLossCount,
      takeProfitCount,
      liquidationCount,
      skippedCount,
      skippedNoCandleSignals,
      skippedNoCashSignals,
      followedSignals,
      reducedSignals,
      skippedByModelSignals,
      modelEvaluatedSignals,
      modelErrorSkippedSignals,
      notModelEvaluatedSignals,
      ruleEngineSignals,
      coins,
      selectedCoin,
      equityCurve,
      operations,
      whaleContributions,
      signalOutcomes,
    };
  };

  const getLiveStats = (asOfTimeMs: number): CopyBacktestLiveSideSummary => {
    const equityUsdc = round(computeEquityAt(asOfTimeMs, true), 2);
    const peak = Math.max(livePeakEquity, equityUsdc);
    const curDd = peak > 0 ? round(((peak - equityUsdc) / peak) * 100, 2) : 0;
    const maxDrawdownPct = Math.max(liveMaxDrawdownPct, curDd);
    const netPnlUsdc = round(equityUsdc - initialCapital, 2);
    const returnPct = round((netPnlUsdc / initialCapital) * 100, 2);
    const closedTrades = winningTrades + losingTrades;
    const winRatePct = closedTrades > 0 ? round((winningTrades / closedTrades) * 100, 1) : 0;
    const profitFactor = computeProfitFactor(grossWinTotal, grossLossTotal, closedTrades);
    return {
      equityUsdc,
      netPnlUsdc,
      returnPct,
      maxDrawdownPct,
      closedTrades,
      winningTrades,
      losingTrades,
      winRatePct,
      profitFactor,
      totalFeesUsdc: round(totalFees, 4),
      followedSignals,
      reducedSignals,
      skippedByModelSignals,
      modelEvaluatedSignals,
      modelErrorSkippedSignals,
      notModelEvaluatedSignals,
    };
  };

  return { events, prepareEvent, applyPreparedEvent, finalize, operations, getLiveStats };
}

function executePortfolioSimulation(
  input: SimulateCopyPreviewInput,
  prep: PreparedSimulation,
  applyDecisionModel: boolean,
  decisionEngine: Exclude<CopyBacktestDecisionEngine, 'none'>,
  decisionCache: Map<string, CopyBacktestDecisionTrace>,
): InternalSimRunResult {
  const runner = createPortfolioSimEngine(
    input,
    prep,
    applyDecisionModel,
    decisionEngine,
    decisionCache,
  );
  for (const { index, execTimeMs } of runner.events) {
    const prepared = runner.prepareEvent(index, execTimeMs);
    runner.applyPreparedEvent(prepared);
  }
  return runner.finalize();
}

function buildRealismNotes(params: {
  p: ResolvedParams;
  effectiveDays: number;
  requestedDays: number;
  truncatedHeadDays: number;
  truncatedTailDays: number;
  hitLimit: boolean;
  inSampleOverlap: boolean;
  usedRealFunding: boolean;
  usedAssetLeverage: boolean;
  decisionEngine: CopyBacktestDecisionEngine;
  skippedNoCandleSignals: number;
  skippedNoCashSignals: number;
  totalCandidateSignals: number;
  notModelEvaluatedSignals: number;
  modelErrorSkippedSignals: number;
}): string[] {
  const { p } = params;
  const notes: string[] = [];

  if (params.inSampleOverlap) {
    notes.push(
      '【样本内选择偏差风险】本次回测区间与锦鲤雷达近 30 天打分窗口重叠。锦鲤是按近期优秀成绩（含已实现胜率偏差：浮亏扛单不计入已平仓胜率）挑出的，样本内收益常显著高估未来真实表现，建议切换自定义区间对照 60–30 天前的样本外表现。',
    );
  }

  notes.push(
    '时点纪律（@echelonfi/decision-core）：每个开/加仓决策只使用决策时刻（锦鲤成交时刻 t）之前严格可观测的数据——timeMs < t 的近 30 天成交、closeMs <= t 的已收盘 1h K 线、timeMs <= t 的资金费；与实盘共用同一特征构造、提示词（已匿名化，仅含资产类别，不含地址/币种/绝对价格/日期）、硬风控与合成逻辑。',
  );

  notes.push(
    `已计入成本：吃单 ${p.takerFeeBps} bps（HIP-3 标的按 2x 估算）+ Builder ${p.builderFeeBps} bps（开平双边）；分档滑点（主流 ${p.slippageBps} bps / 山寨 ${p.slippageBps * 2} bps / HIP-3 ${p.slippageBps * 4} bps，超 $5k 叠加冲击）；跟单延迟 ${p.delaySec}s 按已收盘 1h 波动率叠加逆向漂移 0.25×vol1h×√(delay/3600)；${
      params.usedRealFunding
        ? '资金费按 Hyperliquid 真实历史小时费率（fundingHistory）区分多空方向逐小时结算'
        : `资金费按恒定 ${p.fundingRatePer8hBps} bps/8h 计为成本（未拉取历史费率时回退估算）`
    }；期末未平仓权益已扣除应计资金费与预估平仓成本。`,
  );

  notes.push(
    `风控与强平：止损 / 止盈 / 强平只用已收盘 1h K 线判定，开仓所在 K 线只保守判止损/强平（禁用开盘价、不判止盈）；${
      params.usedAssetLeverage
        ? '杠杆受币种 HL maxLeverage 截断，维持保证金率按 1/(2×maxLeverage) 动态计算'
        : '维持保证金率按 2% 估算'
    }，逐仓强平损失该仓全部保证金。`,
  );

  if (p.copyMode === 'proportional') {
    notes.push('比例跟单模式：历史时点的锦鲤账户规模不可得（当前快照属未来数据），回测按固定保证金 × 比例系数近似。');
  }

  if (params.p.fixedMargin / params.p.initialCapital > 0.5 || (params.totalCandidateSignals > 0 && params.skippedNoCashSignals / params.totalCandidateSignals > 0.3)) {
    notes.push(
      `【资金利用率告警】单笔保证金占初始资金 ${((p.fixedMargin / p.initialCapital) * 100).toFixed(0)}%${
        params.skippedNoCashSignals > 0 ? `，有 ${params.skippedNoCashSignals} 个信号因保证金不足跳过` : ''
      }，组合可能退化为先到先得的少数仓位集中押注。`,
    );
  }

  if (params.hitLimit || params.effectiveDays < params.requestedDays - 0.5) {
    const parts: string[] = [];
    if (params.truncatedHeadDays > 0.05) parts.push(`前半段丢失约 ${params.truncatedHeadDays.toFixed(1)} 天`);
    if (params.truncatedTailDays > 0.05) parts.push(`后半段丢失约 ${params.truncatedTailDays.toFixed(1)} 天`);
    notes.push(
      `有效回测区间 ${params.effectiveDays.toFixed(1)} 天（请求 ${params.requestedDays.toFixed(0)} 天${
        parts.length > 0 ? `；高频锦鲤触达 HL 单段 10,000 笔上限，${parts.join('，')}，已截断至数据完整时段` : ''
      }），收益率按有效区间计算，不可直接按月折算。`,
    );
  }

  if (params.skippedNoCandleSignals > 0) {
    notes.push(`${params.skippedNoCandleSignals} 个开仓信号因币种缺少 K 线数据（无法模拟止损与估值）而跳过，绝不免止损成交。`);
  }
  if (params.decisionEngine === 'rule_engine') {
    notes.push('本次「带决策」一侧使用规则引擎（非模型）裁决，未调用 gemini-decision-2，结果不代表真实模型效果。');
  }
  if (params.notModelEvaluatedSignals > 0) {
    notes.push(`${params.notModelEvaluatedSignals} 个信号超出模型调用上限，未经模型评估，按盲跟 100% 执行，不计入模型效果。`);
  }
  if (params.modelErrorSkippedSignals > 0) {
    notes.push(`${params.modelErrorSkippedSignals} 个信号因模型不可用/报错，按用户限制保守跳过（未降级为规则层）。`);
  }
  return notes;
}

function assembleCopyBacktestResponse(params: {
  input: SimulateCopyPreviewInput;
  prep: PreparedSimulation;
  useDecisionModel: boolean;
  decisionEngine: CopyBacktestDecisionEngine;
  baseline: InternalSimRunResult;
  model: InternalSimRunResult | null;
}): CopyBacktestResponse {
  const { input, prep, useDecisionModel, decisionEngine, baseline, model } = params;
  const { whaleAddresses, riskPreference, signals } = prep;
  const p = resolveParams(input.params);
  const active = model ?? baseline;

  const inWindow = signals.filter(
    (s) => s.timeMs >= prep.simStartMs && s.timeMs + p.delaySec * 1000 <= prep.simEndMs,
  );
  const actualStartMs = inWindow[0]?.timeMs ?? null;
  const actualEndMs = inWindow[inWindow.length - 1]?.endTimeMs ?? null;
  const effectiveDays = round(Math.max(0, prep.simEndMs - prep.simStartMs) / DAY_MS, 2);
  const requestedDays = Math.max(0.01, (input.requestedEndMs - input.requestedStartMs) / DAY_MS);
  const truncatedHeadDays = round(Math.max(0, prep.simStartMs - input.requestedStartMs) / DAY_MS, 2);
  const truncatedTailDays = round(Math.max(0, input.requestedEndMs - prep.simEndMs) / DAY_MS, 2);
  const nowRef = input.nowMs ?? Date.now();
  const inSampleOverlap = input.requestedEndMs > nowRef - KOI_LOOKBACK_MS;
  const usedRealFunding = (input.fundingByCoin?.size ?? 0) > 0;
  const usedAssetLeverage = (input.assetMaxLeverageByCoin?.size ?? 0) > 0;

  let note: string;
  if (inWindow.length === 0) {
    note = '所选锦鲤组合在有效回测区间内无符合条件的永续成交记录，已展示参考 K 线。';
  } else if (input.hitHl10kLimit) {
    note = `组合内存在高频锦鲤，已触达 Hyperliquid 公开接口单段 10,000 笔历史上限，有效完整覆盖区间：${new Date(prep.simStartMs).toISOString().slice(0, 16)} ~ ${new Date(prep.simEndMs).toISOString().slice(0, 16)}（${effectiveDays} 天）。`;
  } else {
    note = `基于 ${whaleAddresses.length} 位锦鲤的 Hyperliquid 主网真实成交与已收盘 1h K 线按时点模拟（${effectiveDays} 天），同场对比${
      decisionEngine === 'gemini-decision-2'
        ? ` ${MODEL_NAME} `
        : decisionEngine === 'rule_engine'
          ? '规则引擎（非模型）'
          : '（未启用决策模型）'
    }与无模型盲跟。`;
  }

  return {
    whaleAddress: whaleAddresses[0]!,
    whaleAddresses,
    rangePreset: input.rangePreset,
    riskPreference,
    requestedStartMs: input.requestedStartMs,
    requestedEndMs: input.requestedEndMs,
    dataCoverage: {
      actualStartMs,
      actualEndMs,
      effectiveStartMs: prep.simStartMs,
      effectiveEndMs: prep.simEndMs,
      effectiveDays,
      truncatedHeadDays,
      truncatedTailDays,
      rawFillCount: input.rawFills.length,
      aggregatedSignalCount: inWindow.length,
      hitHl10kLimit: input.hitHl10kLimit,
      inSampleOverlap,
      selectionOverlap: inSampleOverlap,
      skippedNoCandleSignals: baseline.skippedNoCandleSignals,
      noPriceDataSignals: baseline.skippedNoCandleSignals,
      usedRealFundingHistory: usedRealFunding,
      note,
      realismNotes: buildRealismNotes({
        p,
        effectiveDays,
        requestedDays,
        truncatedHeadDays,
        truncatedTailDays,
        hitLimit: input.hitHl10kLimit,
        inSampleOverlap,
        usedRealFunding,
        usedAssetLeverage,
        decisionEngine,
        skippedNoCandleSignals: baseline.skippedNoCandleSignals,
        skippedNoCashSignals: active.skippedNoCashSignals,
        totalCandidateSignals: active.followedSignals + active.reducedSignals + active.skippedByModelSignals + active.skippedNoCashSignals,
        notModelEvaluatedSignals: model?.notModelEvaluatedSignals ?? 0,
        modelErrorSkippedSignals: model?.modelErrorSkippedSignals ?? 0,
      }),
    },
    params: {
      initialCapitalUsdc: p.initialCapital,
      copyMode: p.copyMode,
      fixedMarginUsdc: p.fixedMargin,
      proportionalRatio: p.proportionalRatio,
      maxLeverage: p.maxLeverage,
      stopLossPct: p.stopLossPct,
      takeProfitPct: p.takeProfitPct,
      dailyMaxLossPct: p.dailyMaxLossPct,
      delaySec: p.delaySec,
      takerFeeBps: p.takerFeeBps,
      builderFeeBps: p.builderFeeBps,
      slippageBps: p.slippageBps,
      fundingRatePer8hBps: p.fundingRatePer8hBps,
    },
    summary: {
      initialCapitalUsdc: round(p.initialCapital, 2),
      finalEquityUsdc: active.finalEquityUsdc,
      netPnlUsdc: active.netPnlUsdc,
      returnPct: active.returnPct,
      realizedPnlUsdc: active.realizedPnlUsdc,
      unrealizedPnlUsdc: active.unrealizedPnlUsdc,
      totalFeesUsdc: active.totalFeesUsdc,
      maxDrawdownPct: active.maxDrawdownPct,
      winRatePct: active.winRatePct,
      totalOperations: active.operations.length,
      closedTrades: active.closedTrades,
      winningTrades: active.winningTrades,
      losingTrades: active.losingTrades,
      stopLossCount: active.stopLossCount,
      takeProfitCount: active.takeProfitCount,
      liquidationCount: active.liquidationCount,
      skippedCount: active.skippedCount,
    },
    decisionEffect: {
      useDecisionModel,
      decisionEngine,
      blindFinalEquityUsdc: baseline.finalEquityUsdc,
      blindReturnPct: baseline.returnPct,
      blindMaxDrawdownPct: baseline.maxDrawdownPct,
      blindClosedTrades: baseline.closedTrades,
      modelFinalEquityUsdc: model?.finalEquityUsdc ?? null,
      modelReturnPct: model?.returnPct ?? null,
      modelMaxDrawdownPct: model?.maxDrawdownPct ?? null,
      modelClosedTrades: model?.closedTrades ?? null,
      returnDiffPct: model ? round(model.returnPct - baseline.returnPct, 2) : null,
      modelEvaluatedSignals: model?.modelEvaluatedSignals ?? 0,
      modelErrorSkippedSignals: model?.modelErrorSkippedSignals ?? 0,
      notModelEvaluatedSignals: model?.notModelEvaluatedSignals ?? 0,
      ruleEngineSignals: model?.ruleEngineSignals ?? 0,
      baselineFinalEquityUsdc: baseline.finalEquityUsdc,
      baselineNetPnlUsdc: baseline.netPnlUsdc,
      baselineReturnPct: baseline.returnPct,
      baselineMaxDrawdownPct: baseline.maxDrawdownPct,
      baselineWinRatePct: baseline.winRatePct,
      baselineProfitFactor: baseline.profitFactor,
      modelProfitFactor: model?.profitFactor ?? null,
      alphaPnlUsdc: round(active.netPnlUsdc - baseline.netPnlUsdc, 2),
      drawdownReductionPct: round(baseline.maxDrawdownPct - active.maxDrawdownPct, 2),
      followedSignals: active.followedSignals,
      reducedSignals: active.reducedSignals,
      skippedByModelSignals: active.skippedByModelSignals,
      geminiRealCallCount: model?.modelEvaluatedSignals ?? 0,
      ruleFallbackCount: model?.ruleEngineSignals ?? 0,
    },
    whaleContributions: active.whaleContributions,
    coins: active.coins,
    selectedCoin: active.selectedCoin,
    candleInterval: input.candleInterval,
    candles: (input.displayCandlesByCoin ?? input.candlesByCoin).get(active.selectedCoin) ?? [],
    equityCurve: active.equityCurve,
    baselineEquityCurve: baseline.equityCurve,
    operations: active.operations,
  };
}

/**
 * 纯函数多锦鲤组合跟单模拟回测（同时产出决策模型版本 vs 无模型盲跟基线对比）
 */
export function simulateCopyPreview(input: SimulateCopyPreviewInput): CopyBacktestResponse {
  const prep = prepareSimulation(input);
  const useDecisionModel = input.useDecisionModel !== false;
  const engine: Exclude<CopyBacktestDecisionEngine, 'none'> =
    input.decisionEngine ?? (input.precomputedDecisions ? 'gemini-decision-2' : 'rule_engine');
  const decisionEngine: CopyBacktestDecisionEngine = useDecisionModel ? engine : 'none';
  const decisionCache = new Map<string, CopyBacktestDecisionTrace>(input.precomputedDecisions);

  const baseline = executePortfolioSimulation(input, prep, false, engine, decisionCache);
  const model = useDecisionModel
    ? executePortfolioSimulation(input, prep, true, engine, decisionCache)
    : null;

  return assembleCopyBacktestResponse({
    input,
    prep,
    useDecisionModel,
    decisionEngine,
    baseline,
    model,
  });
}

/**
 * 异步多锦鲤组合跟单模拟回测（支持 V2 实时组合上下文决策回调 + 输出信号级盲跟/模型闭环归因映射）
 */
export async function simulateCopyPreviewAsync(
  input: SimulateCopyPreviewAsyncInput,
): Promise<SimulateCopyPreviewAsyncResult> {
  const prep = prepareSimulation(input);
  const useDecisionModel = input.useDecisionModel !== false;
  const engine: Exclude<CopyBacktestDecisionEngine, 'none'> =
    input.decisionEngine ??
    (input.decisionResolver || input.precomputedDecisions ? 'gemini-decision-2' : 'rule_engine');
  const decisionEngine: CopyBacktestDecisionEngine = useDecisionModel ? engine : 'none';
  const decisionCache = new Map<string, CopyBacktestDecisionTrace>(input.precomputedDecisions);

  const baselineRunner = createPortfolioSimEngine(input, prep, false, engine, decisionCache);
  const modelRunner = useDecisionModel
    ? createPortfolioSimEngine(input, prep, true, engine, decisionCache)
    : null;
  const inSampleOverlap = input.requestedEndMs > (input.nowMs ?? Date.now()) - KOI_LOOKBACK_MS;
  const buildLiveSummary = (currentTimeMs: number | null): CopyBacktestLiveSummary => {
    const refMs = currentTimeMs ?? prep.simStartMs;
    const blind = baselineRunner.getLiveStats(refMs);
    const model = modelRunner ? modelRunner.getLiveStats(refMs) : null;
    return {
      initialCapitalUsdc: round(resolveParams(input.params).initialCapital, 2),
      requestedStartMs: input.requestedStartMs,
      requestedEndMs: input.requestedEndMs,
      currentTimeMs,
      inSampleOverlap,
      useDecisionModel,
      blind,
      model,
      returnDiffPct: model ? round(model.returnPct - blind.returnPct, 2) : null,
      alphaPnlUsdc: model ? round(model.netPnlUsdc - blind.netPnlUsdc, 2) : null,
      drawdownReductionPct: model ? round(blind.maxDrawdownPct - model.maxDrawdownPct, 2) : null,
    };
  };

  const totalEvents = baselineRunner.events.length;
  const activeRunner = modelRunner ?? baselineRunner;
  let emittedOps = 0;
  let prevBaselineOps = baselineRunner.operations.length;
  let processed = 0;

  if (input.onProgress) {
    input.onProgress({
      processedEvents: 0,
      totalEvents,
      newOperations: [],
      liveSummary: buildLiveSummary(prep.simStartMs),
    });
  }

  for (const { index, execTimeMs } of baselineRunner.events) {
    if (input.signal?.aborted) throw new CopyBacktestCancelledError();
    if (input.waitIfPaused) await input.waitIfPaused();
    if (input.signal?.aborted) throw new CopyBacktestCancelledError();

    const basePrepared = baselineRunner.prepareEvent(index, execTimeMs);
    baselineRunner.applyPreparedEvent(basePrepared);

    let calledResolver = false;
    if (modelRunner) {
      const modelPrepared = modelRunner.prepareEvent(index, execTimeMs);
      let resolvedTrace: CopyBacktestDecisionTrace | null | undefined;
      if (
        modelPrepared.needsOpenOrAdd &&
        modelPrepared.hasCandles &&
        modelPrepared.portfolio &&
        input.decisionResolver
      ) {
        const action: 'open' | 'add' = modelPrepared.isAdd ? 'add' : 'open';
        calledResolver = true;
        resolvedTrace = await input.decisionResolver({
          signal: modelPrepared.ev,
          action,
          index: modelPrepared.index,
          decisionTimeMs: modelPrepared.ev.timeMs,
          portfolio: modelPrepared.portfolio,
          legacyContext: () => prep.contextForSync(modelPrepared.index),
        });
        decisionCache.set(modelPrepared.ev.signalKey, resolvedTrace);
        if (input.signal?.aborted) throw new CopyBacktestCancelledError();
      }
      modelRunner.applyPreparedEvent(modelPrepared, resolvedTrace);
    }

    processed += 1;
    const baselineOpsCount = baselineRunner.operations.length;
    if (
      input.onProgress &&
      (activeRunner.operations.length > emittedOps ||
        calledResolver ||
        baselineOpsCount !== prevBaselineOps ||
        processed === totalEvents ||
        processed % 20 === 0)
    ) {
      const newOperations = activeRunner.operations.slice(emittedOps);
      emittedOps = activeRunner.operations.length;
      prevBaselineOps = baselineOpsCount;
      input.onProgress({
        processedEvents: processed,
        totalEvents,
        newOperations,
        liveSummary: buildLiveSummary(execTimeMs),
      });
    }
  }

  const baseline = baselineRunner.finalize();
  const model = modelRunner ? modelRunner.finalize() : null;

  const response = assembleCopyBacktestResponse({
    input,
    prep,
    useDecisionModel,
    decisionEngine,
    baseline,
    model,
  });

  return {
    response,
    blindSignalOutcomes: baseline.signalOutcomes,
    modelSignalOutcomes: model?.signalOutcomes ?? new Map(),
  };
}

/**
 * 通过 @echelonfi/decision-core 对开/加仓信号逐个调用 gemini-decision-2（无延迟预算，仅 60s 防挂死兜底）。
 * 报错/无 key/解析失败一律按用户限制保守跳过，绝不降级为规则引擎。
 */
export async function evaluateSignalsWithDecisionCore(params: {
  decisionsApi: DecisionsApi | null;
  redactApiKey?: string | null;
  contexts: readonly CopyBacktestDecisionContext[];
  riskPreference: CopyBacktestRiskPreference;
  maxCalls: number | undefined;
  hangGuardMs?: number;
  signal?: AbortSignal;
  waitIfPaused?: () => Promise<void>;
}): Promise<Map<string, CopyBacktestDecisionTrace>> {
  const map = new Map<string, CopyBacktestDecisionTrace>();
  const eligible: CopyBacktestDecisionContext[] = [];

  for (const ctx of params.contexts) {
    const hardRule = evaluateRules(ctx.features, { riskPreference: params.riskPreference });
    if (hardRule.hardVeto) {
      map.set(ctx.signal.signalKey, {
        signalKey: ctx.signal.signalKey,
        modelSource: 'rule_engine',
        decisionTimeMs: ctx.decisionTimeMs,
        latencyMs: 0,
        decisionAction: 'skip',
        allocatedRatio: 0,
        followProbability: 0,
        riskLevel: 5,
        marketRegime: ctx.features.market.regime,
        promptInput: ctx.promptInput,
        features: ctx.features,
        modelFeedback: {
          source: 'hard_veto',
          vetoReasons: hardRule.vetoReasons,
          assetClass: classifyAssetClass(ctx.features.signal.coin),
        },
        summaryText: `硬风控否决（用户/系统限制）：${hardRule.vetoReasons.join('；')} → 拦截跳过 (0%)`,
      });
    } else {
      eligible.push(ctx);
    }
  }

  const cap = Math.min(GEMINI_HARD_MAX_CALLS, params.maxCalls ?? Number.POSITIVE_INFINITY);
  const toEvaluate = eligible.slice(0, Math.max(0, cap));
  for (const ctx of eligible.slice(toEvaluate.length)) {
    map.set(
      ctx.signal.signalKey,
      buildNonModelTrace(
        ctx,
        'not_evaluated',
        params.maxCalls !== undefined && params.maxCalls < GEMINI_HARD_MAX_CALLS
          ? `超出本次 maxGeminiCalls=${params.maxCalls} 上限`
          : `超出单次回测 ${GEMINI_HARD_MAX_CALLS} 次模型调用硬上限`,
      ),
    );
  }
  if (toEvaluate.length === 0) return map;

  let cursor = 0;
  const worker = async () => {
    while (cursor < toEvaluate.length) {
      if (params.signal?.aborted) throw new CopyBacktestCancelledError();
      if (params.waitIfPaused) await params.waitIfPaused();
      if (params.signal?.aborted) throw new CopyBacktestCancelledError();
      const ctx = toEvaluate[cursor++];
      if (!ctx) continue;
      const hardRule = { hardVeto: false, vetoReasons: [] as string[] };
      const verdict = await evaluateWithModel(
        params.decisionsApi,
        { input: ctx.promptRaw },
        params.riskPreference,
        { hangGuardMs: params.hangGuardMs, redactApiKey: params.redactApiKey },
      );
      const combined = combineDecision(hardRule, verdict, params.riskPreference);

      if (!isModelUsable(verdict)) {
        map.set(
          ctx.signal.signalKey,
          buildNonModelTrace(ctx, 'model_error', verdict.errorMessage ?? '模型不可用，按用户限制保守跳过'),
        );
        continue;
      }

      map.set(ctx.signal.signalKey, {
        signalKey: ctx.signal.signalKey,
        modelSource: 'gemini-decision-2',
        decisionTimeMs: ctx.decisionTimeMs,
        latencyMs: verdict.latencyMs,
        decisionAction: combined.action,
        allocatedRatio: combined.sizeMultiplier,
        followProbability: round(verdict.followProbability!, 4),
        riskLevel: verdict.riskScore1To5 ?? 3,
        marketRegime: verdict.marketRegime ?? ctx.features.market.regime,
        promptInput: ctx.promptInput,
        features: ctx.features,
        modelFeedback: {
          answers: verdict.rawAnswers,
          basis: combined.basis,
          probThreshold: combined.threshold,
        },
        summaryText: `${MODEL_NAME} 裁决：跟随概率 ${(verdict.followProbability! * 100).toFixed(1)}%（门槛 ${(combined.threshold * 100).toFixed(0)}%），风险 L${verdict.riskScore1To5 ?? 3}，建议 ${(verdict.suggestedSizeMultiplier! * 100).toFixed(0)}% → ${
          combined.action === 'skip'
            ? '拦截跳过 (0%)'
            : `分配 ${(combined.sizeMultiplier * 100).toFixed(0)}% 仓位`
        }`,
      });
    }
  };

  await Promise.all(Array.from({ length: Math.min(GEMINI_CONCURRENCY, toEvaluate.length) }, () => worker()));
  return map;
}

// 简单 LRU 短期内存缓存
interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const fillsSegmentCache = new Map<string, CacheEntry<{ fills: RawSimFill[]; hitLimit: boolean }>>();
const candleCache = new Map<string, CacheEntry<CopyBacktestCandle[]>>();
const fundingCache = new Map<string, CacheEntry<PitFunding[]>>();
let assetLeverageCache: CacheEntry<Map<string, number>> | null = null;

function getCached<T>(map: Map<string, CacheEntry<T>>, key: string): T | null {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function setCached<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
  if (map.size >= CACHE_MAX_ENTRIES) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

function normalizeCandles(raw: CandleSnapshotResponse): CopyBacktestCandle[] {
  const bySec = new Map<number, CopyBacktestCandle>();
  for (const c of raw) {
    const time = Math.floor(Number(c.t) / 1000);
    const open = Number(c.o);
    const high = Number(c.h);
    const low = Number(c.l);
    const close = Number(c.c);
    const volume = Number(c.v ?? 0);
    if (
      !Number.isFinite(time) ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      close <= 0
    ) {
      continue;
    }
    bySec.set(time, { time, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  return [...bySec.values()].sort((a, b) => a.time - b.time);
}

async function fetchCandlesSafely(
  reader: HlInfoReader,
  coin: string,
  interval: CopyBacktestCandleInterval,
  startTimeMs: number,
  endTimeMs: number,
): Promise<CopyBacktestCandle[]> {
  const cacheKey = `${coin}:${interval}:${Math.floor(startTimeMs / 3_600_000)}:${Math.floor(endTimeMs / 3_600_000)}`;
  const cached = getCached(candleCache, cacheKey);
  if (cached) return cached;

  const intervalMs = INTERVAL_SECONDS[interval] * 1000;
  const maxBarsPerReq = 4_500;
  const totalBars = Math.ceil((endTimeMs - startTimeMs) / intervalMs);
  const sliceCount = Math.min(6, Math.max(1, Math.ceil(totalBars / maxBarsPerReq)));
  const sliceSpanMs = Math.ceil((endTimeMs - startTimeMs) / sliceCount);

  const merged = new Map<number, CandleSnapshotResponse[number]>();
  try {
    let cursor = startTimeMs;
    for (let i = 0; i < sliceCount && cursor < endTimeMs; i += 1) {
      const sliceEnd = i === sliceCount - 1 ? endTimeMs : Math.min(cursor + sliceSpanMs, endTimeMs);
      const batch = await reader.getCandleSnapshot({ coin, interval, startTime: cursor, endTime: sliceEnd });
      for (const item of batch) merged.set(item.t, item);
      cursor = sliceEnd;
      if (i < sliceCount - 1) await new Promise((r) => setTimeout(r, 120));
    }
    const normalized = normalizeCandles([...merged.values()]);
    setCached(candleCache, cacheKey, normalized);
    return normalized;
  } catch {
    return [];
  }
}

async function fetchFundingSafely(
  fetcher: FundingHistoryFetcher,
  coin: string,
  startTimeMs: number,
  endTimeMs: number,
): Promise<PitFunding[]> {
  const cacheKey = `${coin}:${Math.floor(startTimeMs / 3_600_000)}:${Math.floor(endTimeMs / 3_600_000)}`;
  const cached = getCached(fundingCache, cacheKey);
  if (cached) return cached;
  try {
    const rows = await fetcher(coin, startTimeMs, endTimeMs);
    const normalized = rows
      .filter((r) => Number.isFinite(r.timeMs) && Number.isFinite(r.rate))
      .sort((a, b) => a.timeMs - b.timeMs);
    setCached(fundingCache, cacheKey, normalized);
    return normalized;
  } catch {
    return [];
  }
}

async function fetchAssetMaxLeverageSafely(reader: HlInfoReader): Promise<Map<string, number>> {
  if (assetLeverageCache && assetLeverageCache.expiresAt > Date.now()) {
    return assetLeverageCache.value;
  }
  const map = new Map<string, number>();
  try {
    if (typeof reader.getMetaAndAssetCtxs === 'function') {
      const [meta] = await reader.getMetaAndAssetCtxs();
      for (const item of meta?.universe ?? []) {
        const lev = Number(item.maxLeverage);
        if (item.name && Number.isFinite(lev) && lev >= 1) {
          map.set(item.name, lev);
          map.set(item.name.toUpperCase(), lev);
        }
      }
      if (map.size > 0) {
        assetLeverageCache = { value: map, expiresAt: Date.now() + CACHE_TTL_MS };
      }
    }
  } catch {
    // 离线回放或上游异常时平滑降级为默认维持保证金率
  }
  return map;
}

function mapRawFills(fills: UserFillsResponse, whaleAddress: `0x${string}`): RawSimFill[] {
  return fills
    .map((f) => {
      const startPosition = Number(f.startPosition);
      return {
        whaleAddress,
        coin: String(f.coin ?? ''),
        side: (f.side === 'B' ? 'B' : 'A') as 'B' | 'A',
        px: Number(f.px),
        sz: Number(f.sz),
        timeMs: Number(f.time),
        tid: Number(f.tid),
        feeUsdc: Number(f.fee ?? 0),
        closedPnl: Number(f.closedPnl ?? 0),
        ...(f.startPosition !== undefined && Number.isFinite(startPosition) ? { startPosition } : {}),
      };
    })
    .filter((f) => f.coin && Number.isFinite(f.px) && Number.isFinite(f.sz) && f.px > 0 && f.sz > 0);
}

async function fetchFillSegment(
  reader: HlInfoReader,
  addr: `0x${string}`,
  startTimeMs: number,
  endTimeMs: number,
): Promise<{ fills: RawSimFill[]; hitLimit: boolean }> {
  const cacheKey = `${addr}:${Math.floor(startTimeMs / 3_600_000)}:${Math.floor(endTimeMs / 3_600_000)}`;
  const cached = getCached(fillsSegmentCache, cacheKey);
  if (cached) return cached;
  const rawResp = await reader.getUserFillsPaginated({
    user: addr,
    startTime: startTimeMs,
    endTime: endTimeMs,
    aggregateByTime: true,
    maxFills: HL_MAX_FILLS,
  });
  const entry = { fills: mapRawFills(rawResp, addr), hitLimit: rawResp.length >= HL_MAX_FILLS };
  setCached(fillsSegmentCache, cacheKey, entry);
  return entry;
}

/**
 * 拉取多位锦鲤的 Hyperliquid 主网真实历史成交、1h K 线与可选历史资金费，
 * 支持优先走本地 ClickHouse (echelon_research_ro) 高速加载并在无本地数据时平滑回退在线 HL REST，
 * 并通过 @echelonfi/decision-core 执行多锦鲤组合 + 决策模型效果模拟回测。
 */
export async function runCopyPreviewBacktest(params: {
  reader?: HlInfoReader;
  request: CopyBacktestRequest;
  geminiApiKey?: string | null;
  /** 可选：注入 mock DecisionsApi（单测用；缺省由 geminiApiKey 构造） */
  decisionsApi?: DecisionsApi | null;
  /** 可选：拉取真实历史资金费率 fundingHistory（routes.ts 传入，离线回放缺省平滑回退） */
  fundingFetcher?: FundingHistoryFetcher;
  /** 可选：本地 ClickHouse 高速数据加载器（useLocalClickHouse=true 时优先使用，无数据回退 HL REST） */
  chDatasetLoader?: ChDatasetLoader | null;
  /** 可选：已预加载的本地数据集（避免重复查 CH） */
  preloadedLocalDataset?: LocalClickHouseDataset | null;
  /** 可选：V2 异步决策解析器（传入时切换至 simulateCopyPreviewAsync 支持实时组合状态与 1.25x） */
  decisionResolver?: AsyncDecisionResolver;
  /** 可选：取消信号 */
  signal?: AbortSignal;
  /** 可选：暂停闸门 */
  waitIfPaused?: () => Promise<void>;
  /** 可选：逐事件进度回调 */
  onProgress?: (event: CopyBacktestSimProgress) => void;
}): Promise<CopyBacktestResponse> {
  const rawList =
    params.request.whaleAddresses && params.request.whaleAddresses.length > 0
      ? params.request.whaleAddresses
      : params.request.whaleAddress
        ? [params.request.whaleAddress]
        : [];
  const whaleAddresses = Array.from(new Set(rawList.map((a) => a.toLowerCase() as `0x${string}`))).slice(0, 8);
  if (whaleAddresses.length === 0) {
    throw new Error('请至少选择 1 位锦鲤地址');
  }

  const { startTimeMs, endTimeMs } = resolveBacktestTimeRange({
    rangePreset: params.request.rangePreset,
    startTimeMs: params.request.startTimeMs,
    endTimeMs: params.request.endTimeMs,
  });
  const candleInterval =
    params.request.candleInterval ?? resolveDefaultCandleInterval(endTimeMs - startTimeMs);
  const warmupStartMs = startTimeMs - KOI_LOOKBACK_MS;
  const requestedCoinRaw = params.request.coin?.trim();

  // 优先尝试本地 ClickHouse 高速加载（摆脱 HL REST 延迟与 429；无数据时平滑回退在线路径）
  let localDataset: LocalClickHouseDataset | null = params.preloadedLocalDataset ?? null;
  if (!localDataset && params.request.useLocalClickHouse && params.chDatasetLoader) {
    try {
      const loaded = await params.chDatasetLoader.loadDataset({
        whaleAddresses,
        startTimeMs,
        endTimeMs,
        extraCoins: requestedCoinRaw ? [requestedCoinRaw] : undefined,
      });
      if (loaded.hasLocalData) {
        localDataset = loaded;
      }
    } catch {
      // 本地 CH 不可用时平滑回退在线 HL REST
      localDataset = null;
    }
  }

  const allRawFills: RawSimFill[] = [];
  const whaleDataStartMs = new Map<string, number>();
  const whaleHitLimit = new Map<string, boolean>();
  let anyHitLimit = false;
  let simStartMs = startTimeMs;
  let simEndMs = endTimeMs;
  const candlesByCoin = new Map<string, CopyBacktestCandle[]>();
  const fundingByCoin = new Map<string, PitFunding[]>();
  let assetMaxLeverageByCoin = new Map<string, number>();
  let rankedCoins: string[] = [];

  if (localDataset && localDataset.hasLocalData) {
    allRawFills.push(...localDataset.rawFills);
    simStartMs = localDataset.simStartMs;
    simEndMs = localDataset.simEndMs;
    for (const [k, v] of localDataset.whaleDataStartMs.entries()) whaleDataStartMs.set(k, v);
    for (const [k, v] of localDataset.whaleHitLimit.entries()) {
      whaleHitLimit.set(k, v);
      if (v) anyHitLimit = true;
    }
    for (const [coin, bars] of localDataset.candles1hForSim.entries()) {
      candlesByCoin.set(coin, bars);
    }
    for (const [coin, rows] of localDataset.fundingByCoin.entries()) {
      fundingByCoin.set(coin, rows);
    }
    assetMaxLeverageByCoin = localDataset.assetMaxLeverageByCoin;

    const coinCounts = new Map<string, number>();
    for (const f of allRawFills) {
      if (f.coin.startsWith('@') || f.timeMs < simStartMs || f.timeMs > simEndMs) continue;
      coinCounts.set(f.coin, (coinCounts.get(f.coin) ?? 0) + 1);
    }
    rankedCoins = [...coinCounts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  } else {
    const reader = readerOrThrow(params.reader);
    // 分两段拉取（避免热身期打爆正向 10k 分页导致回测期成交归零）：
    // 1) 回测期 [startTimeMs, endTimeMs]；2) 热身期 [startTimeMs - 30d, startTimeMs - 1]（仅用于按时点画像）
    for (let i = 0; i < whaleAddresses.length; i += 2) {
      const slice = whaleAddresses.slice(i, i + 2);
      await Promise.all(
        slice.map(async (addr) => {
          const btSeg = await fetchFillSegment(reader, addr, startTimeMs, endTimeMs);
          const firstBt = btSeg.fills[0]?.timeMs;
          const lastBt = btSeg.fills[btSeg.fills.length - 1]?.timeMs;
          // 若回测期已触顶且首笔成交远晚于 startTimeMs（说明已被 HL 滚动 10k 窗口裁头），热身期必为空，跳过请求
          const headClippedByHl = Boolean(
            btSeg.hitLimit && firstBt !== undefined && firstBt > startTimeMs + 6 * HOUR_MS,
          );
          const wuSeg = headClippedByHl
            ? { fills: [] as RawSimFill[], hitLimit: false }
            : await fetchFillSegment(reader, addr, warmupStartMs, startTimeMs - 1).catch(() => ({
                fills: [] as RawSimFill[],
                hitLimit: false,
              }));

          const byTid = new Map<number, RawSimFill>();
          for (const f of wuSeg.fills) byTid.set(f.tid, f);
          for (const f of btSeg.fills) byTid.set(f.tid, f);
          const merged = [...byTid.values()].sort((a, b) => a.timeMs - b.timeMs || a.tid - b.tid);
          allRawFills.push(...merged);

          whaleHitLimit.set(addr, btSeg.hitLimit);
          if (btSeg.hitLimit) {
            anyHitLimit = true;
            if (firstBt !== undefined && lastBt !== undefined) {
              // 截尾（正向分页扫满 10k 停在中间，丢失后半段平仓）：收紧 simEndMs 到最后可得成交
              if (endTimeMs - lastBt > 60_000) {
                simEndMs = Math.min(simEndMs, lastBt);
              }
              // 截头（HL 全局只留最近 10k）：收紧 simStartMs 到首笔可得成交
              if (headClippedByHl && endTimeMs - lastBt <= 6 * HOUR_MS) {
                simStartMs = Math.max(simStartMs, firstBt);
              }
            }
          }
          whaleDataStartMs.set(
            addr,
            !wuSeg.hitLimit && !headClippedByHl ? warmupStartMs : (merged[0]?.timeMs ?? startTimeMs),
          );
        }),
      );
    }
    allRawFills.sort((a, b) => a.timeMs - b.timeMs || a.tid - b.tid);
    if (simEndMs <= simStartMs) {
      simStartMs = startTimeMs;
      simEndMs = Math.max(simStartMs + 60_000, simEndMs);
    }

    // 统计有效回测期内所有出现过的永续币种（放宽上限覆盖全部交易币种，不漏掉 ETH/HIP-3）
    const coinCounts = new Map<string, number>();
    for (const f of allRawFills) {
      if (f.coin.startsWith('@') || f.timeMs < simStartMs || f.timeMs > simEndMs) continue;
      coinCounts.set(f.coin, (coinCounts.get(f.coin) ?? 0) + 1);
    }
    rankedCoins = [...coinCounts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
    const targetCoins: string[] = [];
    if (requestedCoinRaw && !requestedCoinRaw.startsWith('@')) {
      const matched = rankedCoins.find((c) => c.toUpperCase() === requestedCoinRaw.toUpperCase());
      targetCoins.push(matched ?? requestedCoinRaw);
    }
    for (const c of rankedCoins) {
      if (targetCoins.length >= MAX_CANDLE_COINS) break;
      if (!targetCoins.includes(c)) targetCoins.push(c);
    }
    if (targetCoins.length === 0) targetCoins.push('BTC');

    // 1h K 线从 simStartMs - 30h 拉满到 simEndMs（保证特征热身与持仓期末估值完整）
    const simIntervalMs = INTERVAL_SECONDS[SIM_CANDLE_INTERVAL] * 1000;
    const candleStartMs = simStartMs - FEATURE_WARMUP_BARS * simIntervalMs;

    assetMaxLeverageByCoin = await fetchAssetMaxLeverageSafely(reader);

    for (let i = 0; i < targetCoins.length; i += 3) {
      const slice = targetCoins.slice(i, i + 3);
      const results = await Promise.all(
        slice.map(async (coin) => {
          const [candles, funding] = await Promise.all([
            fetchCandlesSafely(reader, coin, SIM_CANDLE_INTERVAL, candleStartMs, simEndMs),
            params.fundingFetcher
              ? fetchFundingSafely(params.fundingFetcher, coin, simStartMs - 8 * HOUR_MS, simEndMs)
              : Promise.resolve([] as PitFunding[]),
          ]);
          return [coin, candles, funding] as const;
        }),
      );
      for (const [coin, candles, funding] of results) {
        if (candles.length > 0) candlesByCoin.set(coin, candles);
        if (funding.length > 0) fundingByCoin.set(coin, funding);
      }
      if (i + 3 < targetCoins.length) await new Promise((r) => setTimeout(r, 80));
    }
  }

  const riskPreference: CopyBacktestRiskPreference = params.request.riskPreference ?? 'balanced';
  const useDecisionModel = params.request.useDecisionModel !== false;
  const useRealGemini = params.request.useRealGemini !== false;
  const decisionEngine: Exclude<CopyBacktestDecisionEngine, 'none'> = useRealGemini
    ? 'gemini-decision-2'
    : 'rule_engine';

  const simInputBase: SimulateCopyPreviewInput = {
    whaleAddress: whaleAddresses[0]!,
    whaleAddresses,
    rangePreset: params.request.rangePreset,
    riskPreference,
    useDecisionModel,
    decisionEngine,
    requestedStartMs: startTimeMs,
    requestedEndMs: endTimeMs,
    simStartMs,
    simEndMs,
    whaleDataStartMs,
    whaleHitLimit,
    rawFills: allRawFills,
    hitHl10kLimit: anyHitLimit,
    candlesByCoin,
    candleInterval,
    fundingByCoin: fundingByCoin.size > 0 ? fundingByCoin : undefined,
    assetMaxLeverageByCoin: assetMaxLeverageByCoin.size > 0 ? assetMaxLeverageByCoin : undefined,
    selectedCoin: requestedCoinRaw,
    params: {
      initialCapitalUsdc: params.request.initialCapitalUsdc ?? 100,
      copyMode: params.request.copyMode ?? 'fixed_amount',
      fixedMarginUsdc: params.request.fixedMarginUsdc ?? 20,
      proportionalRatio: params.request.proportionalRatio ?? 1,
      maxLeverage: params.request.maxLeverage ?? 5,
      stopLossPct: params.request.stopLossPct ?? 0.08,
      takeProfitPct: params.request.takeProfitPct ?? null,
      dailyMaxLossPct: params.request.dailyMaxLossPct ?? 0.1,
      delaySec: params.request.delaySec ?? 15,
      ...(params.request.maxSingleMarginRatio !== undefined
        ? { maxSingleMarginRatio: params.request.maxSingleMarginRatio }
        : {}),
      ...(params.request.userMaxAllowedMultiplier !== undefined
        ? { userMaxAllowedMultiplier: params.request.userMaxAllowedMultiplier }
        : {}),
    },
  };

  let precomputedDecisions: Map<string, CopyBacktestDecisionTrace> | undefined;
  if (useDecisionModel && useRealGemini && !params.decisionResolver) {
    const prep = prepareSimulation(simInputBase);
    const p = resolveParams(simInputBase.params);
    const candidateIndices = listDecisionCandidates(prep, candlesByCoin, p.delaySec);
    const contexts: CopyBacktestDecisionContext[] = [];
    for (const idx of candidateIndices) {
      contexts.push(await prep.contextForAsync(idx));
    }
    const api =
      params.decisionsApi !== undefined
        ? params.decisionsApi
        : createDecisionsApi(params.geminiApiKey ?? null);
    precomputedDecisions = await evaluateSignalsWithDecisionCore({
      decisionsApi: api,
      redactApiKey: params.geminiApiKey,
      contexts,
      riskPreference,
      maxCalls: params.request.maxGeminiCalls,
      signal: params.signal,
      waitIfPaused: params.waitIfPaused,
    });
  }

  // 展示用 K 线：仅在非 1h 周期时单独拉取展示币种（绝不影响模拟与决策）
  let displayCandlesByCoin: Map<string, CopyBacktestCandle[]> | undefined;
  if (candleInterval !== SIM_CANDLE_INTERVAL) {
    displayCandlesByCoin = new Map();
    const displayCoin =
      findDisplayCoinKey(requestedCoinRaw, candlesByCoin) ??
      rankedCoins.find((c) => candlesByCoin.has(c)) ??
      [...candlesByCoin.keys()][0];
    if (displayCoin) {
      if (
        localDataset &&
        (candleInterval === '15m' || candleInterval === '4h') &&
        localDataset.candlesByInterval[candleInterval].has(displayCoin)
      ) {
        const localBars = localDataset.candlesByInterval[candleInterval]
          .get(displayCoin)!
          .filter((b) => b.openMs >= simStartMs && b.openMs <= simEndMs)
          .map((b) => ({
            time: Math.floor(b.openMs / 1000),
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
          }));
        if (localBars.length > 0) displayCandlesByCoin.set(displayCoin, localBars);
      } else if (
        localDataset &&
        candleInterval === '1d' &&
        localDataset.candlesByInterval['4h'].has(displayCoin)
      ) {
        // 日线由本地 4h K 线按 UTC 日聚合，避免为展示单独在线拉取
        const byDay = new Map<number, CopyBacktestCandle>();
        for (const b of localDataset.candlesByInterval['4h'].get(displayCoin)!) {
          if (b.openMs < simStartMs - DAY_MS || b.openMs > simEndMs) continue;
          const dayStartSec = Math.floor(b.openMs / DAY_MS) * (DAY_MS / 1000);
          const cur = byDay.get(dayStartSec);
          if (!cur) {
            byDay.set(dayStartSec, { time: dayStartSec, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });
          } else {
            cur.high = Math.max(cur.high, b.high);
            cur.low = Math.min(cur.low, b.low);
            cur.close = b.close;
            cur.volume += b.volume;
          }
        }
        const dayBars = [...byDay.values()].sort((a, b) => a.time - b.time);
        if (dayBars.length > 0) displayCandlesByCoin.set(displayCoin, dayBars);
      } else if (params.reader) {
        const dc = await fetchCandlesSafely(params.reader, displayCoin, candleInterval, simStartMs, simEndMs);
        if (dc.length > 0) displayCandlesByCoin.set(displayCoin, dc);
      }
    }
    for (const coin of candlesByCoin.keys()) {
      if (!displayCandlesByCoin.has(coin)) displayCandlesByCoin.set(coin, []);
    }
  }

  const finalSelectedCoin =
    requestedCoinRaw ??
    (displayCandlesByCoin
      ? [...displayCandlesByCoin.entries()].find(([, v]) => v.length > 0)?.[0]
      : undefined);

  if (params.decisionResolver || params.onProgress || params.signal || params.waitIfPaused) {
    const asyncRes = await simulateCopyPreviewAsync({
      ...simInputBase,
      selectedCoin: finalSelectedCoin,
      displayCandlesByCoin,
      precomputedDecisions,
      decisionResolver: params.decisionResolver,
      signal: params.signal,
      waitIfPaused: params.waitIfPaused,
      onProgress: params.onProgress,
    });
    return asyncRes.response;
  }

  return simulateCopyPreview({
    ...simInputBase,
    selectedCoin: finalSelectedCoin,
    displayCandlesByCoin,
    precomputedDecisions,
  });
}

function readerOrThrow(reader: HlInfoReader | undefined): HlInfoReader {
  if (!reader) throw new Error('缺少 HlInfoReader 实例');
  return reader;
}
