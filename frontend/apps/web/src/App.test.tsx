import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TerminalWorkspace } from "./App.js";
import { BacktestPanel } from "./components/BacktestPanel.js";
import { CopyConsolePanel } from "./components/CopyConsolePanel.js";
import { DecisionDetailDrawer } from "./components/DecisionDetailDrawer.js";
import { IntelStreamPanel } from "./components/IntelStreamPanel.js";
import { RadarPanel } from "./components/RadarPanel.js";
import {
  filterEligibleTraders,
  formatProfitFactor,
  isFullEthAddress,
  mapIntelCategory,
  mapIntelSeverity,
  mapIntelTitle,
  shortenAddress,
} from "./lib/format.js";
import { splitSignature } from "./lib/hlActions.js";
import { parseHlAccountState } from "./lib/hlInfo.js";
import {
  DEMO_COPY_OPERATIONS,
  DEMO_INTEL_EVENTS,
  DEMO_MACRO_INDICES,
  DEMO_RAW_WHALE_POOL,
  DEMO_STREAM_NOTIFICATIONS,
} from "./lib/mockData.js";
import { listBacktestOperations } from "./lib/api.js";
import { buildCleanWsUrl } from "./lib/ws.js";

describe("web 格式化与过滤规则", () => {
  it("正确缩短以太坊钱包地址", () => {
    expect(shortenAddress("0x7fda83e2b19a04c81f62e39a4099c4d180e24316")).toBe("0x7fda...24316");
    expect(shortenAddress("0x7fda...24316")).toBe("0x7fda...24316");
    expect(shortenAddress("")).toBe("--");
  });

  it("有限盈亏比严禁输出 ∞ / Infinity / NaN", () => {
    expect(formatProfitFactor(2.345)).toBe("2.35");
    expect(formatProfitFactor(Number.POSITIVE_INFINITY)).toBe("--");
    expect(formatProfitFactor("Infinity")).toBe("--");
    expect(formatProfitFactor("∞")).toBe("--");
    expect(formatProfitFactor(Number.NaN)).toBe("--");
    expect(formatProfitFactor(null)).toBe("--");
  });

  it("过滤掉反作弊淘汰账号与近 7 天交易少于 20 笔的账号", () => {
    const eligible = filterEligibleTraders(DEMO_RAW_WHALE_POOL);
    expect(eligible.length).toBeGreaterThan(0);
    for (const trader of eligible) {
      expect(trader.status).toBe("active");
      expect(trader.antiCheatPassed).toBe(true);
      expect(trader.trades7d).toBeGreaterThanOrEqual(20);
    }
    expect(eligible.some((t) => t.address.includes("0xdead"))).toBe(false);
    expect(eligible.some((t) => t.trades7d !== null && t.trades7d < 20)).toBe(false);
  });

  it("正确校验完整 40 位 hex 地址并映射真实情报枚举与数字等级", () => {
    expect(isFullEthAddress("0x7fda83e2b19a04c81f62e39a4099c4d180e24316")).toBe(true);
    expect(isFullEthAddress("0x7fda...24316")).toBe(false);
    expect(mapIntelCategory("regulatory_enforcement")).toBe("监管政策");
    expect(mapIntelCategory("etf_or_institutional_flow")).toBe("链上资金");
    expect(mapIntelCategory("exchange_or_protocol_hack")).toBe("交易所动态");
    expect(mapIntelSeverity("3")).toBe("high");
    expect(mapIntelSeverity("1")).toBe("medium");
    expect(mapIntelSeverity("0")).toBe("low");
    expect(mapIntelTitle("etf_or_institutional_flow", "BTC")).toContain("ETF");
  });
});

