import type { OpenSlippageBand } from "@echelonfi/proto-client";
import type {
  BacktestStagePreset,
  BacktestTradeRecord,
  CopyOperationRecord,
  DecisionDetailRecord,
  IntelEventRecord,
  KlineCandle,
  MacroIndexItem,
  StreamNotification,
  WhaleCandidate,
} from "../types/terminal.js";

const NOW_MS = Date.UTC(2026, 11, 21, 10, 30, 0);

/**
 * 演示用锦鲤原始池（包含 1 条反作弊淘汰账号与 1 条低频账号，仅用于验证过滤逻辑）。
 * 页面雷达默认通过 filterEligibleTraders() 严格剔除。
 */
export const DEMO_RAW_WHALE_POOL: readonly WhaleCandidate[] = [
  {
    address: "0x7fda83e2b19a04c81f62e39a4099c4d180e24316",
    tier: "S",
    style: "balanced",
    trades7d: 48,
    tradesPerDay: 6.9,
    winRate: 0.684,
    sampleTrades: 184,
    profitFactor: 2.34,
    returnRatio: 0.428,
    maxDrawdownRatio: 0.082,
    copyabilityScore: 92.4,
    activeCoins: ["BTC", "ETH", "SOL"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0x3bc91a77e45f902d11b8ce228940af12d6c88904",
    tier: "S",
    style: "aggressive",
    trades7d: 96,
    tradesPerDay: 13.7,
    winRate: 0.592,
    sampleTrades: 312,
    profitFactor: 1.96,
    returnRatio: 0.614,
    maxDrawdownRatio: 0.146,
    copyabilityScore: 88.7,
    activeCoins: ["SOL", "BTC", "HYPE"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0x91e4f05c82aa137e4c51b9d03e7428c619ab5521",
    tier: "A",
    style: "conservative",
    trades7d: 26,
    tradesPerDay: 3.7,
    winRate: 0.721,
    sampleTrades: 129,
    profitFactor: 2.78,
    returnRatio: 0.219,
    maxDrawdownRatio: 0.041,
    copyabilityScore: 86.2,
    activeCoins: ["BTC", "ETH"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0xa42d6b18f3e90c752b418ad63e190f8c7412e309",
    tier: "A",
    style: "balanced",
    trades7d: 39,
    tradesPerDay: 5.6,
    winRate: 0.635,
    sampleTrades: 148,
    profitFactor: 1.84,
    returnRatio: 0.296,
    maxDrawdownRatio: 0.074,
    copyabilityScore: 83.5,
    activeCoins: ["ETH", "ARB", "BTC"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0x55f0c821a7d39b44e0126f983c7b4a2e61d90f11",
    tier: "A",
    style: "aggressive",
    trades7d: 64,
    tradesPerDay: 9.1,
    winRate: 0.548,
    sampleTrades: 215,
    profitFactor: 1.62,
    returnRatio: 0.372,
    maxDrawdownRatio: 0.138,
    copyabilityScore: 79.1,
    activeCoins: ["SOL", "SUI", "ETH"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0xc8819e02d4173a55f6b29d401e8c37a95b602488",
    tier: "B",
    style: "conservative",
    trades7d: 22,
    tradesPerDay: 3.1,
    winRate: 0.667,
    sampleTrades: 87,
    profitFactor: 2.05,
    returnRatio: 0.164,
    maxDrawdownRatio: 0.036,
    copyabilityScore: 76.8,
    activeCoins: ["BTC", "ETH"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0x20d4b716f8e23c90a5417be39d0621fc8a7501c3",
    tier: "B",
    style: "balanced",
    trades7d: 31,
    tradesPerDay: 4.4,
    winRate: 0.602,
    sampleTrades: 96,
    profitFactor: "Infinity",
    returnRatio: 0.185,
    maxDrawdownRatio: 0.068,
    copyabilityScore: 74.3,
    activeCoins: ["ETH", "SOL"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0x67e903a5c28d4f119b7032ae5d148cb290f63472",
    tier: "B",
    style: "aggressive",
    trades7d: 53,
    tradesPerDay: 7.6,
    winRate: 0.528,
    sampleTrades: 161,
    profitFactor: 1.49,
    returnRatio: 0.241,
    maxDrawdownRatio: 0.119,
    copyabilityScore: 71.6,
    activeCoins: ["BTC", "SOL", "DOGE"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0xdead000000000000000000000000000000009999",
    tier: "B",
    style: "aggressive",
    trades7d: 88,
    tradesPerDay: 12.5,
    winRate: 0.91,
    sampleTrades: 92,
    profitFactor: 9.9,
    returnRatio: 1.24,
    maxDrawdownRatio: 0.01,
    copyabilityScore: 12.0,
    activeCoins: ["XYZ"],
    status: "eliminated",
    antiCheatPassed: false,
    rulesetHash: "9f2a1d84e3b0c715",
  },
  {
    address: "0x11aa22bb33cc44dd55ee66ff77889900aabbcc12",
    tier: "B",
    style: "conservative",
    trades7d: 9,
    tradesPerDay: 1.3,
    winRate: 0.7,
    sampleTrades: 21,
    profitFactor: 1.8,
    returnRatio: 0.06,
    maxDrawdownRatio: 0.03,
    copyabilityScore: 60.0,
    activeCoins: ["BTC"],
    status: "active",
    antiCheatPassed: true,
    rulesetHash: "9f2a1d84e3b0c715",
  },
];

function buildDecisionDetail(
  seed: number,
  coin: string,
  side: "BUY" | "SELL",
  action: "follow" | "skip",
  band: OpenSlippageBand,
  bps: number,
  traderShort: string,
  price: number,
): DecisionDetailRecord {
  const cacheHit = seed % 3 === 0;
  const latencyMs = cacheHit ? 14 + (seed % 9) : 148 + (seed % 85);
  const spreadBps = 2.4 + (seed % 5) * 0.6;
  const fundingBps = ((seed % 7) - 2) * 0.8;
  const promptText = [
    `[信号上下文] 锦鲤 ${traderShort} 触发 ${coin} ${side === "BUY" ? "开多" : "开空"} 信号`,
    `参考成交价: $${price.toFixed(2)} | 当前盘口点差: ${spreadBps.toFixed(1)} bps | 资金费率: ${fundingBps.toFixed(1)} bps/8h`,
    "[量化约束] 严格以结构化 JSON 输出 action 与 slippage_band，严禁使用自然语言兜底",
    "[评分维度] 1. 短期趋势动量是否延续 2. 追价风险是否可控 3. 近期波动率与插针概率 4. 与组合现有敞口是否同向叠加",
  ].join("\n");

  const responsePayload = {
    action,
    slippage_band: band,
    max_open_slippage_bps: action === "follow" ? bps : 0,
    confidence: action === "follow" ? Number((0.71 + (seed % 20) * 0.01).toFixed(2)) : 0.34,
    checks: {
      momentum_aligned: action === "follow",
      orderbook_depth_ok: action === "follow",
      funding_crowded: action !== "follow",
      anti_knife_safe: true,
    },
    reason:
      action === "follow"
        ? `${coin} 突破前高且盘口深度充足，建议在 ${band} 档位（≤${bps} bps）内跟随开仓`
        : `${coin} 短时资金费率偏高且追价偏移扩大，跳过本次开仓以保护组合回撤`,
  };

  return {
    decisionId: `dec-${seed.toString(36)}-${coin.toLowerCase()}`,
    signalId: `sig-${9000 + seed}`,
    coin,
    side,
    action,
    slippageBand: band,
    maxOpenSlippageBps: action === "follow" ? bps : 0,
    cacheHit,
    latencyMs,
    degradedToRuleLayer: false,
    modelName: "gemini-flash-decision",
    promptText,
    responseJson: JSON.stringify(responsePayload, null, 2),
    decidedAtMs: NOW_MS - seed * 600_000,
  };
}

export const DEMO_COPY_OPERATIONS: readonly CopyOperationRecord[] = [
  {
    id: "op-1001",
    subscriptionId: "sub-demo-main",
    traderAddress: "0x7fda83e2b19a04c81f62e39a4099c4d180e24316",
    coin: "BTC",
    side: "BUY",
    leg: "OPEN",
    price: 96420.5,
    size: 0.042,
    notionalUsd: 4049.66,
    realizedPnlUsd: 118.4,
    slippageBps: 18,
    status: "filled",
    executedAtMs: NOW_MS - 360_000,
    decision: buildDecisionDetail(
      1,
      "BTC",
      "BUY",
      "follow",
      "normal",
      50,
      "0x7fda...24316",
      96420.5,
    ),
  },
  {
    id: "op-1002",
    subscriptionId: "sub-demo-main",
    traderAddress: "0x3bc91a77e45f902d11b8ce228940af12d6c88904",
    coin: "SOL",
    side: "BUY",
    leg: "OPEN",
    price: 214.8,
    size: 14.5,
    notionalUsd: 3114.6,
    realizedPnlUsd: 0,
    slippageBps: 0,
    status: "skipped",
    executedAtMs: NOW_MS - 980_000,
    decision: buildDecisionDetail(2, "SOL", "BUY", "skip", "reject", 0, "0x3bc9...88904", 214.8),
  },
  {
    id: "op-1003",
    subscriptionId: "sub-demo-main",
    traderAddress: "0x7fda83e2b19a04c81f62e39a4099c4d180e24316",
    coin: "ETH",
    side: "SELL",
    leg: "CLOSE",
    price: 3428.2,
    size: 1.12,
    notionalUsd: 3839.58,
    realizedPnlUsd: 86.25,
    slippageBps: 12,
    status: "filled",
    executedAtMs: NOW_MS - 1_620_000,
    decision: buildDecisionDetail(
      3,
      "ETH",
      "SELL",
      "follow",
      "tight",
      30,
      "0x7fda...24316",
      3428.2,
    ),
  },
  {
    id: "op-1004",
    subscriptionId: "sub-demo-main",
    traderAddress: "0x91e4f05c82aa137e4c51b9d03e7428c619ab5521",
    coin: "BTC",
    side: "SELL",
    leg: "OPEN",
    price: 97110.0,
    size: 0.035,
    notionalUsd: 3398.85,
    realizedPnlUsd: -24.1,
    slippageBps: 27,
    status: "filled",
    executedAtMs: NOW_MS - 2_400_000,
    decision: buildDecisionDetail(
      4,
      "BTC",
      "SELL",
      "follow",
      "wide",
      100,
      "0x91e4...b5521",
      97110.0,
    ),
  },
];

export const DEMO_MACRO_INDICES: readonly MacroIndexItem[] = [
  {
    indexKey: "dxy_pulse",
    displayName: "美元强弱指数",
    value: "106.42",
    changeValue: "-0.31",
    publishedAtMs: NOW_MS - 1_800_000,
  },
  {
    indexKey: "perp_funding_avg",
    displayName: "主流永续资金费率",
    value: "+0.014%",
    changeValue: "+0.003%",
    publishedAtMs: NOW_MS - 900_000,
  },
  {
    indexKey: "stablecoin_flow",
    displayName: "稳定币净流入 (24h)",
    value: "+$418M",
    changeValue: "+12.4%",
    publishedAtMs: NOW_MS - 2_400_000,
  },
  {
    indexKey: "volatility_regime",
    displayName: "BTC 隐含波动率",
    value: "52.8",
    changeValue: "-1.9",
    publishedAtMs: NOW_MS - 600_000,
  },
];

export const DEMO_INTEL_EVENTS: readonly IntelEventRecord[] = [
  {
    eventId: "intel-1",
    category: "链上资金",
    severity: "high",
    title: "主流交易所 USDC 净流出加速，永续合约保证金沉淀抬升",
    summary:
      "过去 6 小时内大额稳定币持续向链上衍生品清算层迁移，主流币盘口买一深度较昨日均值提升约 18%。",
    coins: ["BTC", "ETH"],
    source: "链上态势摘要",
    publishedAtMs: NOW_MS - 720_000,
  },
  {
    eventId: "intel-2",
    category: "宏观利率",
    severity: "medium",
    title: "海外利率预期微调，风险资产日内波动率维持温和收敛",
    summary: "美债短端收益率回落带动美元脉冲走弱，高流动性头部资产表现明显优于长尾山寨。",
    coins: ["BTC", "SOL"],
    source: "宏观观察快讯",
    publishedAtMs: NOW_MS - 2_200_000,
  },
  {
    eventId: "intel-3",
    category: "交易所动态",
    severity: "medium",
    title: "Hyperliquid 主流币永续未平仓量创季度新高，资金费率结构分化",
    summary:
      "BTC 与 ETH 费率维持中性，部分高 Beta 币种多头拥挤度上升，建议开启决策模型过滤追高风险。",
    coins: ["SOL", "HYPE", "ARB"],
    source: "衍生品结构日报",
    publishedAtMs: NOW_MS - 4_600_000,
  },
  {
    eventId: "intel-4",
    category: "行业研报",
    severity: "low",
    title: "高胜率趋势交易员近期普遍缩短平均持仓时长至 4 小时以内",
    summary:
      "统计样本显示在震荡偏强行情中，宽滑点追价策略期望值为负，分档位限价跟随显著改善盈亏比。",
    coins: ["BTC", "ETH", "SOL"],
    source: "量化策略周记",
    publishedAtMs: NOW_MS - 9_200_000,
  },
  {
    eventId: "intel-5",
    category: "监管政策",
    severity: "low",
    title: "多地合规框架明确机构稳定币托管审计细则，市场情绪偏稳",
    summary: "短期未出现突发流动性冲击，机构资金延续分批建仓节奏。",
    coins: ["ETH", "BTC"],
    source: "合规动态摘编",
    publishedAtMs: NOW_MS - 14_400_000,
  },
];

export const DEMO_STREAM_NOTIFICATIONS: readonly StreamNotification[] = [
  {
    eventId: "ev-demo-1003",
    topic: "copy.fill",
    kind: "payload",
    message: "ETH 平多成交均价 $3,428.20，已实现盈亏 +$86.25（滑点 12 bps）",
    emittedAtMs: NOW_MS - 1_620_000,
  },
  {
    eventId: "ev-demo-1002",
    topic: "decision.eval",
    kind: "payload",
    message: "SOL 开多信号被快速决策模型过滤（原因：资金费率拥挤）",
    emittedAtMs: NOW_MS - 980_000,
  },
  {
    eventId: "ev-demo-1001",
    topic: "copy.fill",
    kind: "payload",
    message: "BTC 开多成交均价 $96,420.50，启用标准追价档位 (≤50 bps)",
    emittedAtMs: NOW_MS - 360_000,
  },
];

export function generateBacktestDataset(
  traders: readonly string[],
  stage: BacktestStagePreset,
  initialEquity: number,
): { candles: readonly KlineCandle[]; trades: readonly BacktestTradeRecord[] } {
  const defaultTrader =
    DEMO_RAW_WHALE_POOL[0]?.address ?? "0x7fda83e2b19a04c81f62e39a4099c4d180e24316";
  const pool = traders.length > 0 ? traders : [defaultTrader];
  const barCount = stage === "7d" ? 42 : stage === "1m" ? 60 : stage === "3m" ? 72 : 80;
  const stepSec = stage === "7d" ? 14_400 : stage === "1m" ? 43_200 : 86_400;
  const startSec = Math.floor(NOW_MS / 1000) - barCount * stepSec;

  const candles: KlineCandle[] = [];
  let price = 91800;
  for (let i = 0; i < barCount; i += 1) {
    const wave = Math.sin(i * 0.42) * 620 + Math.cos(i * 0.19) * 340 + (i % 5 === 0 ? 480 : -110);
    const open = price;
    const close = Math.max(82000, Math.round((open + wave) * 100) / 100);
    const high = Math.round((Math.max(open, close) + 280 + (i % 4) * 95) * 100) / 100;
    const low = Math.round((Math.min(open, close) - 260 - (i % 3) * 110) * 100) / 100;
    candles.push({
      time: startSec + i * stepSec,
      open,
      high,
      low,
      close,
    });
    price = close;
  }

  const trades: BacktestTradeRecord[] = [];
  let equityBlind = initialEquity;
  let equityModel = initialEquity;
  const bands: readonly { band: OpenSlippageBand; bps: number }[] = [
    { band: "tight", bps: 30 },
    { band: "normal", bps: 50 },
    { band: "wide", bps: 100 },
  ];

  const tradeIndices = [2, 5, 8, 11, 14, 17, 20, 23, 27, 30, 34, 38];
  const validIndices = tradeIndices.filter((idx) => idx < candles.length);

  validIndices.forEach((candleIdx, idx) => {
    const candle = candles[candleIdx];
    const trader = pool[idx % pool.length] ?? defaultTrader;
    const bandFallback: { band: OpenSlippageBand; bps: number } = { band: "normal", bps: 50 };
    if (!candle) {
      return;
    }
    const traderShort = `${trader.slice(0, 6)}...${trader.slice(-5)}`;
    const side: "BUY" | "SELL" = idx % 2 === 0 ? "BUY" : "SELL";
    const isTrap = idx === 2 || idx === 6 || idx === 9;
    const action: "follow" | "skip" = isTrap ? "skip" : "follow";
    const bandChoice =
      action === "follow"
        ? (bands[idx % bands.length] ?? bandFallback)
        : { band: "reject" as const, bps: 0 };

    const notionalFactor = 0.018 * (idx % 3 === 0 ? 1.3 : 1);
    const blindDelta = isTrap
      ? -Math.round(initialEquity * (0.019 + (idx % 2) * 0.006))
      : Math.round(initialEquity * (notionalFactor * (idx === 4 ? -0.5 : 1.05)));
    const modelDelta = isTrap ? 0 : Math.round(blindDelta * (blindDelta > 0 ? 1.08 : 0.85));

    equityBlind = Math.max(100, Math.round((equityBlind + blindDelta) * 100) / 100);
    equityModel = Math.max(100, Math.round((equityModel + modelDelta) * 100) / 100);

    const coin = idx % 4 === 1 ? "ETH" : idx % 4 === 2 ? "SOL" : "BTC";
    const size = coin === "BTC" ? 0.045 : coin === "ETH" ? 1.25 : 18.4;

    trades.push({
      seq: idx + 1,
      tradeId: `bt-${idx + 1}`,
      traderAddress: trader,
      coin,
      side,
      action,
      price: candle.close,
      size,
      pnlWithoutModelUsd: blindDelta,
      pnlWithModelUsd: modelDelta,
      equityBlindUsd: equityBlind,
      equityModelUsd: equityModel,
      slippageBps: action === "follow" ? Math.min(bandChoice.bps, 16 + idx * 2) : 0,
      executedAtMs: candle.time * 1000,
      timestampSec: candle.time,
      decision: buildDecisionDetail(
        idx + 10,
        coin,
        side,
        action,
        bandChoice.band,
        bandChoice.bps,
        traderShort,
        candle.close,
      ),
    });
  });

  return { candles, trades };
}
