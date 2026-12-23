import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ADMIN_NAV_ITEMS, AdminConsole } from "./App.js";
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import {
  buildApproveProposalPayload,
  buildForceRotateAgentPayload,
  buildReplayDeadLetterPayload,
  buildRuntimeConfigUpdatePayload,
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

describe("admin 治理控制台：6 大模块导航与渲染", () => {
  const snapshot = createAdminSnapshot();

  it("完整暴露 6 大管理模块导航且绑定隔离端口 5281", () => {
    expect(ADMIN_NAV_ITEMS.map((i) => i.id)).toEqual([
      "overview",
      "radar",
      "intel",
      "decision",
      "research",
      "ops",
    ]);
    const html = renderToStaticMarkup(
      <AdminConsole initialModule="overview" initialSnapshot={snapshot} />,
    );
    expect(html).toContain("EchelonFi Admin");
    expect(html).toContain("127.0.0.1:5281");
    expect(html).toContain("系统总览");
    expect(html).toContain("锦鲤雷达");
    expect(html).toContain("情报治理");
    expect(html).toContain("决策与配额");
    expect(html).toContain("研究与审批");
    expect(html).toContain("告警与 DLQ");
    expect(html).not.toMatch(/\/v\d+/i);
  });

  const moduleAssertions: readonly {
    readonly id: AdminModuleId;
    readonly tokens: readonly string[];
  }[] = [
    {
      id: "overview",
      tokens: [
        "gateway",
        "account-vault",
        "copy-engine",
        "worker-bundle",
        "research-bundle",
        "system.disks 双口径磁盘水位监控",
        "system.parts 表行数与压缩比",
        "全量币种全量同步监控",
      ],
    },
    {
      id: "radar",
      tokens: [
        "活跃筛选规则集与权重参数",
        "手动触发复算任务",
        "锦鲤候选池队列与淘汰审计",
        "近 7 天交易笔数不足 20 笔",
      ],
    },
    {
      id: "intel",
      tokens: [
        "数据源注册表",
        "风险分类字典",
        "运行时热配置",
        "ops.runtime_configs 热更新表单",
        "config_hot_reload",
      ],
    },
    {
      id: "decision",
      tokens: [
        "Gemini UTC 自然日配额",
        "prompt_cache 命中率",
        "Prompt Skill 模板列表",
        "decision.prompt_cache",
      ],
    },
    {
      id: "research",
      tokens: ["研究实验轮次与独立评审记录", "提案审批队列", "expected_digest", "审批发布"],
    },
    {
      id: "ops",
      tokens: [
        "运维告警事件列表",
        "DLQ_EVENTS",
        "180d Agent 过期倒计时健康表",
        "强制轮换",
        "零私钥 / 零密文物理隔离展示",
      ],
    },
  ];

  for (const item of moduleAssertions) {
    it(`切换模块 ${item.id} 正常渲染核心内容且零业务版本号`, () => {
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

describe("磁盘水位双口径告警分级色标", () => {
  it("取 ClickHouse 与宿主机 statfs 最小值并正确分级", () => {
    const normal = evaluateDiskWatermark(31.4, 29.8);
    expect(normal.effectiveFreePct).toBe(29.8);
    expect(normal.alertLevel).toBe("normal");
    expect(normal.severity).toBe("OK");
    expect(normal.barClass).toContain("bg-ops-ok");

    const warn = evaluateDiskWatermark(28.0, 22.4);
    expect(warn.effectiveFreePct).toBe(22.4);
    expect(warn.alertLevel).toBe("warning");
    expect(warn.severity).toBe("P2");
    expect(warn.barClass).toContain("bg-ops-p1");

    const low = evaluateDiskWatermark(12.3, 18.0);
    expect(low.effectiveFreePct).toBe(12.3);
    expect(low.alertLevel).toBe("low_watermark");
    expect(low.severity).toBe("P1");
    expect(low.barClass).toContain("bg-orange-500");

    const cb = evaluateDiskWatermark(10.5, 6.2);
    expect(cb.effectiveFreePct).toBe(6.2);
    expect(cb.alertLevel).toBe("circuit_break");
    expect(cb.severity).toBe("P0");
    expect(cb.barClass).toContain("bg-ops-p0");
  });

  it("总览视图中渲染各级别磁盘 data-disk-level 属性与双口径文案", () => {
    const snapshot = createAdminSnapshot();
    const html = renderToStaticMarkup(
      <AdminConsole initialModule="overview" initialSnapshot={snapshot} />,
    );
    expect(html).toContain('data-disk-level="normal"');
    expect(html).toContain('data-disk-level="warning"');
    expect(html).toContain('data-disk-level="low_watermark"');
    expect(html).toContain('data-disk-level="circuit_break"');
    expect(html).toContain("宿主机 statfs");
    expect(html).toContain("ClickHouse 视角");
  });
});

describe("提案审批 expected_digest 二次确认与防篡改", () => {
  it("精确核验 expected_digest，拒绝不匹配或空白值", () => {
    const digest = "sha256:88f3a1c2d4e6b9071a2c3e4f5b6d7a8c";
    expect(verifyExpectedDigest(digest, digest)).toBe(true);
    expect(verifyExpectedDigest(digest, `  ${digest}  `)).toBe(true);
    expect(verifyExpectedDigest(digest, "sha256:tampered")).toBe(false);
    expect(verifyExpectedDigest(digest, "")).toBe(false);
    expect(verifyExpectedDigest("", "")).toBe(false);
  });

  it("二次确认弹窗渲染 expected_digest 核验输入与必填审计备注", () => {
    const digest = "sha256:88f3a1c2d4e6b9071a2c3e4f5b6d7a8c";
    const html = renderToStaticMarkup(
      <ConfirmDialog
        request={{
          title: "审批发布提案：prop-20261221-01",
          description: "必须核对 expected_digest",
          tone: "warning",
          confirmLabel: "确认审批发布",
          expectedDigest: digest,
          requireReason: true,
          onConfirm: () => undefined,
        }}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain(digest);
    expect(html).toContain("expected_digest");
    expect(html).toContain("审计备注（必填）");
    expect(html).toContain("确认审批发布");
  });

  it("构造审批请求载荷包含 decision、expectedDigest 与 reason", () => {
    const payload = buildApproveProposalPayload({
      proposalId: "prop-01",
      expectedDigest: " sha256:abc123 ",
      reason: " 指标核验通过 ",
    });
    expect(payload).toEqual({
      proposalId: "prop-01",
      decision: "PROPOSAL_DECISION_APPROVE",
      expectedDigest: "sha256:abc123",
      reason: "指标核验通过",
    });
  });
});

describe("情报热配置与 DLQ 重放交互契约", () => {
  it("校验 JSON 对象并生成顶层变更摘要", () => {
    expect(validateJsonObject('{"WBTC":"BTC"}').valid).toBe(true);
    expect(validateJsonObject("[1,2,3]").valid).toBe(false);
    expect(validateJsonObject("{bad").valid).toBe(false);

    const summary = summarizeJsonChanges(
      JSON.stringify({ WBTC: "BTC", WETH: "ETH" }),
      JSON.stringify({ WBTC: "BTC", WETH: "ETH", KPEPE: "PEPE" }),
    );
    expect(summary).toContain("KPEPE");
  });

  it("ops.runtime_configs 更新载荷强制走 config_hot_reload", () => {
    const payload = buildRuntimeConfigUpdatePayload({
      configNamespace: "intel.asset_aliases",
      expectedConfigDigest: "sha256:old",
      payloadJson: '{"WBTC":"BTC"}',
      reason: "补充映射",
    });
    expect(payload.applyMode).toBe("config_hot_reload");
    expect(payload.expectedConfigDigest).toBe("sha256:old");
    expect(payload.configNamespace).toBe("intel.asset_aliases");
  });

  it("DLQ 重放与 Agent 强制轮换载荷携带幂等键", () => {
    const replay = buildReplayDeadLetterPayload({
      deadLetterId: "dlq-501",
      note: "下游恢复",
      idempotencyKey: "idem-dlq-501",
    });
    expect(replay).toEqual({
      deadLetterId: "dlq-501",
      idempotencyKey: "idem-dlq-501",
      note: "下游恢复",
    });

    const rotate = buildForceRotateAgentPayload({
      accountId: "acct-019",
      executionNetwork: "NETWORK_MODE_MAINNET",
      reason: "临期轮换",
      idempotencyKey: "idem-rot-019",
    });
    expect(rotate).toEqual({
      accountId: "acct-019",
      executionNetwork: "NETWORK_MODE_MAINNET",
      reason: "临期轮换",
      idempotencyKey: "idem-rot-019",
    });
  });
});

describe("180d Agent 健康表无敏感字段红线", () => {
  it("拒绝并阻断任何私钥/密文/助记词字段", () => {
    const leaked = {
      accountId: "acct-bad",
      executionNetwork: "NETWORK_MODE_MAINNET",
      walletAddressMasked: "0x1111…2222",
      agentAddressMasked: "0x3333…4444",
      renewState: "active",
      expiresAtMs: Date.now() + 1000,
      lastRotatedAtMs: Date.now(),
      consecutiveFailures: 0,
      privateKey: "0xdeadbeef",
      encryptedKey: "base64:xxxx",
    } as unknown as AgentHealthView;

    expect(findForbiddenAgentFields(leaked as unknown as Record<string, unknown>)).toEqual([
      "privateKey",
      "encryptedKey",
    ]);
    expect(() => sanitizeAgentList([leaked])).toThrow(/禁止字段/);
  });

  it("渲染的运维告警与 Agent 视图 HTML 不含私钥或密文敏感词", () => {
    const snapshot = createAdminSnapshot();
    const html = renderToStaticMarkup(
      <AdminConsole
        initialModule="ops"
        initialSnapshot={snapshot}
        initialNowMs={snapshot.observedAtMs}
      />,
    );
    expect(html).not.toMatch(
      /privateKey|private_key|encryptedKey|encrypted_key|mnemonic|seedPhrase/i,
    );
    const cd = formatRemainingCountdown(
      snapshot.observedAtMs + 2 * 24 * 3_600_000 + 4 * 3_600_000,
      snapshot.observedAtMs,
    );
    expect(cd.tier).toBe("urgent");
    expect(cd.label).toBe("2 天 4 小时");
  });
});

describe("Wave 2A：零 Mock 回退、数字等级映射与 JWT 解析", () => {
  it("默认未传 initialSnapshot 时展示空态与登录后操作限制", () => {
    const html = renderToStaticMarkup(<AdminConsole initialModule="overview" />);
    expect(html).toContain("待登录");
    expect(html).toContain("暂无服务健康实例数据");
    expect(html).toContain("暂无后端数据 / 待接入全量币种同步汇总接口");
    expect(html).not.toContain("staging_tmp");
  });

  it("mapTaxonomySeverity 正确映射后端数字等级 0/1/2/3 与语义文本", () => {
    expect(mapTaxonomySeverity("3")).toEqual({ severity: "P0", label: "P0 (3)" });
    expect(mapTaxonomySeverity("2")).toEqual({ severity: "P1", label: "P1 (2)" });
    expect(mapTaxonomySeverity("1")).toEqual({ severity: "P2", label: "P2 (1)" });
    expect(mapTaxonomySeverity("0")).toEqual({ severity: "P2", label: "常规 (0)" });
    expect(mapTaxonomySeverity("P0")).toEqual({ severity: "P0", label: "P0" });
    expect(mapTaxonomySeverity("P1")).toEqual({ severity: "P1", label: "P1" });
  });

  it("evaluateDiskWatermark 在宿主机 statfs 未采集时退回 ClickHouse 口径", () => {
    const ev = evaluateDiskWatermark(18.5, null);
    expect(ev.effectiveFreePct).toBe(18.5);
    expect(ev.alertLevel).toBe("warning");
    expect(ev.severity).toBe("P2");
  });

  it("decodeJwtPayload 正确解析 base64url JWT claims 并拒绝非法令牌", () => {
    const encode = (obj: object) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
    const token = `${encode({ alg: "RS256" })}.${encode({
      sub: "ops-1",
      wallet_address: "0xabc",
      roles: ["admin"],
      exp: 1800000000,
    })}.sig`;
    expect(decodeJwtPayload(token)).toEqual({
      sub: "ops-1",
      walletAddress: "0xabc",
      roles: ["admin"],
      expMs: 1800000000000,
    });
    expect(decodeJwtPayload("not-a-jwt")).toBeNull();
  });

  it("空快照中各模块均显式展示待接入/空态提示且 discarded 死信不再误显待处理", () => {
    const empty = createEmptyAdminSnapshot(1_700_000_000_000);
    expect(
      renderToStaticMarkup(<AdminConsole initialModule="radar" initialSnapshot={empty} />),
    ).toContain("暂无后端数据 / 待接入锦鲤候选池管理查询接口");
    expect(
      renderToStaticMarkup(<AdminConsole initialModule="decision" initialSnapshot={empty} />),
    ).toContain("暂无后端数据 / 待接入配额接口");

    const withDiscarded = {
      ...empty,
      deadLetters: [
        {
          id: "dlq-disc",
          eventId: "evt-1",
          originalStream: "CMD_WORK",
          originalSubject: "cmd.test",
          consumerName: "cg",
          contractDigest: "sha256:00",
          schemaFingerprint: "fp",
          failureReason: "bad",
          deliverCount: 5,
          status: "discarded" as const,
          replayedBy: "",
          createdAtMs: 1_700_000_000_000,
          replayedAtMs: 0,
        },
      ],
    };
    const opsHtml = renderToStaticMarkup(
      <AdminConsole initialModule="ops" initialSnapshot={withDiscarded} />,
    );
    expect(opsHtml).toContain("已丢弃");
    expect(opsHtml).not.toContain("待处理");
  });
});
