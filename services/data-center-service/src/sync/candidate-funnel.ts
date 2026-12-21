import type { NetworkMode } from '@echelonfi/contracts';
import {
  defaultLog,
  formatDecimal,
  type ClickHouseLike,
  type LogFn,
  type PgPoolLike,
} from './types.js';
import { upsertSyncWatermark } from './watermarks.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface L1StreamMetrics {
  fillCount24h: number;
  activeMinutes24h: number;
  distinctCoins24h: number;
  totalNotionalUsd24h: number;
  maxSingleNotionalUsd: number;
  takerRatio24h: number;
  /** 可选：24h 去重活跃小时数（缺省由 activeMinutes24h 估算） */
  activeHours24h?: number;
  /** 可选：24h 买卖名义方向失衡度 |buy - sell| / total in [0, 1] */
  dirImbalance24h?: number;
  /** 可选：盘口执行深度 fills / activeMinutes24h */
  fillsPerMin24h?: number;
  /** 可选：盘口执行深度 totalNotionalUsd24h / activeMinutes24h */
  ntlPerMin24h?: number;
  /** 可选：HIP-3 成交额占比（仅温和降权高摩擦薄盘 HIP-3，绝不歧视 371 币原生山寨） */
  hip3Share24h?: number;
  /** 可选：本地已同步 K 线币种成交额覆盖率 in [0, 1] */
  candleCoveredShare24h?: number;
  /** 可选：零 REST 跨日观察跨度（天，基于 PG first_seen_ms） */
  seenSpanDays?: number;
  /** 可选：近 14d 在实时流中的去重活跃天数 */
  activeDays14d?: number;
  /** 可选：近 14d 去重活跃分钟数（替代原始 fills 防扫簿碎单误杀） */
  activeMins14d?: number;
}

export interface L1EvaluationResult {
  passed: boolean;
  excludeReason: string | null;
  priorityScore: number;
}

function clip01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function softSat(x: number, half: number): number {
  if (!Number.isFinite(x) || x <= 0 || half <= 0) return 0;
  return x / (x + half);
}

function logGauss(v: number, center: number, sigma: number, floor = 0.05): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  const d = (Math.log10(v) - Math.log10(center)) / sigma;
  return floor + (1 - floor) * Math.exp(-0.5 * d * d);
}

function linGauss(v: number, center: number, sigma: number, floor = 0): number {
  if (!Number.isFinite(v)) return 0;
  const d = (v - center) / sigma;
  return floor + (1 - floor) * Math.exp(-0.5 * d * d);
}

/**
 * L1-V3 零 REST 流式漏斗判定与优先级评分（v3.0.0-arena-fusion / koi-exp-10）：
 * - 修复 $1M/$50k 线性封顶满百塌缩：采用连续对数高斯钟形体量带（中心 $480k）与 99.5 软上限
 * - 引入零 REST 盘口执行深度特征（fillsPerMin + ntlPerMin）与 24h 活跃节律
 * - 使用去重活跃分钟 activeMins14d 替代原始成交笔数防单笔扫簿碎单误杀
 * - 371 币无歧视原生山寨，仅温和降权高摩擦薄盘 HIP-3；严禁对 takerRatio24h 施加硬拒绝
 */
