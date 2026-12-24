import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ADMIN_NAV_ITEMS, AdminConsole } from "./App.js";
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import { PipelineModule } from "./components/PipelineModule.js";
import { ProgressTrack } from "./components/ProgressTrack.js";
import { RuntimeConfigEditor } from "./components/RuntimeConfigEditor.js";
import {
  buildApproveProposalPayload,
  buildBuilderFeeSignMessage,
  buildForceRotateAgentPayload,
  buildReplayDeadLetterPayload,
  buildRuntimeConfigUpdatePayload,
  buildUpdateBuilderFeePayload,
  isBuilderFeeNamespace,
  validateBuilderAddressDraft,
} from "./lib/adminApi.js";
import {
  formatDiscoverySource,
  formatRadarReason,
  formatServiceName,
  summarizeRuntimeConfigChanges,
} from "./lib/adminLabels.js";
import type { AdminModuleId, AgentHealthView } from "./lib/adminTypes.js";
import {
  decodeJwtPayload,
  evaluateDiskWatermark,
  findForbiddenAgentFields,
  formatRemainingCountdown,
  mapTaxonomySeverity,
  sanitizeAgentList,
  summarizeJsonChanges,
  validateJsonObject,
  verifyExpectedDigest,
} from "./lib/adminUtils.js";
import { createAdminSnapshot, createEmptyAdminSnapshot } from "./lib/mockData.js";

describe("admin 作战大屏：7 大核心板块自然中文导航与渲染", () => {
  const snapshot = createAdminSnapshot();

  it("完整暴露 7 大板块导航且软下线研究与审批", () => {
    expect(ADMIN_NAV_ITEMS.map((i) => i.id)).toEqual([
      "overview",
      "revenue",
      "copytrade",
      "backtest",
      "pipeline",
      "radar",
      "ops",
    ]);
    const html = renderToStaticMarkup(
      <AdminConsole initialModule="overview" initialSnapshot={snapshot} />,
    );
    expect(html).toContain("EchelonFi Admin");
    expect(html).toContain("127.0.0.1:5281");
    expect(html).toContain("作战总览");
    expect(html).toContain("盈利与费率");
    expect(html).toContain("跟单实况");
    expect(html).toContain("历史回测");
    expect(html).toContain("采集与数据");
    expect(html).toContain("锦鲤雷达");
    expect(html).toContain("运维与风控");
    expect(html).not.toContain("研究与审批");
    expect(html).not.toMatch(/\/v\d+/i);
  });

  const moduleAssertions: readonly {
    readonly id: AdminModuleId;
    readonly tokens: readonly string[];
    readonly forbidden?: readonly string[];
  }[] = [
    {
      id: "overview",
      tokens: [
        "主网服务费收益",
        "成交回报暂无记录",
        "核心服务运行状态矩阵",
        "统一网关服务",
        "账户与密钥金库",
        "智能跟单引擎",
        "数据采集与雷达进度速览",
        "后台任务与告警态势",
      ],
      forbidden: ["Outbox 待发", "NATS 总积压", "Build SHA"],
    },
    {
      id: "revenue",
      tokens: [
        "正式主网",
        "测试网（联调）",
        "账面服务费收入",
        "链上实收返佣",
        "已回执 12 笔成交",
        "测试网服务费收款设置",
        "收款账户健康与用户授权率",
        "修改测试网收款设置",
      ],
      forbidden: ["active_address", "fee_tenths_bps", "NETWORK_MODE_"],
    },
    {
      id: "copytrade",
      tokens: [
        "实盘与测试网跟单全链路记录永久留存",
        "全站跟单订阅",
        "累计带单信号",
        "下单指令流水",
        "真实成交回报",
        "全站跟单明细视图",
        "正向（锦鲤）",
      ],
      forbidden: ["fixed_amount", "circuit_broken", "NETWORK_MODE_"],
    },
    {
      id: "backtest",
      tokens: [
        "全站用户的历史回测配置、逐笔模拟轨迹与 AI 决策缓存永久留存",
        "累计回测资产总数",
        "实时回测队列",
        "逐笔模拟交易轨迹",
        "AI 决策缓存沉淀",
        "全站历史回测资产库",
        "33,707",
        "2,182",
        "组合回测-1位锦鲤",
      ],
      forbidden: ["config_snapshot", "summary_metrics", "total_prompt_cache_entries"],
    },
    {
      id: "pipeline",
      tokens: [
        "数据采集进度",
        "情报源与运行参数",
        "数据库与磁盘空间",
        "全量合约 K 线 (15m/1h/4h)",
        "持续流式任务",
        "各分片同步时间进度",
      ],
      forbidden: ["collector.sync_watermarks", "system.disks", "system.parts"],
    },
    {
      id: "radar",
      tokens: [
        "候选交易者初筛清理进度",
        "本轮锦鲤池自动复算进度",
        "锦鲤筛选漏斗",
        "主要淘汰原因（点击筛选名单）",
        "近 7 天交易不足 20 笔（不活跃）",
        "候选交易者名单与淘汰原因",
      ],
      forbidden: ["inactive_below_20_trades_7d", "hl_leaderboard", "trades_slice_funnel", "l2_pruned"],
    },
    {
      id: "ops",
      tokens: [
        "后台常驻服务实时动态",
        "可靠消息投递队列（Outbox）",
        "历史回测资产与实时队列已独立升格为一级菜单",
        "内部消息通道积压情况",
        "系统告警记录",
        "失败消息待重放列表",
      ],
      forbidden: ["DLQ_EVENTS", "Valkey 秒级心跳"],
    },
  ];

  for (const item of moduleAssertions) {
    it(`切换板块 ${item.id} 使用自然中文且零业务版本号`, () => {
      const html = renderToStaticMarkup(
        <AdminConsole
          initialModule={item.id}
          initialSnapshot={snapshot}
          initialNowMs={snapshot.observedAtMs}
        />,
      );
      for (const token of item.tokens) {
        expect(html).toContain(token);
      }
      const visibleText = html.replace(/value="[^"]*"/g, "");
      for (const bad of item.forbidden ?? []) {
        expect(visibleText).not.toContain(bad);
      }
      expect(html).not.toMatch(/\/v\d+/i);
    });
  }
});