describe("web 顶栏与极简三步引导", () => {
  it("未登录展示连接钱包与纯非托管三步引导条", () => {
    const html = renderToStaticMarkup(<TerminalWorkspace />);
    expect(html).toContain("EchelonFi");
    expect(html).toContain("连接钱包");
    expect(html).toContain("登录(SIWE)");
    expect(html).toContain("授权交易(无提币权)");
    expect(html).toContain("一键跟单");
    expect(html).toContain("纯非托管架构");
    expect(html).toContain("Testnet");
    expect(html).toContain("Mainnet");
    expect(html).not.toMatch(/\/v\d+/i);
  });

  it("登录后常驻展示缩略主地址、全局资金收益栏与主钱包 USDC 余额", () => {
    const html = renderToStaticMarkup(
      <TerminalWorkspace
        initialNetwork="mainnet"
        initialSession={{
          accessToken: "jwt-sample",
          walletAddress: "0x8a42c19d70e5b31a4c9f6e8d12b4a709c3e5f812",
          expiresAtMs: Date.now() + 60_000,
          mode: "live",
        }}
        initialFundingAccount={{
          accountId: "acc-1",
          role: "funding",
          address: "0x8a42c19d70e5b31a4c9f6e8d12b4a709c3e5f812",
          executionNetwork: "NETWORK_MODE_MAINNET",
          availableUsdc: 12480.5,
          marginUsedUsdc: 0,
          provisioned: true,
        }}
      />,
    );
    expect(html).toContain("0x8a42...5f812");
    expect(html).toContain("我的钱包 USDC (MAINNET)");
    expect(html).toContain("$12,480.50");
    expect(html).toContain('data-testid="account-balance-bar"');
    expect(html).toContain('data-testid="balance-bar-agent-status"');
    expect(html).toContain("MAINNET");
  });

  it("splitSignature 正确解析 65 字节 EIP-712 签名为 Hyperliquid r/s/v", () => {
    const rHex = "11".repeat(32);
    const sHex = "22".repeat(32);
    const parsed = splitSignature(`0x${rHex}${sHex}01`);
    expect(parsed.r).toBe(`0x${rHex}`);
    expect(parsed.s).toBe(`0x${sHex}`);
    expect(parsed.v).toBe(28);
  });

  it("正确解析 Hyperliquid 现货+永续余额与实时持仓快照", () => {
    const state = parseHlAccountState(
      "mainnet",
      "0x8a42c19d70e5b31a4c9f6e8d12b4a709c3e5f812",
      {
        marginSummary: { accountValue: "5.25", totalMarginUsed: "1.5" },
        withdrawable: "3.75",
        assetPositions: [
          {
            position: {
              coin: "BTC",
              szi: "0.01",
              entryPx: "95000",
              positionValue: "960",
              unrealizedPnl: "10.5",
              liquidationPx: "82000",
              leverage: { value: 5 },
            },
          },
          { position: { coin: "ETH", szi: "0" } },
        ],
      },
      { balances: [{ coin: "USDC", total: "3.10" }] },
    );
    expect(state.spotUsdc).toBeCloseTo(3.1);
    expect(state.perpAccountValue).toBeCloseTo(5.25);
    expect(state.totalUsdc).toBeCloseTo(8.35);
    expect(state.positions).toHaveLength(1);
    expect(state.positions[0]).toMatchObject({ coin: "BTC", side: "LONG", unrealizedPnl: 10.5 });
  });
});

const ELIGIBLE_SAMPLE = filterEligibleTraders(DEMO_RAW_WHALE_POOL);
const FIRST_ADDR = ELIGIBLE_SAMPLE[0]?.address ?? "";
const SECOND_ADDR = ELIGIBLE_SAMPLE[1]?.address ?? "";
const FIRST_DECISION = DEMO_COPY_OPERATIONS[0]?.decision;