export function evaluateL1Candidate(m: L1StreamMetrics): L1EvaluationResult {
  const fillCount = Math.max(0, Number(m.fillCount24h) || 0);
  const activeMinutes = Math.max(0, Number(m.activeMinutes24h) || 0);
  const distinctCoins = Math.max(0, Number(m.distinctCoins24h) || 0);
  const totalNotional = Math.max(0, Number(m.totalNotionalUsd24h) || 0);
  const maxSingleNotional = Math.max(0, Number(m.maxSingleNotionalUsd) || 0);
  const takerRatio = clip01(Number(m.takerRatio24h) || 0);
  const activeHours =
    m.activeHours24h !== undefined && Number.isFinite(m.activeHours24h)
      ? Math.max(0, m.activeHours24h)
      : Math.min(24, Math.max(activeMinutes > 0 ? 1 : 0, Math.ceil(activeMinutes / 4)));
  const dirImbalance =
    m.dirImbalance24h !== undefined && Number.isFinite(m.dirImbalance24h)
      ? clip01(m.dirImbalance24h)
      : 0.35;
  const fillsPerMin =
    m.fillsPerMin24h !== undefined && Number.isFinite(m.fillsPerMin24h)
      ? Math.max(0, m.fillsPerMin24h)
      : fillCount / Math.max(1, activeMinutes);
  const ntlPerMin =
    m.ntlPerMin24h !== undefined && Number.isFinite(m.ntlPerMin24h)
      ? Math.max(0, m.ntlPerMin24h)
      : totalNotional / Math.max(1, activeMinutes);
  const hip3Share =
    m.hip3Share24h !== undefined && Number.isFinite(m.hip3Share24h)
      ? clip01(m.hip3Share24h)
      : 0;
  const hasCandleCoverageInput =
    m.candleCoveredShare24h !== undefined && Number.isFinite(m.candleCoveredShare24h);
  const candleCoveredShare = hasCandleCoverageInput ? clip01(m.candleCoveredShare24h!) : 1;

  let excludeReason: string | null = null;
  if (maxSingleNotional < 1_000 && totalNotional < 5_000) {
    excludeReason = 'l1_dust_retail';
  } else if (activeMinutes >= 65) {
    excludeReason = 'l1_always_on_hft_minutes';
  } else if (activeMinutes >= 30 && fillCount >= 350) {
    excludeReason = 'l1_high_freq_fills';
  } else if (activeMinutes >= 18 && distinctCoins >= 8 && 1 - takerRatio >= 0.82) {
    excludeReason = 'l1_multi_coin_maker_matrix';
  } else if (hasCandleCoverageInput && candleCoveredShare < 0.5 && totalNotional < 50_000) {
    excludeReason = 'l1_uncovered_illiquid_tail';
  }

  const sV24 = logGauss(totalNotional, 480_000, 0.98, 0.06);
  const sDepth =
    0.58 * softSat(Math.log1p(Math.max(0, fillsPerMin)), 1.55) +
    0.42 * softSat(Math.log10(Math.max(1, ntlPerMin / 4_000)), 1.45);
  const sRhythm =
    0.75 * (activeMinutes < 1.5 ? 0.75 : linGauss(activeMinutes, 5.0, 5.8, 0.02)) +
    0.25 * linGauss(activeHours, 2.5, 4.0, 0.1);
  const sImb = softSat(dirImbalance, 0.25);
  // 371 币原生山寨无歧视，仅奖励已覆盖盘口并温和降权薄盘高摩擦 HIP-3
  const sMarketFit = 0.55 * candleCoveredShare + 0.45 * clip01(1 - 0.75 * hip3Share);
  const sCoins =
    distinctCoins >= 1 && distinctCoins <= 5
      ? 1.0
      : Math.exp(-0.22 * Math.max(0, distinctCoins - 5));
  const sTaker = softSat(takerRatio, 0.25);

  let overheatPenalty = 0;
  if (totalNotional > 4_500_000 && activeMinutes > 9) {
    overheatPenalty = 12 * clip01(Math.log10(totalNotional / 4_500_000) + 0.3);
  }

  let total =
    22 * sV24 +
    26 * sDepth +
    24 * sRhythm +
    8 * sImb +
    8 * sMarketFit +
    7 * sCoins +
    5 * sTaker -
    overheatPenalty;

  const hasPersistenceInputs =
    (m.seenSpanDays !== undefined && Number.isFinite(m.seenSpanDays)) ||
    (m.activeDays14d !== undefined && Number.isFinite(m.activeDays14d)) ||
    (m.activeMins14d !== undefined && Number.isFinite(m.activeMins14d));

  if (hasPersistenceInputs) {
    const seenSpanDays = Math.max(0, m.seenSpanDays ?? 3);
    const activeDays14d = Math.max(1, m.activeDays14d ?? 1);
    const activeMins14d = Math.max(activeMinutes, m.activeMins14d ?? activeMinutes);

    const sMaturity = clip01((seenSpanDays - 3) / 11);
    const sCadence14 = activeDays14d <= 1 ? 0.55 : linGauss(activeDays14d, 5.5, 4.5, 0.12);
    const sLowNoiseMins14 =
      activeMins14d <= 45 ? 1.0 : Math.exp(-0.025 * (activeMins14d - 45));
    const persistScore = 40 * sMaturity + 25 * sCadence14 + 35 * sLowNoiseMins14;
    total = 0.65 * total + 0.35 * persistScore;
  }

  const priorityScore = Number(Math.max(0, Math.min(99.5, total)).toFixed(4));

  return {
    passed: excludeReason === null,
    excludeReason,
    priorityScore,
  };
}