describe("自然中文词典与可视化参数表单", () => {
  it("正确映射雷达淘汰原因、来源与服务名", () => {
    expect(formatRadarReason("inactive_below_20_trades_7d")).toBe("近 7 天交易不足 20 笔（不活跃）");
    expect(formatRadarReason("l2_mm_high_maker_ratio")).toBe("挂单占比过高（疑似做市商）");
    expect(formatDiscoverySource("hl_leaderboard")).toBe("Hyperliquid 官方榜单");
    expect(formatDiscoverySource("trades_slice_funnel")).toBe("全网大额成交实时捕获");
    expect(formatServiceName("trade-collector")).toBe("行情与交易采集");
  });

  it("RuntimeConfigEditor 渲染中文表单而非默认裸 JSON 文本框", () => {
    const html = renderToStaticMarkup(
      <RuntimeConfigEditor
        runtimeConfigs={[
          {
            configNamespace: "collector.traders.runtime",
            configDigest: "sha256:abcdef123456",
            applyMode: "config_hot_reload",
            payloadJson: JSON.stringify({
              enabled: true,
              concurrency: 5,
              backfill_days: 90,
              sync_interval_sec: 60,
            }),
            isActive: true,
            status: "active",
            description: "交易者同步",
            updatedBy: "migration_seed",
            reason: "init",
            activatedAtMs: 1_700_000_000_000,
            createdAtMs: 1_700_000_000_000,
          },
        ]}
        onRequestConfirm={() => undefined}
        onSaveRuntimeConfig={async () => undefined}
      />,
    );
    expect(html).toContain("交易者数据同步设置");
    expect(html).toContain("并发抓取线程数");
    expect(html).toContain("历史数据回补天数");
    expect(html).toContain("查看底层参数（高级排查）");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("config_hot_reload");

    const diff = summarizeRuntimeConfigChanges(
      "collector.traders.runtime",
      JSON.stringify({ enabled: true, concurrency: 5 }),
      JSON.stringify({ enabled: false, concurrency: 8 }),
    );
    expect(diff).toContain("开启自动同步：开启 → 关闭");
    expect(diff).toContain("并发抓取线程数：5 个并发 → 8 个并发");
  });
});

