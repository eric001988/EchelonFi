import { createHlClients } from '@echelonfi/hl-sdk';
import type { KoiRiskProfile, NetworkMode, WhaleTier } from '@echelonfi/contracts';
import type { UserFillsResponse } from '@nktkas/hyperliquid/api/info';
import { getAddress } from 'viem';

export type FreqLabel = '超低频波段' | '低频波段' | '中频日内' | '高频交易';

export interface WhaleTradingProfile {
  tradesPerDay: number;
  freqLabel: FreqLabel;
  winRate: number | null;
  profitFactor: number | null;
  payoffRatio: number | null;
  maxDrawdown: number | null;
  avgLeverage: number | null;
  closedTradeCount: number;
  sampleFillCount: number;
  hit2kCap: boolean;
  /** 最近一笔永续成交时间（窗口内无成交为 null） */
  lastTradeTimeMs: number | null;
  /** 近 7 天成交笔数（按 5s 聚合同单后统计） */
  recentTrades7d: number;
  /** 窗口内是否无亏损平仓样本（true 时盈亏比不可算） */
  noLossSample: boolean;
  /** 风险风格标签（保守 / 均衡 / 激进） */
  riskProfile: KoiRiskProfile;
  /** 风险风格判定依据说明 */
  riskProfileReason: string;
  analyzedAt: string;
}

/** 活跃锦鲤判定阈值 */
export interface WhaleActivityRules {
  /** 最近一笔成交距今最大天数 */
  maxIdleDays: number;
  /** 近 30 天最少平仓样本数 */
  minClosedTrades: number;
  /** 平仓样本不足时，最低日均操作频率（次/天） */
  minTradesPerDay: number;
  /** 近 7 天最少交易笔数（低于该阈值视为不够活跃，难以稳定跟单） */
  minRecentTrades7d: number;
}

export const DEFAULT_ACTIVITY_RULES: WhaleActivityRules = {
  maxIdleDays: 7,
  minClosedTrades: 5,
  minTradesPerDay: 0.2,
  minRecentTrades7d: 20,
};

export interface WhaleActivityFacts {
  /** 是否已计算过交易画像 */
  profiled: boolean;
  lastTradeTimeMs: number | null;
  closedTradeCount: number | null;
  tradesPerDay: number | null;
  recentTrades7d?: number | null;
}

const AGGREGATE_GAP_MS = 5_000;
const CLOSE_BATCH_MERGE_GAP_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_DAYS = 30;
const RECENT_WINDOW_DAYS = 7;
const MAX_RATIO_CAP = 98.99;

const RISK_PROFILE_LABEL: Record<KoiRiskProfile, string> = {
  conservative: '保守',
  balanced: '均衡',
  aggressive: '激进',
};