interface RawL1AggRow {
  address: string;
  first_seen_ms: string | number;
  last_seen_ms: string | number;
  fill_count_24h: string | number;
  active_minutes_24h: string | number;
  active_hours_24h?: string | number;
  distinct_coins_24h: string | number;
  total_notional_usd_24h: string | number;
  buy_notional_usd_24h?: string | number;
  hip3_notional_usd_24h?: string | number;
  max_single_notional_usd: string | number;
  taker_ratio_24h: string | number;
}

interface RawL1PersistRow {
  address: string;
  active_days_14d: string | number;
  active_minutes_14d: string | number;
}

export interface RunL1FunnelResult {
  totalScannedAddresses: number;
  passedGoldCandidates: number;
  excludedPreFilterCount: number;
  legacyWhalesMerged: number;
  sliceRowsUsed: number;
  legacyMarketFillsRowsUsed: number;
}

/** 运行 L1 双表兼容 SQL 流式漏斗并合并既有 PG radar.whales（68 条历史基准/负样本锚） */
export async function runL1CandidateFunnel(params: {
  ch: ClickHouseLike;
  pg: PgPoolLike;
  network: NetworkMode;
  windowHours?: number;
  nowMs?: number;
  onLog?: LogFn;
}): Promise<RunL1FunnelResult> {
  const onLog = params.onLog ?? defaultLog;
  const nowMs = params.nowMs ?? Date.now();
  const windowMs = (params.windowHours ?? 24) * HOUR_MS;
  const runStartedAt = new Date();

  const [sliceMetaRes, legacyMetaRes] = await Promise.all([
    params.ch
      .query({
        query: `SELECT count() AS cnt, max(fill_time_ms) AS max_ms
                  FROM echelonfi.hl_market_trades_slice FINAL
                 WHERE network = {network:String} AND is_ws_snapshot = 0`,
        query_params: { network: params.network },
        format: 'JSONEachRow',
      })
      .then((r) => r.json<{ cnt: string | number; max_ms: string | number }>()),
    params.ch
      .query({
        query: `SELECT count() AS cnt,
                       if(count() > 0, toUnixTimestamp64Milli(max(fill_time)), 0) AS max_ms
                  FROM echelonfi.market_fills
                 WHERE network = {network:String}`,
        query_params: { network: params.network },
        format: 'JSONEachRow',
      })
      .then((r) => r.json<{ cnt: string | number; max_ms: string | number }>())
      .catch(() => [{ cnt: 0, max_ms: 0 }]),
  ]);

  const sliceCnt = Number(sliceMetaRes[0]?.cnt ?? 0);
  const sliceMaxMs = Number(sliceMetaRes[0]?.max_ms ?? 0);
  const legacyCnt = Number(legacyMetaRes[0]?.cnt ?? 0);
  const legacyMaxMs = Number(legacyMetaRes[0]?.max_ms ?? 0);

  const sliceFromMs = Math.max(0, (sliceMaxMs > 0 ? sliceMaxMs : nowMs) - windowMs);
  const legacyFromMs = Math.max(0, (legacyMaxMs > 0 ? legacyMaxMs : nowMs) - windowMs);

  const aggRes = await params.ch.query({
    query: `
      WITH unified_trades AS (
        SELECT coin, tid, side, notional_usd, buyer, seller, taker_address, fill_time_ms
        FROM (
          SELECT
            coin,
            tid,
            side,
            toFloat64(notional_usd) AS notional_usd,
            lower(buyer) AS buyer,
            lower(seller) AS seller,
            lower(taker_address) AS taker_address,
            fill_time_ms,
            toUInt8(1) AS src_prio
          FROM echelonfi.hl_market_trades_slice FINAL
          WHERE network = {network:String}
            AND is_ws_snapshot = 0
            AND fill_time_ms >= {sliceFromMs:Int64}
            AND fill_time_ms <= {nowMs:Int64}

          UNION ALL

          SELECT
            coin,
            tid,
            side,
            toFloat64(px) * toFloat64(sz) AS notional_usd,
            lower(buyer) AS buyer,
            lower(seller) AS seller,
            if(side = 'B', lower(buyer), lower(seller)) AS taker_address,
            toUnixTimestamp64Milli(fill_time) AS fill_time_ms,
            toUInt8(2) AS src_prio
          FROM echelonfi.market_fills
          WHERE network = {network:String}
            AND fill_time >= fromUnixTimestamp64Milli({legacyFromMs:Int64})
            AND fill_time <= fromUnixTimestamp64Milli({nowMs:Int64})
        )
        ORDER BY src_prio ASC
        LIMIT 1 BY coin, tid
      ),
      legs AS (
        SELECT
          buyer AS address,
          coin,
          notional_usd,
          notional_usd AS buy_notional_usd,
          if(position(coin, ':') > 0, notional_usd, 0) AS hip3_notional_usd,
          if(taker_address = buyer, 1, 0) AS is_taker,
          fill_time_ms
        FROM unified_trades
        WHERE length(buyer) = 42 AND startsWith(buyer, '0x')

        UNION ALL

        SELECT
          seller AS address,
          coin,
          notional_usd,
          0.0 AS buy_notional_usd,
          if(position(coin, ':') > 0, notional_usd, 0) AS hip3_notional_usd,
          if(taker_address = seller, 1, 0) AS is_taker,
          fill_time_ms
        FROM unified_trades
        WHERE length(seller) = 42 AND startsWith(seller, '0x')
      )
      SELECT
        address,
        min(fill_time_ms) AS first_seen_ms,
        max(fill_time_ms) AS last_seen_ms,
        toUInt32(count()) AS fill_count_24h,
        toUInt32(uniqExact(intDiv(fill_time_ms, 60000))) AS active_minutes_24h,
        toUInt32(uniqExact(intDiv(fill_time_ms, 3600000))) AS active_hours_24h,
        toUInt32(uniqExact(coin)) AS distinct_coins_24h,
        round(sum(notional_usd), 2) AS total_notional_usd_24h,
        round(sum(buy_notional_usd), 2) AS buy_notional_usd_24h,
        round(sum(hip3_notional_usd), 2) AS hip3_notional_usd_24h,
        round(max(notional_usd), 2) AS max_single_notional_usd,
        round(avg(is_taker), 6) AS taker_ratio_24h
      FROM legs
      GROUP BY address
    `,
    query_params: {
      network: params.network,
      sliceFromMs,
      legacyFromMs,
      nowMs,
    },
    format: 'JSONEachRow',
  });

  const rows = await aggRes.json<RawL1AggRow>();

  // 零额外 REST 提取 14d 跨日持久化活跃分钟 activeMins14d 与 PG 历史首见时间 first_seen_ms
  const persistFrom14dMs = Math.max(0, (sliceMaxMs > 0 ? sliceMaxMs : nowMs) - 14 * DAY_MS);
  const [persistRows, existingFirstSeenRes] = await Promise.all([
    params.ch
      .query({
        query: `
          WITH legs14 AS (
            SELECT lower(buyer) AS address, fill_time_ms
            FROM echelonfi.hl_market_trades_slice FINAL
            WHERE network = {network:String}
              AND is_ws_snapshot = 0
              AND fill_time_ms >= {from14dMs:Int64}
              AND fill_time_ms <= {nowMs:Int64}
              AND length(buyer) = 42 AND startsWith(lower(buyer), '0x')
            UNION ALL
            SELECT lower(seller) AS address, fill_time_ms
            FROM echelonfi.hl_market_trades_slice FINAL
            WHERE network = {network:String}
              AND is_ws_snapshot = 0
              AND fill_time_ms >= {from14dMs:Int64}
              AND fill_time_ms <= {nowMs:Int64}
              AND length(seller) = 42 AND startsWith(lower(seller), '0x')
          )
          SELECT
            address,
            toUInt32(uniqExact(intDiv(fill_time_ms, 86400000))) AS active_days_14d,
            toUInt32(uniqExact(intDiv(fill_time_ms, 60000))) AS active_minutes_14d
          FROM legs14
          GROUP BY address
        `,
        query_params: {
          network: params.network,
          from14dMs: persistFrom14dMs,
          nowMs,
        },
        format: 'JSONEachRow',
      })
      .then((r) => r.json<RawL1PersistRow>())
      .catch(() => [] as RawL1PersistRow[]),
    params.pg
      .query<{ address: string; first_seen_ms: string | number }>(
        `SELECT lower(address) AS address, first_seen_ms
           FROM radar.trader_candidates
          WHERE network = $1`,
        [params.network],
      )
      .catch(() => ({ rows: [] as Array<{ address: string; first_seen_ms: string | number }> })),
  ]);

  const persistByAddr = new Map<string, { activeDays14d: number; activeMins14d: number }>();
  for (const p of persistRows) {
    const addr = String(p.address ?? '').toLowerCase();
    if (!addr) continue;
    persistByAddr.set(addr, {
      activeDays14d: Number(p.active_days_14d ?? 0),
      activeMins14d: Number(p.active_minutes_14d ?? 0),
    });
  }
  const existingFirstSeenByAddr = new Map<string, number>();
  for (const row of existingFirstSeenRes.rows) {
    const addr = String(row.address ?? '').toLowerCase();
    const fsMs = Number(row.first_seen_ms ?? 0);
    if (addr && Number.isFinite(fsMs) && fsMs > 0) {
      existingFirstSeenByAddr.set(addr, fsMs);
    }
  }

  let passedGoldCandidates = 0;
  let excludedPreFilterCount = 0;

  interface UpsertRow {
    address: string;
    firstSeenMs: number;
    lastSeenMs: number;
    fillCount24h: number;
    activeMinutes24h: number;
    distinctCoins24h: number;
    totalNotionalUsd24h: string;
    maxSingleNotionalUsd: string;
    takerRatio24h: number;
    priorityScore: number;
    backfillStatus: 'discovered' | 'excluded_pre_filter';
    metricsJson: string;
  }

  const upsertBatch: UpsertRow[] = [];

  for (const r of rows) {
    const address = String(r.address ?? '').toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address)) continue;

    const fillCount24h = Number(r.fill_count_24h ?? 0);
    const activeMinutes24h = Number(r.active_minutes_24h ?? 0);
    const activeHours24h =
      r.active_hours_24h !== undefined ? Number(r.active_hours_24h) : undefined;
    const distinctCoins24h = Number(r.distinct_coins_24h ?? 0);
    const totalNotionalUsd24h = Number(r.total_notional_usd_24h ?? 0);
    const buyNotionalUsd24h =
      r.buy_notional_usd_24h !== undefined ? Number(r.buy_notional_usd_24h) : undefined;
    const hip3NotionalUsd24h =
      r.hip3_notional_usd_24h !== undefined ? Number(r.hip3_notional_usd_24h) : 0;
    const maxSingleNotionalUsd = Number(r.max_single_notional_usd ?? 0);
    const takerRatio24h = Number(r.taker_ratio_24h ?? 0);

    const rowFirstSeenMs = Math.trunc(Number(r.first_seen_ms ?? nowMs));
    const prevFirstSeenMs = existingFirstSeenByAddr.get(address);
    const effectiveFirstSeenMs =
      prevFirstSeenMs !== undefined ? Math.min(prevFirstSeenMs, rowFirstSeenMs) : rowFirstSeenMs;
    const seenSpanDays = Math.max(0, (nowMs - effectiveFirstSeenMs) / DAY_MS);
    const persist = persistByAddr.get(address);

    const dirImbalance24h =
      buyNotionalUsd24h !== undefined && totalNotionalUsd24h > 0
        ? Math.abs(2 * (buyNotionalUsd24h / totalNotionalUsd24h) - 1)
        : undefined;
    const hip3Share24h =
      totalNotionalUsd24h > 0 ? clip01(hip3NotionalUsd24h / totalNotionalUsd24h) : 0;
    const fillsPerMin24h = fillCount24h / Math.max(1, activeMinutes24h);
    const ntlPerMin24h = totalNotionalUsd24h / Math.max(1, activeMinutes24h);

    const evaluation = evaluateL1Candidate({
      fillCount24h,
      activeMinutes24h,
      activeHours24h,
      distinctCoins24h,
      totalNotionalUsd24h,
      maxSingleNotionalUsd,
      takerRatio24h,
      dirImbalance24h,
      fillsPerMin24h,
      ntlPerMin24h,
      hip3Share24h,
      seenSpanDays: prevFirstSeenMs !== undefined || persist ? seenSpanDays : undefined,
      activeDays14d: persist?.activeDays14d,
      activeMins14d: persist?.activeMins14d,
    });

    if (evaluation.passed) {
      passedGoldCandidates += 1;
    } else {
      excludedPreFilterCount += 1;
    }

    upsertBatch.push({
      address,
      firstSeenMs: effectiveFirstSeenMs,
      lastSeenMs: Math.trunc(Number(r.last_seen_ms ?? nowMs)),
      fillCount24h,
      activeMinutes24h,
      distinctCoins24h,
      totalNotionalUsd24h: formatDecimal(totalNotionalUsd24h, 2),
      maxSingleNotionalUsd: formatDecimal(maxSingleNotionalUsd, 2),
      takerRatio24h: Number(clip01(takerRatio24h).toFixed(6)),
      priorityScore: evaluation.priorityScore,
      backfillStatus: evaluation.passed ? 'discovered' : 'excluded_pre_filter',
      metricsJson: JSON.stringify({
        l1ModelVersion: 'v3-arena-fusion',
        l1ExcludeReason: evaluation.excludeReason,
        l1ScannedAtMs: nowMs,
        fillsPerMin24h: Number(fillsPerMin24h.toFixed(3)),
        ntlPerMin24h: Number(ntlPerMin24h.toFixed(2)),
        dirImbalance24h:
          dirImbalance24h !== undefined ? Number(dirImbalance24h.toFixed(4)) : null,
        hip3Share24h: Number(hip3Share24h.toFixed(4)),
        activeDays14d: persist?.activeDays14d ?? null,
        activeMins14d: persist?.activeMins14d ?? null,
        seenSpanDays: Number(seenSpanDays.toFixed(2)),
      }),
    });
  }

  const CHUNK_SIZE = 400;
  for (let i = 0; i < upsertBatch.length; i += CHUNK_SIZE) {
    const chunk = upsertBatch.slice(i, i + CHUNK_SIZE);
    const values: unknown[] = [];
    const tuples: string[] = [];

    for (let j = 0; j < chunk.length; j += 1) {
      const item = chunk[j]!;
      const base = j * 13;
      tuples.push(
        `($${base + 1}, $${base + 2}, 'trades_slice_funnel', $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}::jsonb)`,
      );
      values.push(
        params.network,
        item.address,
        item.firstSeenMs,
        item.lastSeenMs,
        item.fillCount24h,
        item.activeMinutes24h,
        item.distinctCoins24h,
        item.totalNotionalUsd24h,
        item.maxSingleNotionalUsd,
        item.takerRatio24h,
        item.priorityScore,
        item.backfillStatus,
        item.metricsJson,
      );
    }

    await params.pg.query(
      `INSERT INTO radar.trader_candidates (
         network, address, discovery_source,
         first_seen_ms, last_seen_ms,
         stream_fill_count_24h, stream_active_minutes_24h, stream_distinct_coins_24h,
         stream_notional_usd_24h, stream_max_single_ntl_usd, stream_taker_ratio,
         priority_score, backfill_status, metrics_snapshot
       ) VALUES ${tuples.join(',\n')}
       ON CONFLICT (network, address) DO UPDATE SET
         first_seen_ms = LEAST(radar.trader_candidates.first_seen_ms, EXCLUDED.first_seen_ms),
         last_seen_ms = GREATEST(radar.trader_candidates.last_seen_ms, EXCLUDED.last_seen_ms),
         stream_fill_count_24h = EXCLUDED.stream_fill_count_24h,
         stream_active_minutes_24h = EXCLUDED.stream_active_minutes_24h,
         stream_distinct_coins_24h = EXCLUDED.stream_distinct_coins_24h,
         stream_notional_usd_24h = EXCLUDED.stream_notional_usd_24h,
         stream_max_single_ntl_usd = EXCLUDED.stream_max_single_ntl_usd,
         stream_taker_ratio = EXCLUDED.stream_taker_ratio,
         priority_score = EXCLUDED.priority_score,
         backfill_status = CASE
           WHEN radar.trader_candidates.backfill_status IN ('discovered', 'excluded_pre_filter')
             THEN EXCLUDED.backfill_status
           ELSE radar.trader_candidates.backfill_status
         END,
         metrics_snapshot = radar.trader_candidates.metrics_snapshot || EXCLUDED.metrics_snapshot,
         updated_at = NOW()`,
      values,
    );
  }

  const legacyRes = await params.pg.query<{
    address: string;
    tier: string | null;
    score: string | number | null;
    source: string | null;
    status: string | null;
  }>(
    `SELECT lower(address) AS address, tier, score, source, status
       FROM radar.whales
      ORDER BY score DESC NULLS LAST`,
  );

  let legacyWhalesMerged = 0;
  for (const w of legacyRes.rows) {
    const addr = String(w.address ?? '').toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(addr)) continue;

    const legacyScore = Number(w.score ?? 50);
    const anchorMeta = JSON.stringify({
      legacyWhaleAnchor: true,
      legacyTier: w.tier ?? 'unknown',
      legacyScore: Number.isFinite(legacyScore) ? legacyScore : 0,
      legacySource: w.source ?? 'leaderboard',
      legacyStatus: w.status ?? 'unknown',
    });

    await params.pg.query(
      `INSERT INTO radar.trader_candidates (
         network, address, discovery_source,
         first_seen_ms, last_seen_ms,
         priority_score, backfill_status, metrics_snapshot
       ) VALUES ($1, $2, 'legacy_migration', $3, $3, $4, 'discovered', $5::jsonb)
       ON CONFLICT (network, address) DO UPDATE SET
         metrics_snapshot = radar.trader_candidates.metrics_snapshot || EXCLUDED.metrics_snapshot,
         updated_at = NOW()`,
      [
        params.network,
        addr,
        nowMs - DAY_MS,
        Number(Math.max(10, Math.min(95, Number.isFinite(legacyScore) ? legacyScore : 50)).toFixed(2)),
        anchorMeta,
      ],
    );
    legacyWhalesMerged += 1;
  }

  const latestDataMs = Math.max(sliceMaxMs, legacyMaxMs, nowMs);
  await upsertSyncWatermark(params.pg, {
    taskType: 'hl_trades_discovery',
    network: params.network,
    scopeKey: 'l1_funnel',
    lastSyncedTimeMs: latestDataMs,
    earliestCoveredTimeMs: Math.min(sliceFromMs || latestDataMs, legacyFromMs || latestDataMs),
    status: 'ok',
    recordsAdded: upsertBatch.length,
    runStartedAt,
    runFinishedAt: new Date(),
    meta: {
      totalScannedAddresses: upsertBatch.length,
      passedGoldCandidates,
      excludedPreFilterCount,
      legacyWhalesMerged,
      sliceRowsUsed: sliceCnt,
      legacyMarketFillsRowsUsed: legacyCnt,
    },
  });

  onLog('info', 'L1 流式漏斗扫描与存量锚点合并完成', {
    totalScannedAddresses: upsertBatch.length,
    passedGoldCandidates,
    excludedPreFilterCount,
    legacyWhalesMerged,
    sliceRowsUsed: sliceCnt,
    legacyMarketFillsRowsUsed: legacyCnt,
  });

  return {
    totalScannedAddresses: upsertBatch.length,
    passedGoldCandidates,
    excludedPreFilterCount,
    legacyWhalesMerged,
    sliceRowsUsed: sliceCnt,
    legacyMarketFillsRowsUsed: legacyCnt,
  };
}