describe("web 锦鲤池雷达", () => {
  it("展示缩短地址、风格标签、无 ∞ 盈亏比，并剔除 eliminated 异常账号", () => {
    const html = renderToStaticMarkup(
      <RadarPanel
        rawWhales={DEMO_RAW_WHALE_POOL}
        selectedAddresses={[FIRST_ADDR]}
        onToggleSelect={() => undefined}
        onClearSelection={() => undefined}
        onSendToCopy={() => undefined}
        onSendToBacktest={() => undefined}
      />,
    );
    expect(html).toContain("近 7 天交易 ≥ 20 笔");
    expect(html).toContain("0x7fda...24316");
    expect(html).toContain("激进");
    expect(html).toContain("均衡");
    expect(html).toContain("保守");
    expect(html).toContain("加入智能跟单");
    expect(html).toContain("加入历史回测");
    expect(html).not.toContain("0xdead");
    expect(html).not.toContain("eliminated");
    expect(html).not.toContain("∞");
    expect(html).not.toContain("Infinity");
    expect(html).not.toContain("NaN");
  });
});

describe("web 一键智能跟单控制台", () => {
  it("按比例跟随模式自动隐藏「单笔开仓保证金」输入框", () => {
    const html = renderToStaticMarkup(
      <CopyConsolePanel
        eligibleWhales={ELIGIBLE_SAMPLE}
        selectedAddresses={[FIRST_ADDR, SECOND_ADDR]}
        activeSubscription={null}
        operations={DEMO_COPY_OPERATIONS}
        initialSizingMode="proportional"
        onStartSubscription={async () => undefined}
        onPauseSubscription={() => undefined}
        onStopAndCloseAll={async () => undefined}
        onViewDecision={() => undefined}
      />,
    );
    expect(html).toContain("跟随目标锦鲤");
    expect(html).toContain("按比例跟随");
    expect(html).toContain('data-testid="copy-pnl-overview"');
    expect(html).toContain("累计已实现盈亏");
    expect(html).toContain("实时未实现盈亏");
    expect(html).not.toContain('data-testid="fixed-margin-field"');
    expect(html).not.toContain("单笔开仓保证金");
    expect(html).toContain("查看详情");
  });

  it("固定保证金模式显示「单笔开仓保证金」输入框", () => {
    const html = renderToStaticMarkup(
      <CopyConsolePanel
        eligibleWhales={ELIGIBLE_SAMPLE}
        selectedAddresses={[FIRST_ADDR]}
        activeSubscription={null}
        operations={DEMO_COPY_OPERATIONS}
        initialSizingMode="fixed_margin"
        onStartSubscription={async () => undefined}
        onPauseSubscription={() => undefined}
        onStopAndCloseAll={async () => undefined}
        onViewDecision={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="fixed-margin-field"');
    expect(html).toContain("单笔开仓保证金 (USDC)");
  });
});

describe("web 多锦鲤组合历史回测看板", () => {
  it("进入页面绝不自动开跑，且交易记录表严格置于 K 线看板上方", () => {
    const html = renderToStaticMarkup(
      <BacktestPanel
        eligibleWhales={ELIGIBLE_SAMPLE}
        selectedAddresses={[FIRST_ADDR, SECOND_ADDR]}
        onUpdateTraders={() => undefined}
        onViewDecision={() => undefined}
      />,
    );
    expect(html).toContain("待手动启动");
    expect(html).toContain("开始组合回测");
    expect(html).toContain("尚未启动回测");
    expect(html).toContain("无模型盲跟");
    expect(html).toContain("带快速决策模型");
    expect(html).toContain("Alpha 收益差");
    expect(html).toContain("未启用决策模型");
    expect(html).toContain("无模型盲跟权益曲线".slice(0, 4));
    expect(html).toContain("已禁用任何假数据回放");
    expect(html).toContain('aria-valuenow="0"');

    const tradesIdx = html.indexOf('data-testid="backtest-trades-section"');
    const klineIdx = html.indexOf('data-testid="backtest-kline-section"');
    expect(tradesIdx).toBeGreaterThan(-1);
    expect(klineIdx).toBeGreaterThan(-1);
    expect(tradesIdx).toBeLessThan(klineIdx);
  });
});

describe("web 决策详情抽屉", () => {
  it("打开时完整展示真实 Prompt 原文、模型 JSON 响应、缓存命中、耗时与追价档位", () => {
    if (!FIRST_DECISION) {
      throw new Error("缺少决策样本");
    }
    const html = renderToStaticMarkup(
      <DecisionDetailDrawer decision={FIRST_DECISION} onClose={() => undefined} />,
    );
    expect(html).toContain('data-testid="decision-detail-drawer"');
    expect(html).toContain("真实提示词 (Prompt 原文)");
    expect(html).toContain("模型反馈 (JSON 响应)");
    expect(html).toContain("[信号上下文]");
    expect(html).toContain("slippage_band");
    expect(html).toContain("标准 (50 bps / 0.5%)");
    expect(html).toContain(`${FIRST_DECISION.latencyMs} ms`);
    expect(html).toContain("未命中 (MISS)");
    expect(html).toContain("gemini-decision-2");
  });
});

describe("web 市场情报与 WS 安全地址", () => {
  it("正确渲染脱敏资讯列表与实时流安全提示", () => {
    const html = renderToStaticMarkup(
      <IntelStreamPanel
        macroIndices={DEMO_MACRO_INDICES}
        events={DEMO_INTEL_EVENTS}
        streamState="connected"
        notifications={DEMO_STREAM_NOTIFICATIONS}
      />,
    );
    expect(html).toContain("市场情报与脱敏资讯");
    expect(html).toContain("WS 已连接");
    expect(html).toContain("加密实时推送连接");
  });

  it("buildCleanWsUrl 绝不在 URL Query 中拼接令牌", () => {
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      value: { location: { protocol: "http:", host: "127.0.0.1:5280" } },
      configurable: true,
    });
    try {
      const wsUrl = buildCleanWsUrl();
      expect(wsUrl).toBe("ws://127.0.0.1:5280/ws/stream");
      expect(wsUrl).not.toContain("?");
      expect(wsUrl).not.toContain("token");
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: origWindow,
        configurable: true,
      });
    }
  });
});

