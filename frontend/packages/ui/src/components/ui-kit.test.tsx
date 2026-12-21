import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppShell } from "./AppShell.js";
import { RiskBadge, StyleBadge } from "./Badges.js";
import { buildTradeSeriesMarkers, CandlestickTradeChart } from "./CandlestickTradeChart.js";
import { DataTable, type DataTableColumn } from "./DataTable.js";
import { computeEquitySpread, EquityCompareChart } from "./EquityCompareChart.js";
import { MetricCard } from "./MetricCard.js";
import {
  formatPromptResponseJson,
  formatSlippageBandLabel,
  PromptDetailDrawer,
} from "./PromptDetailDrawer.js";

describe("AppShell", () => {
  it("渲染品牌区、导航项、顶栏状态徽标与操作槽位", () => {
    const html = renderToStaticMarkup(
      <AppShell
        brand={<span>EchelonFi</span>}
        navItems={[
          { id: "radar", label: "锦鲤雷达", active: true },
          { id: "copy", label: "智能跟单" },
        ]}
        topBarTitle="交易终端"
        statusBadge={<span>WS 已连接</span>}
        topBarActions={<span>12,500 USDC</span>}
      >
        <div>主内容</div>
      </AppShell>,
    );

    expect(html).toContain("EchelonFi");
    expect(html).toContain("锦鲤雷达");
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("WS 已连接");
    expect(html).toContain("12,500 USDC");
    expect(html).toContain("主内容");
  });
});

describe("MetricCard", () => {
  it("渲染等宽 tabular-nums 大号数字、涨跌对比与子标签", () => {
    const html = renderToStaticMarkup(
      <MetricCard
        label="策略净值"
        value="$24,890.50"
        delta="+14.2%"
        deltaTone="up"
        sublabel="近 30 天累计收益"
      />,
    );

    expect(html).toContain("策略净值");
    expect(html).toContain("$24,890.50");
    expect(html).toContain("tabular-nums");
    expect(html).toContain("+14.2%");
    expect(html).toContain("text-terminal-up");
    expect(html).toContain("近 30 天累计收益");
  });
});

describe("StyleBadge & RiskBadge", () => {
  it("正确渲染锦鲤风格徽标与告警等级徽标", () => {
    expect(renderToStaticMarkup(<StyleBadge style="aggressive" />)).toContain("激进");
    expect(renderToStaticMarkup(<StyleBadge style="balanced" />)).toContain("均衡");
    expect(renderToStaticMarkup(<StyleBadge style="conservative" />)).toContain("保守");

    const p0 = renderToStaticMarkup(<RiskBadge level="P0" />);
    const p1 = renderToStaticMarkup(<RiskBadge level="P1" />);
    const p2 = renderToStaticMarkup(<RiskBadge level="P2" />);
    expect(p0).toContain("P0 熔断");
    expect(p0).toContain("text-terminal-down");
    expect(p1).toContain("P1 高危");
    expect(p1).toContain("text-terminal-warn");
    expect(p2).toContain("P2 提示");
    expect(p2).toContain("text-terminal-info");
  });
});

describe("DataTable", () => {
  interface Row {
    id: string;
    symbol: string;
    pnl: number;
  }

  const columns: readonly DataTableColumn<Row>[] = [
    { key: "symbol", header: "交易对", render: (r) => r.symbol },
    { key: "pnl", header: "盈亏", numeric: true, render: (r) => `${r.pnl.toFixed(2)}` },
  ];

  it("数值列自动右对齐并启用等宽 tabular-nums", () => {
    const html = renderToStaticMarkup(
      <DataTable
        columns={columns}
        rows={[{ id: "1", symbol: "BTC-PERP", pnl: 128.5 }]}
        rowKey={(r) => r.id}
      />,
    );

    expect(html).toContain("BTC-PERP");
    expect(html).toContain("128.50");
    expect(html).toContain("text-right");
    expect(html).toContain("tabular-nums");
  });

  it("支持空态文案与加载骨架态", () => {
    const emptyHtml = renderToStaticMarkup(
      <DataTable columns={columns} rows={[]} rowKey={(r) => r.id} emptyText="当前无持仓" />,
    );
    expect(emptyHtml).toContain("当前无持仓");

    const loadingHtml = renderToStaticMarkup(
      <DataTable columns={columns} rows={[]} rowKey={(r) => r.id} loading skeletonRows={3} />,
    );
    expect(loadingHtml).toContain("animate-pulse");
  });
});