describe("ProgressTrack 有分母真实进度与无分母流动脉动条", () => {
  it("有分母时显示精确分子/分母与百分比", () => {
    const html = renderToStaticMarkup(
      <ProgressTrack
        label="K线同步"
        completed={42}
        denominator={100}
        hasDenominator={true}
        unit="组"
        status="running"
        ratePerMin={12}
      />,
    );
    expect(html).toContain('data-progress-bounded="true"');
    expect(html).toContain("42.0%");
    expect(html).toContain("12.0/分");
  });

  it("零星重试态保持正常蓝绿色进度条并温和标注重试中", () => {
    const html = renderToStaticMarkup(
      <ProgressTrack
        label="交易者历史成交 Fills"
        completed={5376}
        denominator={6561}
        hasDenominator={true}
        unit="地址"
        status="retrying"
        failedCount={5}
        lastError="EOF"
      />,
    );
    expect(html).toContain("运行中（零星重试）");
    expect(html).toContain("重试中 5");
    expect(html).toContain("偶发波动，优先重试中：");
    expect(html).not.toContain("bg-ops-p0");
  });

  it("无分母时显示流动脉动条且绝不伪造百分比", () => {
    const html = renderToStaticMarkup(
      <ProgressTrack
        label="成交切片 WS"
        completed={5000}
        denominator={0}
        hasDenominator={false}
        unit="条"
        status="running"
      />,
    );
    expect(html).toContain('data-progress-bounded="false"');
    expect(html).toContain("ops-shimmer-bar");
    expect(html).toContain("持续流式任务");
    expect(html).not.toContain("%");
  });
});

describe("Builder Fee 地址校验、签名原文与命名空间隔离", () => {
  it("拦截零地址、销毁地址、错误格式及跨网络地址复用", () => {
    expect(validateBuilderAddressDraft("0x123").valid).toBe(false);
    expect(
      validateBuilderAddressDraft("0x0000000000000000000000000000000000000000").valid,
    ).toBe(false);
    expect(
      validateBuilderAddressDraft("0x000000000000000000000000000000000000dEaD").valid,
    ).toBe(false);
    expect(
      validateBuilderAddressDraft(
        "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f",
        "0xAC53CF01F29C2DAF227BC7D0A1E9581D328C7D1F",
      ).valid,
    ).toBe(false);
    expect(
      validateBuilderAddressDraft("0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f").valid,
    ).toBe(true);
  });

  it("签名原文绑定 network、activeAddress 与 expectedConfigDigest", () => {
    const msg = buildBuilderFeeSignMessage({
      network: "mainnet",
      enabled: true,
      activeAddress: "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f",
      feeTenthsBps: 50,
      graceDays: 60,
      forceRevokePrevious: false,
      expectedConfigDigest: "sha256:abc",
      timestampIso: "2026-12-23T00:00:00.000Z",
    });
    expect(msg).toContain("mainnet");
    expect(msg).toContain("0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f");
    expect(msg).toContain("sha256:abc");

    const payload = buildUpdateBuilderFeePayload({
      executionNetwork: "NETWORK_MODE_TESTNET",
      enabled: true,
      activeAddress: " 0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f ",
      feeTenthsBps: 50,
      graceDays: 60,
      forceRevokePrevious: false,
      expectedConfigDigest: "sha256:abc",
      reason: "测试网切换收款地址测试",
      adminSignMessage: msg,
      adminSignature: "0xdead",
      idempotencyKey: "bf-1",
    });
    expect(payload.activeAddress).toBe("0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f");
    expect(payload.idempotencyKey).toBe("bf-1");
  });

  it("识别 engine.builder_fee.* 命名空间用于通用配置隔离", () => {
    expect(isBuilderFeeNamespace("engine.builder_fee.mainnet")).toBe(true);
    expect(isBuilderFeeNamespace("engine.builder_fee.testnet")).toBe(true);
    expect(isBuilderFeeNamespace("intel.asset_aliases")).toBe(false);
  });
});

describe("磁盘水位双口径告警分级色标", () => {
  it("取数据库与宿主机可用空间最小值并正确分级", () => {
    expect(evaluateDiskWatermark(31.4, 29.8).alertLevel).toBe("normal");
    expect(evaluateDiskWatermark(28.0, 22.4).alertLevel).toBe("warning");
    expect(evaluateDiskWatermark(12.3, 18.0).alertLevel).toBe("low_watermark");
    expect(evaluateDiskWatermark(10.5, 6.2).alertLevel).toBe("circuit_break");
    expect(evaluateDiskWatermark(18.5, null).effectiveFreePct).toBe(18.5);
  });

  it("PipelineModule 渲染正常", () => {
    const snapshot = createAdminSnapshot();
    const html = renderToStaticMarkup(
      <PipelineModule
        pipelines={snapshot.runtimeActivity?.pipelines ?? []}
        watermarks={snapshot.watermarks}
        disks={snapshot.disks}
        tables={snapshot.tables}
        intelSources={snapshot.intelSources}
        intelTaxonomies={snapshot.intelTaxonomies}
        runtimeConfigs={snapshot.runtimeConfigs}
        onRequestConfirm={() => undefined}
        onSaveRuntimeConfig={async () => undefined}
      />,
    );
    expect(html).toContain("全量合约 K 线");
  });
});