/** 确定性风险风格分类纯函数（保守 / 均衡 / 激进），附带可解释中文判定依据 */
export function classifyKoiRiskProfile(input: {
  avgLeverage: number | null;
  mtmMaxDrawdown?: number | null;
  maxDrawdown?: number | null;
  tradesPerDay?: number | null;
  styleTag?: string | null;
  softWarnings?: readonly string[] | null;
}): { riskProfile: KoiRiskProfile; riskProfileReason: string } {
  const mdd = input.mtmMaxDrawdown ?? input.maxDrawdown ?? null;
  const lev = input.avgLeverage;
  const tpd = input.tradesPerDay ?? null;

  let riskScore = 0;
  if (lev !== null && Number.isFinite(lev)) {
    if (lev >= 10) riskScore += 45;
    else if (lev >= 5) riskScore += 28;
    else if (lev >= 3) riskScore += 15;
    else if (lev > 0) riskScore += 5;
  }
  if (mdd !== null && Number.isFinite(mdd)) {
    if (mdd >= 0.2) riskScore += 35;
    else if (mdd >= 0.1) riskScore += 20;
    else if (mdd >= 0.05) riskScore += 10;
  }
  if (tpd !== null && Number.isFinite(tpd)) {
    if (tpd > 30) riskScore += 30;
    else if (tpd > 10) riskScore += 18;
    else if (tpd > 3) riskScore += 8;
  }
  if (input.styleTag === 'breakout_momentum' || input.styleTag === 'high_roi_alpha') {
    riskScore += 10;
  } else if (input.styleTag === 'trend_swing' || input.styleTag === 'steady_leaderboard') {
    riskScore -= 5;
  }
  const warningHits = (input.softWarnings ?? []).filter((w) =>
    /martingale|leverage|tail|floating|loss/i.test(w),
  ).length;
  riskScore += Math.min(24, warningHits * 12);

  let riskProfile: KoiRiskProfile = 'balanced';
  if (
    riskScore >= 45 ||
    (lev !== null && lev >= 10) ||
    (mdd !== null && mdd >= 0.22) ||
    (tpd !== null && tpd > 50)
  ) {
    riskProfile = 'aggressive';
  } else if (
    riskScore <= 22 &&
    (lev === null || lev <= 3) &&
    (mdd === null || mdd <= 0.1) &&
    (tpd === null || tpd <= 8)
  ) {
    riskProfile = 'conservative';
  }

  const parts: string[] = [];
  if (lev !== null && Number.isFinite(lev)) parts.push(`均杠杆 ${lev.toFixed(1)}x`);
  if (mdd !== null && Number.isFinite(mdd)) parts.push(`回撤 ${(mdd * 100).toFixed(1)}%`);
  if (tpd !== null && Number.isFinite(tpd)) parts.push(`${tpd.toFixed(1)}次/天`);
  if (warningHits > 0) parts.push(`风险告警 ${warningHits} 项`);
  const summary = parts.length > 0 ? parts.join(' · ') : '暂无完整风险指标';
  return {
    riskProfile,
    riskProfileReason: `${summary} → ${RISK_PROFILE_LABEL[riskProfile]}`,
  };
}

/**
 * 纯函数：判定锦鲤是否活跃。需同时满足「最近成交距今 ≤ maxIdleDays」、
 * 「近 7 天成交笔数 ≥ minRecentTrades7d」与「近 30 天平仓样本 ≥ minClosedTrades 或 日均操作 ≥ minTradesPerDay」。
 * 仓储层 SQL 筛选（WhaleRadarRepository.buildActiveSql）与此处口径保持一致。
 */
export function evaluateWhaleActivity(
  facts: WhaleActivityFacts,
  rules: WhaleActivityRules,
  nowMs: number,
): { isActive: boolean; inactiveReason: string | null } {
  if (!facts.profiled) return { isActive: false, inactiveReason: '尚未计算交易画像' };
  if (facts.lastTradeTimeMs === null) return { isActive: false, inactiveReason: '近 30 天无成交' };
  const idleMs = nowMs - facts.lastTradeTimeMs;
  if (idleMs > rules.maxIdleDays * DAY_MS) {
    const idleDays = Math.floor(idleMs / DAY_MS);
    const reason =
      idleDays > rules.maxIdleDays
        ? `已 ${idleDays} 天未交易`
        : `已超 ${rules.maxIdleDays} 天未交易`;
    return { isActive: false, inactiveReason: reason };
  }
  const recent7d = facts.recentTrades7d ?? 0;
  if (rules.minRecentTrades7d > 0 && recent7d < rules.minRecentTrades7d) {
    return {
      isActive: false,
      inactiveReason: `近 7 天仅 ${recent7d} 笔（需 ≥ ${rules.minRecentTrades7d} 笔）`,
    };
  }
  const closed = facts.closedTradeCount ?? 0;
  if (closed < rules.minClosedTrades && (facts.tradesPerDay ?? 0) < rules.minTradesPerDay) {
    return { isActive: false, inactiveReason: `30 天仅 ${closed} 笔平仓` };
  }
  return { isActive: true, inactiveReason: null };
}

/** 休眠账号不得评为 S/A，最高压至 B（eliminated 保持不变） */
export function capTierByActivity(tier: WhaleTier, isActive: boolean): WhaleTier {
  if (!isActive && (tier === 'S' || tier === 'A')) return 'B';
  return tier;
}