describe("PromptDetailDrawer", () => {
  it("关闭时不渲染内容", () => {
    const html = renderToStaticMarkup(
      <PromptDetailDrawer open={false} detail={null} onClose={() => {}} />,
    );
    expect(html).toBe("");
  });

  it("打开时完整展示提示词原文、格式化 JSON、缓存命中、耗时与追价档位", () => {
    const html = renderToStaticMarkup(
      <PromptDetailDrawer
        open={true}
        onClose={() => {}}
        detail={{
          title: "BTC-PERP 跟单决策详情",
          subtitle: "sig-2026-001",
          prompt: "评估 BTC 多单突破信号与资金费率风险",
          rawResponse: '{"action":"follow","confidence":0.87}',
          cacheHit: true,
          latencyMs: 42,
          slippageBand: "normal",
          slippageBps: 50,
          modelName: "gemini-flash",
        }}
      />,
    );

    expect(html).toContain("BTC-PERP 跟单决策详情");
    expect(html).toContain("评估 BTC 多单突破信号与资金费率风险");
    expect(html).toContain("&quot;action&quot;: &quot;follow&quot;");
    expect(html).toContain("命中缓存");
    expect(html).toContain("42 ms");
    expect(html).toContain("标准 (&lt;0.5%) · 50 bps");
    expect(html).toContain("gemini-flash");
  });

  it("纯函数正确格式化异常 JSON 与追价档位", () => {
    expect(formatPromptResponseJson("plain text")).toBe("plain text");
    expect(formatPromptResponseJson({ ok: true })).toContain('"ok": true');
    expect(formatSlippageBandLabel("wide", 100)).toBe("宽松 (<1.0%) · 100 bps");
    expect(formatSlippageBandLabel(undefined, 30)).toBe("0.30% (30 bps)");
  });
});

describe("CandlestickTradeChart & EquityCompareChart", () => {
  it("buildTradeSeriesMarkers 按时间升序排序并正确区分买卖方向", () => {
    const markers = buildTradeSeriesMarkers([
      { time: 200, side: "sell", text: "平多" },
      { time: 100, side: "buy", text: "开多" },
    ]);

    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({
      time: 100,
      position: "belowBar",
      shape: "arrowUp",
      color: "#10b981",
      text: "开多",
    });
    expect(markers[1]).toMatchObject({
      time: 200,
      position: "aboveBar",
      shape: "arrowDown",
      color: "#f43f5e",
      text: "平多",
    });
  });

  it("CandlestickTradeChart SSR 渲染标题、图例与空态提示", () => {
    const html = renderToStaticMarkup(
      <CandlestickTradeChart bars={[]} title="BTC-PERP · 15m" emptyText="等待 K 线载入" />,
    );
    expect(html).toContain("BTC-PERP · 15m");
    expect(html).toContain("买入");
    expect(html).toContain("卖出");
    expect(html).toContain("等待 K 线载入");
  });

  it("computeEquitySpread 与 EquityCompareChart 正确计算并展示 Alpha 差值", () => {
    const baseline = [
      { time: 1, value: 10000 },
      { time: 2, value: 10500 },
    ];
    const modelAssisted = [
      { time: 1, value: 10000 },
      { time: 2, value: 11550 },
    ];

    const spread = computeEquitySpread(baseline, modelAssisted);
    expect(spread.diff).toBe(1050);
    expect(spread.diffPct).toBeCloseTo(10, 4);

    const html = renderToStaticMarkup(
      <EquityCompareChart baseline={baseline} modelAssisted={modelAssisted} />,
    );
    expect(html).toContain("无模型盲跟");
    expect(html).toContain("带快速决策模型");
    expect(html).toContain("+$1,050.00 (+10.00%)");
    expect(html).toContain("text-terminal-up");
  });
});