describe("确认弹窗、载荷契约与密钥零泄露红线", () => {
  it("精确核验指纹并渲染中文确认弹窗", () => {
    const digest = "sha256:88f3a1c2d4e6b9071a2c3e4f5b6d7a8c";
    expect(verifyExpectedDigest(digest, ` ${digest} `)).toBe(true);
    expect(verifyExpectedDigest(digest, "sha256:tampered")).toBe(false);

    const html = renderToStaticMarkup(
      <ConfirmDialog
        request={{
          title: "保存确认",
          description: "核对校验指纹",
          tone: "warning",
          confirmLabel: "确认保存",
          expectedDigest: digest,
          requireReason: true,
          onConfirm: () => undefined,
        }}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain("防并发冲突指纹核验");
    expect(html).toContain(digest);
  });

  it("校验 JSON 对象、载荷与 JWT claims", () => {
    expect(validateJsonObject('{"WBTC":"BTC"}').valid).toBe(true);
    expect(validateJsonObject("[1,2,3]").valid).toBe(false);
    expect(summarizeJsonChanges('{"A":1}', '{"A":1,"B":2}')).toContain("B");
    expect(
      buildApproveProposalPayload({ proposalId: "p1", expectedDigest: "d", reason: "ok" }).decision,
    ).toBe("PROPOSAL_DECISION_APPROVE");
    expect(
      buildRuntimeConfigUpdatePayload({
        configNamespace: "intel.asset_aliases",
        expectedConfigDigest: "d",
        payloadJson: "{}",
        reason: "ok",
      }).applyMode,
    ).toBe("config_hot_reload");
    expect(
      buildReplayDeadLetterPayload({ deadLetterId: "d1", note: "ok", idempotencyKey: "k1" })
        .idempotencyKey,
    ).toBe("k1");
    expect(
      buildForceRotateAgentPayload({
        accountId: "a1",
        executionNetwork: "NETWORK_MODE_MAINNET",
        reason: "ok",
        idempotencyKey: "k2",
      }).idempotencyKey,
    ).toBe("k2");

    const encode = (obj: object) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
    const token = `${encode({ alg: "RS256" })}.${encode({
      sub: "ops-1",
      wallet_address: "0xabc",
      roles: ["admin"],
      exp: 1800000000,
    })}.sig`;
    expect(decodeJwtPayload(token)?.roles).toEqual(["admin"]);
    expect(decodeJwtPayload("invalid")).toBeNull();
  });

  it("阻断私钥/密文字段并正确渲染空态", () => {
    const leaked = {
      accountId: "acct-bad",
      executionNetwork: "NETWORK_MODE_MAINNET",
      walletAddressMasked: "0x1…2",
      agentAddressMasked: "0x3…4",
      renewState: "active",
      expiresAtMs: Date.now() + 1000,
      lastRotatedAtMs: Date.now(),
      consecutiveFailures: 0,
      privateKey: "0xdead",
    } as unknown as AgentHealthView;
    expect(findForbiddenAgentFields(leaked as unknown as Record<string, unknown>)).toEqual([
      "privateKey",
    ]);
    expect(() => sanitizeAgentList([leaked])).toThrow(/禁止字段/);

    const empty = createEmptyAdminSnapshot(1_700_000_000_000);
    const overviewHtml = renderToStaticMarkup(<AdminConsole initialModule="overview" />);
    expect(overviewHtml).toContain("待登录");
    expect(overviewHtml).toContain("暂无服务健康实例数据");

    const radarHtml = renderToStaticMarkup(
      <AdminConsole initialModule="radar" initialSnapshot={empty} />,
    );
    expect(radarHtml).toContain("暂无漏斗统计数据");

    expect(mapTaxonomySeverity("3")).toEqual({ severity: "P0", label: "紧急" });
    expect(
      formatRemainingCountdown(
        1_700_000_000_000 + 2 * 86_400_000 + 4 * 3_600_000,
        1_700_000_000_000,
      ).label,
    ).toBe("2 天 4 小时");
  });
});