describe("web listBacktestOperations 真实字段映射与过滤", () => {
  it("正确分离盲跟与模型权益/盈亏，过滤非交易事件，并使用真实历史时间戳与买卖方向", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          operations: [
            {
              seq: 1,
              eventType: "state_changed",
              payloadJson: JSON.stringify({ from: "", to: "created" }),
              createdAtMs: 1797931680000,
            },
            {
              seq: 2,
              eventType: "trade_simulated",
              coin: "BTC",
              action: "skip",
              px: "0",
              sz: "0",
              realizedPnlUsdc: "12.5",
              payloadJson: JSON.stringify({
                signal_id: "sig-1",
                timestamp_ms: 1797361097000,
                trader_address: "0x33433b869303070b3f8ac600e268ce134ca90a36",
                coin: "BTC",
                side: "A",
                signal_px: "95000",
                model_action: "skip",
                model_slippage_band: "reject",
                model_degraded: false,
                model_trade_pnl_usdc: "0",
                model_equity_usdc: "10000",
                blind_trade_pnl_usdc: "250.5",
                blind_equity_usdc: "10250.5",
                blind_position_size: "0.2",
              }),
              createdAtMs: 1797931681000,
            },
            {
              seq: 3,
              eventType: "completed",
              payloadJson: JSON.stringify({ processed_events: 1 }),
              createdAtMs: 1797931682000,
            },
          ],
          pagination: { hasMore: false },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    try {
      const trades = await listBacktestOperations("tok", "job-1", 10000);
      expect(trades).toHaveLength(1);
      const t = trades[0];
      expect(t?.coin).toBe("BTC");
      expect(t?.side).toBe("SELL");
      expect(t?.action).toBe("skip");
      expect(t?.price).toBe(95000);
      expect(t?.executedAtMs).toBe(1797361097000);
      expect(t?.equityBlindUsd).toBe(10250.5);
      expect(t?.equityModelUsd).toBe(10000);
      expect(t?.pnlWithoutModelUsd).toBe(250.5);
      expect(t?.pnlWithModelUsd).toBe(0);
      expect(t?.decision.slippageBand).toBe("reject");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
