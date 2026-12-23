import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ADMIN_NAV_ITEMS, AdminConsole } from "./App.js";
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import { PipelineModule } from "./components/PipelineModule.js";
import { ProgressTrack } from "./components/ProgressTrack.js";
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

describe("admin 作战大屏：5 大核心板块导航与渲染", () => {
  const snapshot = createAdminSnapshot();

  it("完整暴露 5 大板块导航且软下线研究与审批", () => {
    expect(ADMIN_NAV_ITEMS.map((i) => i.id)).toEqual([
      "overview",
      "revenue",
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
    expect(html).toContain("采集与数据");
    expect(html).toContain("锦鲤雷达");
    expect(html).toContain("运维与风控");
    expect(html).not.toContain("研究与审批");
    expect(html).not.toMatch(/\/v\d+/i);
  });

  const moduleAssertions: readonly {
    readonly id: AdminModuleId;
    readonly tokens: readonly string[];
  }[] = [
    {
      id: "overview",
      tokens: [
        "主网 Builder Fee",
        "成交回报暂无记录",
        "核心服务呼吸灯矩阵",
        "gateway",
        "account-vault",
        "copy-engine",
        "采集管线与雷达进度速览",
        "队列与告警态势",
      ],
    },
    {
      id: "revenue",
      tokens: [
        "MAINNET · 正式主网",
        "TESTNET · 联调测试网",
        "账面 Builder Fee",
        "链上实收（Referral）",
        "成交回报暂无记录",
        "链上账户健康与用户授权覆盖",
        "修改主网收款配置",
      ],
    },
    {
      id: "pipeline",
      tokens: [
        "采集管线进度",
        "情报源与分类",
        "存储与磁盘水位",
        "全量合约 K 线 (15m/1h/4h)",
        "无界流式任务",
        "collector.sync_watermarks",
      ],
    },
    {
      id: "radar",
      tokens: [
        "L2 候选预筛积压清理进度",
        "本轮锦鲤池复算进度",
        "L0 → L5 锦鲤筛选漏斗",
        "Top 淘汰原因（点击下钻）",
        "近 7 天交易笔数不足 20 笔",
        "候选交易者列表与淘汰审计",
      ],
    },
    {
      id: "ops",
      tokens: [
        "常驻任务 Valkey 秒级心跳",
        "Outbox 投递与回测队列",
        "NATS JetStream 流与消费者积压",
        "运维告警事件列表",
        "DLQ_EVENTS",
      ],
    },
  ];

  for (const item of moduleAssertions) {
    it(`切换板块 ${item.id} 正常渲染核心内容且零业务版本号`, () => {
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
      expect(html).not.toMatch(/\/v\d+/i);
    });
  }
});

describe("ProgressTrack 有分母真实进度与无分母流动脉动条", () => {
  it("有分母时显示精确分子/分母与百分比", () => {
    const html = renderToStaticMarkup(
      <ProgressTrack
        label="K线同步"
        completed={42}
        denominator={100}
        hasDenominator={true}
        unit="pair"
        status="running"
        ratePerMin={12}
      />,
    );
    expect(html).toContain('data-progress-bounded="true"');
    expect(html).toContain("42.0%");
    expect(html).toContain("12.0/min");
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
    expect(html).toContain("无界流式任务");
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
  it("取 ClickHouse 与宿主机 statfs 最小值并正确分级", () => {
    expect(evaluateDiskWatermark(31.4, 29.8).alertLevel).toBe("normal");
    expect(evaluateDiskWatermark(28.0, 22.4).alertLevel).toBe("warning");
    expect(evaluateDiskWatermark(12.3, 18.0).alertLevel).toBe("low_watermark");
    expect(evaluateDiskWatermark(10.5, 6.2).alertLevel).toBe("circuit_break");
    expect(evaluateDiskWatermark(18.5, null).effectiveFreePct).toBe(18.5);
  });

  it("PipelineModule 渲染支持双口径与零 FINAL", () => {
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

describe("确认弹窗、载荷契约与 Agent 零敏感字段红线", () => {
  it("精确核验 expected_digest", () => {
    const digest = "sha256:88f3a1c2d4e6b9071a2c3e4f5b6d7a8c";
    expect(verifyExpectedDigest(digest, ` ${digest} `)).toBe(true);
    expect(verifyExpectedDigest(digest, "sha256:tampered")).toBe(false);

    const html = renderToStaticMarkup(
      <ConfirmDialog
        request={{
          title: "审批确认",
          description: "核对 digest",
          tone: "warning",
          confirmLabel: "确认",
          expectedDigest: digest,
          requireReason: true,
          onConfirm: () => undefined,
        }}
        onClose={() => undefined}
      />,
    );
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

  it("阻断 Agent 私钥/密文字段并正确渲染空态", () => {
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
    expect(radarHtml).toContain("暂无后端漏斗统计数据");

    expect(mapTaxonomySeverity("3")).toEqual({ severity: "P0", label: "P0 (3)" });
    expect(formatRemainingCountdown(1_700_000_000_000 + 2 * 86_400_000 + 4 * 3_600_000, 1_700_000_000_000).label).toBe(
      "2 天 4 小时",
    );
  });
});