function round(val: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function classifyFreq(tradesPerDay: number): FreqLabel {
  if (tradesPerDay < 1) return '超低频波段';
  if (tradesPerDay <= 5) return '低频波段';
  if (tradesPerDay <= 20) return '中频日内';
  return '高频交易';
}

interface AggregatedOp {
  coin: string;
  side: 'B' | 'A';
  startTimeMs: number;
  endTimeMs: number;
  notionalUsdc: number;
  closedPnl: number;
}

type CleanFill = ReturnType<typeof cleanFills>[number];

/** 过滤现货与异常成交并按时间升序排列 */
function cleanFills(fills: UserFillsResponse) {
  return fills
    .map((f) => ({
      coin: String(f.coin ?? ''),
      side: (f.side === 'B' ? 'B' : 'A') as 'B' | 'A',
      px: Number(f.px),
      sz: Number(f.sz),
      timeMs: Number(f.time),
      tid: Number(f.tid),
      closedPnl: Number(f.closedPnl ?? 0),
    }))
    .filter(
      (f) =>
        Boolean(f.coin) &&
        !f.coin.startsWith('@') &&
        Number.isFinite(f.px) &&
        f.px > 0 &&
        Number.isFinite(f.sz) &&
        f.sz > 0 &&
        Number.isFinite(f.timeMs),
    )
    .sort((a, b) => a.timeMs - b.timeMs || a.tid - b.tid);
}

/** 5 秒内同币种同方向碎单聚合成 1 次操作事件（累加 notional 与 closedPnl） */
function aggregateOps(cleaned: CleanFill[]): AggregatedOp[] {
  const ops: AggregatedOp[] = [];
  for (const f of cleaned) {
    const prev = ops[ops.length - 1];
    const fillNotional = f.px * f.sz;
    if (
      prev &&
      prev.coin === f.coin &&
      prev.side === f.side &&
      f.timeMs - prev.endTimeMs <= AGGREGATE_GAP_MS
    ) {
      prev.endTimeMs = f.timeMs;
      prev.notionalUsdc += fillNotional;
      prev.closedPnl += Number.isFinite(f.closedPnl) ? f.closedPnl : 0;
    } else {
      ops.push({
        coin: f.coin,
        side: f.side,
        startTimeMs: f.timeMs,
        endTimeMs: f.timeMs,
        notionalUsdc: fillNotional,
        closedPnl: Number.isFinite(f.closedPnl) ? f.closedPnl : 0,
      });
    }
  }
  return ops;
}

/**
 * 纯函数：根据 Hyperliquid 成交记录计算锦鲤操作频率、胜率、综合盈亏比、单笔平均盈亏比、估算回撤、均杠杆，
 * 以及最近成交时间与近 7 天成交笔数。
 * recentFills：窗口成交触达 2000 笔上限时（userFillsByTime 只返回最早的 2000 笔）补充的最新成交，
 * 只用于计算 lastTradeTimeMs / recentTrades7d。
 */
export function analyzeWhaleTradingProfile(
  fills: UserFillsResponse,
  params: {
    windowStartMs: number;
    windowEndMs: number;
    accountValueUsd?: number;
    analyzedAt?: string;
    recentFills?: UserFillsResponse;
  },
): WhaleTradingProfile {
  const hit2kCap = fills.length >= 1950;
  const cleaned = cleanFills(fills);

  const analyzedAt = params.analyzedAt ?? new Date().toISOString();
  if (cleaned.length === 0) {
    const risk = classifyKoiRiskProfile({
      avgLeverage: null,
      maxDrawdown: null,
      tradesPerDay: 0,
    });
    return {
      tradesPerDay: 0,
      freqLabel: '超低频波段',
      winRate: null,
      profitFactor: null,
      payoffRatio: null,
      maxDrawdown: null,
      avgLeverage: null,
      closedTradeCount: 0,
      sampleFillCount: 0,
      hit2kCap: false,
      lastTradeTimeMs: null,
      recentTrades7d: 0,
      noLossSample: false,
      riskProfile: risk.riskProfile,
      riskProfileReason: risk.riskProfileReason,
      analyzedAt,
    };
  }

  const ops = aggregateOps(cleaned);

  // 最近成交与近 7 天笔数：合并补充的最新成交（按 tid 去重）后再聚合
  let recentOps = ops;
  if (params.recentFills && params.recentFills.length > 0) {
    const seen = new Set(cleaned.map((f) => f.tid));
    const merged = [...cleaned, ...cleanFills(params.recentFills).filter((f) => !seen.has(f.tid))];
    merged.sort((a, b) => a.timeMs - b.timeMs || a.tid - b.tid);
    recentOps = aggregateOps(merged);
  }
  const lastTradeTimeMs = recentOps[recentOps.length - 1]!.endTimeMs;
  const recentFromMs = params.windowEndMs - RECENT_WINDOW_DAYS * DAY_MS;
  const recentTrades7d = recentOps.filter((o) => o.startTimeMs >= recentFromMs).length;

  const firstTime = cleaned[0]!.timeMs;
  const lastTime = cleaned[cleaned.length - 1]!.timeMs;

  // 若触达单页 2,000 笔上限，用首尾跨度计算真实高频日均操作次数；否则用窗口有效覆盖天数
  const spanDays = hit2kCap
    ? Math.max(1 / 24, (lastTime - firstTime) / DAY_MS)
    : Math.max(1, (params.windowEndMs - Math.max(params.windowStartMs, firstTime)) / DAY_MS);

  const tradesPerDay = round(ops.length / spanDays, 1);
  const freqLabel = classifyFreq(tradesPerDay);

  // 连续同币种、同方向、同盈亏正负号且间隔 ≤ 1h、中间无反向开/加仓的分批平仓归并为 1 笔有效平仓样本（防拆单虚增胜率）
  const closedOps: AggregatedOp[] = [];
  const lastOpenByCoin = new Map<string, number>();
  for (const op of ops) {
    if (Math.abs(op.closedPnl) <= 1e-6) {
      lastOpenByCoin.set(op.coin, op.endTimeMs);
      continue;
    }
    const prev = closedOps[closedOps.length - 1];
    const lastOpenMs = lastOpenByCoin.get(op.coin) ?? -1;
    const sameSign = prev ? Math.sign(prev.closedPnl) === Math.sign(op.closedPnl) : false;
    if (
      prev &&
      prev.coin === op.coin &&
      prev.side === op.side &&
      sameSign &&
      op.startTimeMs - prev.endTimeMs <= CLOSE_BATCH_MERGE_GAP_MS &&
      lastOpenMs < prev.endTimeMs
    ) {
      prev.endTimeMs = op.endTimeMs;
      prev.notionalUsdc += op.notionalUsdc;
      prev.closedPnl += op.closedPnl;
    } else {
      closedOps.push({ ...op });
    }
  }
  const wins = closedOps.filter((o) => o.closedPnl > 0);
  const losses = closedOps.filter((o) => o.closedPnl < 0);

  const grossProfit = wins.reduce((sum, o) => sum + o.closedPnl, 0);
  const grossLoss = losses.reduce((sum, o) => sum + Math.abs(o.closedPnl), 0);

  const winRate = closedOps.length > 0 ? round(wins.length / closedOps.length, 4) : null;
  const noLossSample = closedOps.length > 0 && grossLoss === 0 && grossProfit > 0;
  const profitFactor =
    closedOps.length === 0 || noLossSample
      ? null
      : grossLoss > 0
        ? Math.min(MAX_RATIO_CAP, round(grossProfit / grossLoss, 2))
        : 0;
  const payoffRatio =
    wins.length > 0 && losses.length > 0
      ? Math.min(MAX_RATIO_CAP, round(grossProfit / wins.length / (grossLoss / losses.length), 2))
      : null;

  // 估算最大回撤（基于已平仓累计盈亏峰值回撤 / 参考资金规模）
  let maxDrawdown: number | null = null;
  if (closedOps.length > 0) {
    let cum = 0;
    let peak = 0;
    let maxDdUsd = 0;
    let maxAbsLoss = 0;
    for (const o of closedOps) {
      cum += o.closedPnl;
      if (cum > peak) peak = cum;
      const dd = peak - cum;
      if (dd > maxDdUsd) maxDdUsd = dd;
      if (o.closedPnl < 0 && Math.abs(o.closedPnl) > maxAbsLoss) {
        maxAbsLoss = Math.abs(o.closedPnl);
      }
    }
    const baseCapital = Math.max(
      params.accountValueUsd && Number.isFinite(params.accountValueUsd) ? params.accountValueUsd : 0,
      Math.abs(peak) + maxAbsLoss * 5,
      grossProfit + grossLoss,
      1,
    );
    maxDrawdown = round(Math.min(1, Math.max(0, maxDdUsd / baseCapital)), 4);
  }

  // 估算均杠杆（按单笔平均名义价值相对 25% 资金基准估算，限制在 1x~50x）
  let avgLeverage: number | null = null;
  if (params.accountValueUsd && params.accountValueUsd > 0 && ops.length > 0) {
    const avgNotional = ops.reduce((s, o) => s + o.notionalUsdc, 0) / ops.length;
    const rawLev = avgNotional / (params.accountValueUsd * 0.25);
    avgLeverage = round(Math.min(50, Math.max(1, rawLev)), 1);
  }

  const risk = classifyKoiRiskProfile({
    avgLeverage,
    maxDrawdown,
    tradesPerDay,
  });

  return {
    tradesPerDay,
    freqLabel,
    winRate,
    profitFactor,
    payoffRatio,
    maxDrawdown,
    avgLeverage,
    closedTradeCount: closedOps.length,
    sampleFillCount: cleaned.length,
    hit2kCap,
    lastTradeTimeMs,
    recentTrades7d,
    noLossSample,
    riskProfile: risk.riskProfile,
    riskProfileReason: risk.riskProfileReason,
    analyzedAt,
  };
}

function isRateLimited(err: unknown): boolean {
  const status = (err as { response?: { status?: number } } | null)?.response?.status;
  return status === 429 || (err instanceof Error && /\b429\b/.test(err.message));
}

/**
 * 并发节流拉取多位锦鲤近 30 天真实成交并计算交易画像（单地址仅 1 次 REST 请求，失败静默跳过）
 */
export async function fetchWhaleTradingProfiles(params: {
  addresses: string[];
  accountValueByAddr?: Map<string, number>;
  network?: NetworkMode;
  concurrency?: number;
  lookbackDays?: number;
  minGapMs?: number;
}): Promise<Map<string, WhaleTradingProfile>> {
  const unique = Array.from(
    new Set(
      params.addresses
        .map((a) => a.trim().toLowerCase())
        .filter((a) => /^0x[a-f0-9]{40}$/.test(a)),
    ),
  );
  const result = new Map<string, WhaleTradingProfile>();
  if (unique.length === 0) return result;

  const network = params.network ?? 'mainnet';
  const { infoClient } = createHlClients({ network, timeoutMs: 12_000 });
  const lookbackDays = params.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const windowEndMs = Date.now();
  const windowStartMs = windowEndMs - lookbackDays * DAY_MS;
  const concurrency = Math.max(1, Math.min(5, params.concurrency ?? 3));
  const minGapMs = params.minGapMs ?? 110;

  let cursor = 0;
  let lastCallAt = 0;
  let gate: Promise<void> = Promise.resolve();

  const waitSlot = () =>
    (gate = gate.then(async () => {
      const wait = minGapMs - (Date.now() - lastCallAt);
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
      }
      lastCallAt = Date.now();
    }));

  // 每次请求前排队节流；遇 429 指数退避（1s/2s/4s）最多重试 3 次
  const callWithBackoff = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      await waitSlot();
      try {
        return await fn();
      } catch (err) {
        if (!isRateLimited(err) || attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  };

  const worker = async () => {
    while (cursor < unique.length) {
      const idx = cursor;
      cursor += 1;
      const addr = unique[idx];
      if (!addr) continue;

      try {
        const user = getAddress(addr);
        const fills = await callWithBackoff(() =>
          infoClient.userFillsByTime({
            user,
            startTime: windowStartMs,
            endTime: windowEndMs,
            aggregateByTime: true,
          }),
        );
        // 触达 2000 笔上限时补拉最新成交，保证最近成交时间与近 7 天笔数准确
        const recentFills =
          fills.length >= 1950
            ? await callWithBackoff(() => infoClient.userFills({ user, aggregateByTime: true }))
            : undefined;
        const profile = analyzeWhaleTradingProfile(fills, {
          windowStartMs,
          windowEndMs,
          accountValueUsd: params.accountValueByAddr?.get(addr),
          recentFills,
        });
        result.set(addr, profile);
      } catch {
        // 单地址网络异常或限流重试后仍失败则跳过，保留库内旧画像，不影响其余锦鲤
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, () => worker()));
  return result;
}
