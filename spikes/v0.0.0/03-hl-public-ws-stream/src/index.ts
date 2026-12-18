import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  fetchClearinghouseState,
  fetchTopPerpCoins,
  selectActiveAddresses,
} from './hl-api.js';
import { PositionTracker } from './position-tracker.js';
import { fmtMs, shortAddr, summarizeNumbers } from './stats.js';
import type {
  HlTrade,
  HlUserFill,
  ReconnectEvent,
  SelectedTrader,
  TopCoinInfo,
  WsIncomingMessage,
  WsSubscription,
} from './types.js';
import { ReconnectingWsClient } from './ws-client.js';

interface RecordedUserFill {
  key: string;
  user: string;
  coin: string;
  tid: number;
  dir: string;
  closedPnl: number;
  tradeTime: number;
  receivedAtMs: number;
  isTop30Perp: boolean;
}

interface RecordedTradeHit {
  key: string;
  user: string;
  coin: string;
  tid: number;
  tradeTime: number;
  receivedAtMs: number;
}

const ETH_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

function parseDurationSec(argv: readonly string[]): number {
  const idx = argv.indexOf('--duration-sec');
  if (idx === -1) return 3600;
  const raw = argv[idx + 1];
  const parsed = raw ? Number(raw) : NaN;
  if (!Number.isFinite(parsed) || parsed < 10) {
    throw new Error(`无效的 --duration-sec 参数: ${raw ?? '(空)'}（必须 >= 10）`);
  }
  return Math.floor(parsed);
}

function log(msg: string): void {
  const ts = new Date().toISOString();
  console.log(`[${ts}] ${msg}`);
}

