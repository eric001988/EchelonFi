import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TerminalWorkspace } from "./App.js";
import { BacktestPanel } from "./components/BacktestPanel.js";
import { CopyConsolePanel } from "./components/CopyConsolePanel.js";
import { DecisionDetailDrawer } from "./components/DecisionDetailDrawer.js";
import { IntelStreamPanel } from "./components/IntelStreamPanel.js";
import { RadarPanel } from "./components/RadarPanel.js";
import { filterEligibleTraders, formatProfitFactor, shortenAddress } from "./lib/format.js";
import {
  DEMO_COPY_OPERATIONS,
  DEMO_INTEL_EVENTS,
  DEMO_MACRO_INDICES,
  DEMO_RAW_WHALE_POOL,
  DEMO_STREAM_NOTIFICATIONS,
} from "./lib/mockData.js";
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
    expect(eligible.some((t) => t.trades7d < 20)).toBe(false);
  });
});

describe("web 顶栏与极简三步引导", () => {
  it("未登录展示连接钱包与极简三步静默引导条", () => {
    const html = renderToStaticMarkup(<TerminalWorkspace />);
    expect(html).toContain("EchelonFi");
    expect(html).toContain("连接钱包");
    expect(html).toContain("1. 开户");
    expect(html).toContain("2. 充值");
    expect(html).toContain("3. 一键跟单");
    expect(html).toContain("后台静默自动处理");
    expect(html).not.toMatch(/\/v\d+/i);
  });

  it("登录后常驻展示缩略主地址与 USDC 资金账户余额", () => {
    const html = renderToStaticMarkup(
      <TerminalWorkspace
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
          availableUsdc: 12480.5,
          marginUsedUsdc: 0,
          provisioned: true,
        }}
      />,
    );
    expect(html).toContain("0x8a42...5f812");
    expect(html).toContain("USDC 资金账户");
    expect(html).toContain("$12,480.50");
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
    expect(html).toContain("弃用决策模型");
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
    expect(html).toContain("StreamTicket + AuthFrame");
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