function isValidTradeUsers(users: unknown): users is [string, string] {
  return (
    Array.isArray(users) &&
    users.length === 2 &&
    typeof users[0] === 'string' &&
    typeof users[1] === 'string' &&
    ETH_ADDR_RE.test(users[0]) &&
    ETH_ADDR_RE.test(users[1])
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

async function main(): Promise<void> {
  const durationSec = parseDurationSec(process.argv.slice(2));
  log(`=== Spike 3: HL 主网公开 WS 验证启动 (duration=${durationSec}s) ===`);

  // 1. 拉取主网 Top 30 永续币种与动态筛选 4 个高频活跃地址
  const topCoins: TopCoinInfo[] = await fetchTopPerpCoins(30);
  const topCoinSet = new Set(topCoins.map((c) => c.coin));
  const decimalsByCoin = new Map(topCoins.map((c) => [c.coin, c.szDecimals]));
  log(
    `Top 30 永续币种获取成功: ${topCoins
      .slice(0, 8)
      .map((c) => c.coin)
      .join(', ')} ... (共 ${topCoins.length} 个)`,
  );

  const selectedTraders: SelectedTrader[] = await selectActiveAddresses(
    topCoins,
    4,
  );
  if (selectedTraders.length < 3) {
    throw new Error(
      `筛选出的活跃地址不足 3 个 (实际 ${selectedTraders.length})，请重试`,
    );
  }
  const monitoredSet = new Set(selectedTraders.map((t) => t.address));
  log('动态筛选的高频活跃地址:');
  for (const t of selectedTraders) {
    log(
      `  - ${t.address} (来源=${t.source}, 近5m永续成交=${t.fillsLast5Min}笔, 近期盘口命中=${t.recentTradeHits}, 日交易额=$${Math.round(t.dayVlmUsd).toLocaleString('en-US')})`,
    );
  }

  // 2. 准备状态与统计容器
  const tracker = new PositionTracker(decimalsByCoin);
  const userFillsByKey = new Map<string, RecordedUserFill>();
  const tradeHitsByKey = new Map<string, RecordedTradeHit>();
  const seenTradeTids = new Set<number>();

  let totalTradeMessages = 0;
  let totalTradeItems = 0;
  let validUsersItems = 0;
  let invalidUsersItems = 0;
  let totalUserFillEvents = 0;
  let totalClosedPnl = 0;

  let bufferingTrades = true;
  let bufferedTrades: Array<{ trade: HlTrade; receivedAtMs: number }> = [];
  let samplingStartMs = 0;
  let samplingCutoffMs = Number.MAX_SAFE_INTEGER;
  let readyClients = 0;
  let initialSyncDone = false;

  const processMonitoredTrade = (
    trade: HlTrade,
    receivedAtMs: number,
  ): void => {
    if (!isValidTradeUsers(trade.users)) return;
    const buyer = trade.users[0].toLowerCase();
    const seller = trade.users[1].toLowerCase();

    if (monitoredSet.has(buyer)) {
      const key = `${buyer}:${trade.tid}`;
      if (!tradeHitsByKey.has(key)) {
        tradeHitsByKey.set(key, {
          key,
          user: buyer,
          coin: trade.coin,
          tid: trade.tid,
          tradeTime: trade.time,
          receivedAtMs,
        });
      }
      tracker.applyTrade(buyer, trade, true, receivedAtMs);
    }

    if (monitoredSet.has(seller)) {
      const key = `${seller}:${trade.tid}`;
      if (!tradeHitsByKey.has(key)) {
        tradeHitsByKey.set(key, {
          key,
          user: seller,
          coin: trade.coin,
          tid: trade.tid,
          tradeTime: trade.time,
          receivedAtMs,
        });
      }
      tracker.applyTrade(seller, trade, false, receivedAtMs);
    }
  };

  let resyncing = false;
  const syncClearinghouseStates = async (label: string): Promise<void> => {
    if (resyncing) return;
    resyncing = true;
    bufferingTrades = true;
    try {
      const states = await Promise.all(
        selectedTraders.map(async (t) => ({
          address: t.address,
          state: await fetchClearinghouseState(t.address),
        })),
      );
      for (const { address, state } of states) {
        tracker.initUserState(address, state);
      }
      const queued = bufferedTrades;
      bufferedTrades = [];
      for (const item of queued) {
        processMonitoredTrade(item.trade, item.receivedAtMs);
      }
      log(
        `[${label}] clearinghouseState 初始化/校准完成（重放缓冲成交 ${queued.length} 条），当前持仓快照已同步`,
      );
    } finally {
      bufferingTrades = false;
      resyncing = false;
    }
  };

  // 3. 配置连接 A (userFills) 与连接 B (Top 30 trades)
  const subsA: WsSubscription[] = selectedTraders.map((t) => ({
    type: 'userFills',
    user: t.address,
  }));
  const subsB: WsSubscription[] = topCoins.map((c) => ({
    type: 'trades',
    coin: c.coin,
  }));

  const clientA = new ReconnectingWsClient('ConnA-userFills', subsA, {
    onLog: log,
    onResubscribed: (ev: ReconnectEvent | null) => {
      if (ev === null && !initialSyncDone) {
        readyClients += 1;
      }
    },
    onMessage: (msg: WsIncomingMessage, receivedAtMs: number) => {
      if (msg.channel !== 'userFills') return;
      const payload = msg.data as {
        isSnapshot?: boolean;
        user: string;
        fills: HlUserFill[];
      };
      if (payload.isSnapshot) return;
      const userLower = payload.user.toLowerCase();
      if (!monitoredSet.has(userLower)) return;

      for (const fill of payload.fills) {
        if (fill.time <= tracker.getUserStateTime(userLower)) continue;
        const key = `${userLower}:${fill.tid}`;
        if (userFillsByKey.has(key)) continue;

        totalUserFillEvents += 1;
        const pnl = Number(fill.closedPnl);
        if (Number.isFinite(pnl)) totalClosedPnl += pnl;

        userFillsByKey.set(key, {
          key,
          user: userLower,
          coin: fill.coin,
          tid: fill.tid,
          dir: fill.dir,
          closedPnl: Number.isFinite(pnl) ? pnl : 0,
          tradeTime: fill.time,
          receivedAtMs,
          isTop30Perp: topCoinSet.has(fill.coin),
        });
      }
    },
  });

  const clientB = new ReconnectingWsClient('ConnB-trades', subsB, {
    onLog: log,
    onResubscribed: (ev: ReconnectEvent | null) => {
      if (ev === null && !initialSyncDone) {
        readyClients += 1;
      } else if (ev !== null) {
        // 断线恢复后按 REST clearinghouseState 校准内存持仓，补齐断线缺口
        void syncClearinghouseStates('ConnB-重连校准');
      }
    },
    onMessage: (msg: WsIncomingMessage, receivedAtMs: number) => {
      if (msg.channel !== 'trades') return;
      const trades = msg.data as HlTrade[];
      if (!Array.isArray(trades)) return;

      totalTradeMessages += 1;
      for (const t of trades) {
        // 跳过重连或初次订阅可能重复推送的同 tid
        if (seenTradeTids.has(t.tid)) continue;
        seenTradeTids.add(t.tid);
        if (seenTradeTids.size > 200_000) {
          // 防止长时间运行（如 3600s）集合无限膨胀
          const oldest = seenTradeTids.values().next().value;
          if (oldest !== undefined) seenTradeTids.delete(oldest);
        }

        totalTradeItems += 1;
        if (isValidTradeUsers(t.users)) {
          validUsersItems += 1;
        } else {
          invalidUsersItems += 1;
        }

        if (bufferingTrades) {
          bufferedTrades.push({ trade: t, receivedAtMs });
        } else {
          processMonitoredTrade(t, receivedAtMs);
        }
      }
    },
  });

  clientA.connect();
  clientB.connect();

  // 等待两路 WS 首次订阅均完成确认
  const waitStart = Date.now();
  while (readyClients < 2) {
    if (Date.now() - waitStart > 20_000) {
      throw new Error('等待两路 WS 订阅确认超时 (20s)');
    }
    await sleep(100);
  }

  await syncClearinghouseStates('初始同步');
  initialSyncDone = true;
  // 预留 2s 预热过滤掉建连前后的边界在途成交
  samplingStartMs = Date.now() + 2_000;
  const runStartMs = Date.now();

  log(
    `两路订阅与初始持仓同步就绪，进入正式观测窗口 (${durationSec}s)...`,
  );

  // 4. 安排中途主动断线测试与周期心跳汇总
  const disconnectBAtSec = Math.max(10, Math.floor(durationSec * 0.45));
  const disconnectAAtSec =
    durationSec >= 30 ? Math.max(disconnectBAtSec + 10, Math.floor(durationSec * 0.72)) : -1;
  let triggeredDisconnectB = false;
  let triggeredDisconnectA = false;

  const progressTimer = setInterval(() => {
    const elapsedSec = Math.round((Date.now() - runStartMs) / 1000);
    const msgRate = (totalTradeMessages / Math.max(1, elapsedSec)).toFixed(1);
    const tradeRate = (totalTradeItems / Math.max(1, elapsedSec)).toFixed(1);
    log(
      `[进度 ${elapsedSec}/${durationSec}s] trades消息=${totalTradeMessages} (${msgRate} msg/s), 成交=${totalTradeItems} (${tradeRate}/s), userFills=${totalUserFillEvents}, 命中trades=${tradeHitsByKey.size}`,
    );

    if (!triggeredDisconnectB && elapsedSec >= disconnectBAtSec) {
      triggeredDisconnectB = true;
      clientB.simulateDisconnect();
    }
    if (
      disconnectAAtSec > 0 &&
      !triggeredDisconnectA &&
      elapsedSec >= disconnectAAtSec
    ) {
      triggeredDisconnectA = true;
      clientA.simulateDisconnect();
    }
  }, 15_000);

  // 如果 durationSec 较短（如 20 秒），用独立精确定时器确保主动断线一定触发
  const disconnectBTimer = setTimeout(() => {
    if (!triggeredDisconnectB) {
      triggeredDisconnectB = true;
      clientB.simulateDisconnect();
    }
  }, disconnectBAtSec * 1000);

  const disconnectATimer =
    disconnectAAtSec > 0
      ? setTimeout(() => {
          if (!triggeredDisconnectA) {
            triggeredDisconnectA = true;
            clientA.simulateDisconnect();
          }
        }, disconnectAAtSec * 1000)
      : null;

  await sleep(durationSec * 1000);

  // 采样截止时间设为结束前，随后再保留 3 秒收尾 grace period 以等待在途消息到达
  samplingCutoffMs = Date.now() - 1_500;
  log('观测时间已到，等待 3 秒在途消息收尾后关闭连接...');
  await sleep(3_000);

  clearInterval(progressTimer);
  clearTimeout(disconnectBTimer);
  if (disconnectATimer) clearTimeout(disconnectATimer);
  clientA.closePermanently();
  clientB.closePermanently();

  const totalRunSec = (Date.now() - runStartMs) / 1000;

  // 5. 计算交叉核对、到达时间差、递推分类准确率与吞吐统计
  const parseStatsA = summarizeNumbers(clientA.parseDurationsMs);
  const parseStatsB = summarizeNumbers(clientB.parseDurationsMs);

  let normalWindowFills = 0;
  let normalWindowMatched = 0;
  let normalWindowMissed = 0;
  let downtimeWindowFills = 0;
  let downtimeWindowMatched = 0;
  let downtimeWindowMissed = 0;
  let outOfScopeNonTop30Fills = 0;

  const normalArrivalDiffsMs: number[] = []; // 正常在线窗口: tradesReceivedAt - userFillsReceivedAt
  const allArrivalDiffsMs: number[] = [];
  let dirComparableCount = 0;
  let dirMatchCount = 0;
  const mismatchSamples: Array<{
    key: string;
    coin: string;
    actualDir: string;
    expectedDir: string;
    action: string;
    prevPos: number;
    nextPos: number;
  }> = [];

  for (const fill of userFillsByKey.values()) {
    if (!fill.isTop30Perp) {
      outOfScopeNonTop30Fills += 1;
      continue;
    }

    const tradeHit = tradeHitsByKey.get(fill.key);
    const pred = tracker.predictions.get(fill.key);

    const inDowntime =
      clientA.isInDowntime(fill.receivedAtMs) ||
      clientB.isInDowntime(fill.receivedAtMs);

    if (tradeHit) {
      const diff = tradeHit.receivedAtMs - fill.receivedAtMs;
      allArrivalDiffsMs.push(diff);
      if (!inDowntime) {
        normalArrivalDiffsMs.push(diff);
      }
    }

    // 递推准确率比较（仅对连续无断线污染样本或两边都收到的样本）
    if (pred) {
      dirComparableCount += 1;
      if (pred.expectedDir === fill.dir) {
        dirMatchCount += 1;
      } else if (mismatchSamples.length < 10) {
        mismatchSamples.push({
          key: fill.key,
          coin: fill.coin,
          actualDir: fill.dir,
          expectedDir: pred.expectedDir,
          action: pred.action,
          prevPos: pred.prevPos,
          nextPos: pred.nextPos,
        });
      }
    }

    // 仅统计有效采样窗口（排除前 2 秒预热与结束前 1.5 秒在途边界）
    if (
      fill.receivedAtMs < samplingStartMs ||
      fill.receivedAtMs > samplingCutoffMs
    ) {
      continue;
    }

    if (inDowntime) {
      downtimeWindowFills += 1;
      if (tradeHit) downtimeWindowMatched += 1;
      else downtimeWindowMissed += 1;
    } else {
      normalWindowFills += 1;
      if (tradeHit) normalWindowMatched += 1;
      else normalWindowMissed += 1;
    }
  }

  const diffStats = summarizeNumbers(normalArrivalDiffsMs);
  const allDiffStats = summarizeNumbers(allArrivalDiffsMs);
  const normalMissRatePct =
    normalWindowFills > 0
      ? (normalWindowMissed / normalWindowFills) * 100
      : 0;
  const dirAccuracyPct =
    dirComparableCount > 0 ? (dirMatchCount / dirComparableCount) * 100 : 0;
  const usersIntegrityPct =
    totalTradeItems > 0 ? (validUsersItems / totalTradeItems) * 100 : 0;

  const allReconnects: ReconnectEvent[] = [
    ...clientA.reconnectEvents,
    ...clientB.reconnectEvents,
  ];

  const report = {
    meta: {
      durationTargetSec: durationSec,
      actualRunSec: Number(totalRunSec.toFixed(2)),
      topCoinsCount: topCoins.length,
      monitoredTraders: selectedTraders,
      timestamp: new Date().toISOString(),
    },
    throughputAndParsing: {
      connBTradesMessages: totalTradeMessages,
      connBTradeItems: totalTradeItems,
      msgPerSec: Number((totalTradeMessages / totalRunSec).toFixed(2)),
      tradesPerSec: Number((totalTradeItems / totalRunSec).toFixed(2)),
      parseDurationConnBMs: parseStatsB,
      parseDurationConnAMs: parseStatsA,
    },
    usersFieldIntegrity: {
      totalTradeItems,
      validUsersItems,
      invalidUsersItems,
      integrityPct: Number(usersIntegrityPct.toFixed(4)),
    },
    crossCheck: {
      totalUserFillsRealtime: totalUserFillEvents,
      outOfScopeNonTop30Fills,
      totalClosedPnlUsd: Number(totalClosedPnl.toFixed(4)),
      normalWindow: {
        totalFills: normalWindowFills,
        matched: normalWindowMatched,
        missed: normalWindowMissed,
        missRatePct: Number(normalMissRatePct.toFixed(4)),
      },
      downtimeWindow: {
        totalFills: downtimeWindowFills,
        matched: downtimeWindowMatched,
        missed: downtimeWindowMissed,
      },
      arrivalDiffTradesMinusUserFillsMs: diffStats,
      allWindowArrivalDiffMs: allDiffStats,
    },
    positionTracking: {
      actionCounts: tracker.actionCounts,
      comparableCount: dirComparableCount,
      matchedCount: dirMatchCount,
      accuracyPct: Number(dirAccuracyPct.toFixed(4)),
      mismatchSamples,
    },
    reconnectRecovery: allReconnects,
  };

  const reportPath = resolve(process.cwd(), '.tmp-spike3-report.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');

  console.log('\n==================== Spike 3 实测报告 ====================');
  console.log(`运行时长: ${report.meta.actualRunSec}s (目标 ${durationSec}s)`);
  console.log(
    `监控地址(${selectedTraders.length}): ${selectedTraders.map((t) => `${shortAddr(t.address)}(5m:${t.fillsLast5Min})`).join(', ')}`,
  );
  console.log(
    `全网 Top 30 trades 吞吐: ${totalTradeMessages} 条WS消息 (${report.throughputAndParsing.msgPerSec} msg/s), ${totalTradeItems} 笔成交 (${report.throughputAndParsing.tradesPerSec} trades/s)`,
  );
  console.log(
    `本地 JSON.parse 耗时 (ConnB): avg=${fmtMs(parseStatsB.avg, 4)}, p50=${fmtMs(parseStatsB.p50, 4)}, p95=${fmtMs(parseStatsB.p95, 4)}, max=${fmtMs(parseStatsB.max, 4)}`,
  );
  console.log(
    `users 字段完整性: ${validUsersItems}/${totalTradeItems} (${report.usersFieldIntegrity.integrityPct}%), 异常=${invalidUsersItems}`,
  );
  console.log(
    `交叉核对 (正常在线窗口 Top30永续): 共 ${normalWindowFills} 笔, 匹配 ${normalWindowMatched}, 漏单 ${normalWindowMissed}, 漏单率 ${report.crossCheck.normalWindow.missRatePct}% (另含非Top30成交 ${outOfScopeNonTop30Fills} 笔, 主动断线窗口内成交 ${downtimeWindowFills} 笔/缺失 ${downtimeWindowMissed} 笔)`,
  );
  console.log(
    `两路到达时间差-正常窗口 (trades - userFills, 负值表示trades更快): n=${diffStats.count}, min=${fmtMs(diffStats.min, 1)}, avg=${fmtMs(diffStats.avg, 1)}, p50=${fmtMs(diffStats.p50, 1)}, p95=${fmtMs(diffStats.p95, 1)}, max=${fmtMs(diffStats.max, 1)}`,
  );
  console.log(
    `两路到达时间差-含断线恢复全周期: n=${allDiffStats.count}, p50=${fmtMs(allDiffStats.p50, 1)}, p95=${fmtMs(allDiffStats.p95, 1)}, max=${fmtMs(allDiffStats.max, 1)}`,
  );
  console.log(
    `持仓递推分类统计: open=${tracker.actionCounts.open}, add=${tracker.actionCounts.add}, reduce=${tracker.actionCounts.reduce}, close=${tracker.actionCounts.close}, flip=${tracker.actionCounts.flip}`,
  );
  console.log(
    `持仓递推 vs userFills.dir 准确率: ${dirMatchCount}/${dirComparableCount} (${report.positionTracking.accuracyPct}%)`,
  );
  if (mismatchSamples.length > 0) {
    console.log('不匹配样本前几条:', JSON.stringify(mismatchSamples));
  }
  console.log(`断线重连恢复事件 (${allReconnects.length} 次):`);
  for (const r of allReconnects) {
    console.log(
      `  - ${r.clientName} [${r.reason}] attempt=${r.attempt}, backoff=${r.backoffMs}ms, 总中断=${r.totalDowntimeMs}ms`,
    );
  }
  console.log(`完整 JSON 报告已写入: ${reportPath}`);
  console.log('===========================================================\n');
}

main().catch((err) => {
  console.error('Spike 3 运行异常:', err);
  process.exit(1);
});
