import { Button, Card, StatusBadge } from "@echelonfi/ui";
import {
  AlertOctagon,
  CheckCircle,
  KeySquare,
  RefreshCw,
  RotateCw,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import type {
  AgentHealthView,
  AlertEventView,
  AlertSeverity,
  ConfirmDialogRequest,
  DeadLetterView,
  NetworkModeLabel,
} from "../lib/adminTypes.js";
import {
  formatRemainingCountdown,
  formatTimestamp,
  sanitizeAgentList,
  severityBadgeClass,
  shortenHash,
} from "../lib/adminUtils.js";

export interface OpsAlertsModuleProps {
  readonly alerts: readonly AlertEventView[];
  readonly deadLetters: readonly DeadLetterView[];
  readonly agents: readonly AgentHealthView[];
  readonly nowMs?: number;
  readonly canMutate?: boolean;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onAckAlert: (params: { alertId: string; note: string }) => Promise<void>;
  readonly onReplayDeadLetter: (params: { deadLetterId: string; note: string }) => Promise<void>;
  readonly onForceRotateAgent: (params: {
    accountId: string;
    executionNetwork: NetworkModeLabel;
    reason: string;
  }) => Promise<void>;
}

export function OpsAlertsModule({
  alerts,
  deadLetters,
  agents,
  nowMs = Date.now(),
  canMutate = true,
  onRequestConfirm,
  onAckAlert,
  onReplayDeadLetter,
  onForceRotateAgent,
}: OpsAlertsModuleProps) {
  const [sevFilter, setSevFilter] = useState<"all" | AlertSeverity>("all");
  const [selectedDlqId, setSelectedDlqId] = useState<string>(deadLetters[0]?.id ?? "");

  // 运行时强校验，确保任何敏感私钥/密文字段绝不会进入 Agent 视图渲染层
  const safeAgents = sanitizeAgentList(agents);
  const filteredAlerts =
    sevFilter === "all" ? alerts : alerts.filter((a) => a.severity === sevFilter);
  const selectedDlq = deadLetters.find((d) => d.id === selectedDlqId) ?? deadLetters[0] ?? null;

  const openAckAlert = (a: AlertEventView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `确认闭环告警：${a.alertId}`,
      description: `确认已知悉 [${a.severity}] ${a.title} 并跟进处置。`,
      tone: a.severity === "P0" ? "danger" : "warning",
      confirmLabel: "确认闭环",
      requireReason: true,
      reasonLabel: "处置备注（必填）",
      defaultReason: "已介入排查并确认监控指标走势",
      summaryLines: [
        { label: "告警级别", value: a.severity },
        { label: "来源服务", value: a.sourceService },
        { label: "重复次数", value: `${a.occurrenceCount}（抑制 ${a.suppressedCount}）` },
      ],
      onConfirm: async (note) => {
        await onAckAlert({ alertId: a.alertId, note });
      },
    });
  };

  const openReplayDlq = (d: DeadLetterView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `受控重放死信：${d.id}`,
      description: `将携带幂等键重投至原流 ${d.originalStream} / ${d.originalSubject}，请确认下游故障已恢复。`,
      tone: "warning",
      confirmLabel: "确认一键重放",
      requireReason: true,
      reasonLabel: "重放备注（必填）",
      defaultReason: "下游依赖已恢复，执行受控重放",
      summaryLines: [
        { label: "Event ID", value: d.eventId },
        { label: "原始主题", value: `${d.originalStream} · ${d.originalSubject}` },
        { label: "消费者组", value: d.consumerName },
        { label: "失败投递次数", value: String(d.deliverCount) },
      ],
      onConfirm: async (note) => {
        await onReplayDeadLetter({ deadLetterId: d.id, note });
      },
    });
  };

  const openForceRotate = (agent: AgentHealthView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `强制轮换 180d Agent：${agent.accountId}`,
      description:
        "调用账户金库 ForceRotateAgent 生成待签 Agent 密钥，需用户主钱包亲签 ApproveAgent 生效；前端不会接触或展示任何私钥或密文。",
      tone: "danger",
      confirmLabel: "确认强制轮换",
      requireReason: true,
      reasonLabel: "轮换审计原因（必填）",
      defaultReason: "临近过期阈值，管理员触发预防性强制轮换",
      summaryLines: [
        { label: "账户 ID", value: agent.accountId },
        {
          label: "执行网络",
          value: agent.executionNetwork === "NETWORK_MODE_MAINNET" ? "主网" : "测试网",
        },
        { label: "主地址（脱敏）", value: agent.walletAddressMasked },
        { label: "Agent（脱敏）", value: agent.agentAddressMasked },
      ],
      onConfirm: async (reason) => {
        await onForceRotateAgent({
          accountId: agent.accountId,
          executionNetwork: agent.executionNetwork,
          reason,
        });
      },
    });
  };

  return (
    <div className="space-y-4">
      <Card
        title="运维告警事件列表"
        action={
          <div className="flex items-center gap-1.5">
            {(["all", "P0", "P1", "P2"] as const).map((sev) => (
              <button
                key={sev}
                type="button"
                onClick={() => setSevFilter(sev)}
                className={`rounded px-2.5 py-1 font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                  sevFilter === sev
                    ? "border border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                    : "border border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
                }`}
              >
                {sev === "all" ? "全部级别" : sev}
              </button>
            ))}
          </div>
        }
        className="border-ops-border bg-ops-panel"
      >
        <div className="space-y-2.5">
          {filteredAlerts.length === 0 && (
            <p className="py-6 text-center text-xs text-terminal-muted">暂无匹配级别的告警事件。</p>
          )}
          {filteredAlerts.map((a) => (
            <div
              key={a.alertId}
              className="flex flex-col gap-3 rounded-lg border border-ops-border bg-ops-canvas p-3 md:flex-row md:items-center md:justify-between"
            >
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${severityBadgeClass(a.severity)}`}
                  >
                    {a.severity}
                  </span>
                  <span className="font-mono text-xs text-terminal-muted">{a.alertId}</span>
                  <span className="font-mono text-xs text-ops-p2">{a.sourceService}</span>
                  <StatusBadge
                    tone={a.status === "open" ? "offline" : "online"}
                    label={a.status === "open" ? "未闭环" : "已确认"}
                  />
                </div>
                <div className="text-sm font-medium text-terminal-text">{a.title}</div>
                <p className="text-xs text-terminal-muted leading-relaxed">{a.summary}</p>
                <div className="font-mono text-[11px] ops-tabular text-terminal-muted">
                  触发 {a.occurrenceCount} 次 · 抑制 {a.suppressedCount} 次 · 最近：
                  {formatTimestamp(a.lastSeenAtMs)}
                  {a.acknowledgedBy ? ` · 确认人：${a.acknowledgedBy}` : ""}
                </div>
              </div>
              <div className="shrink-0">
                {a.status === "open" ? (
                  <Button variant="secondary" disabled={!canMutate} onClick={() => openAckAlert(a)}>
                    <CheckCircle className="h-3.5 w-3.5 text-ops-ok" />
                    {canMutate ? "确认闭环" : "登录后可操作"}
                  </Button>
                ) : (
                  <span className="inline-flex items-center gap-1 font-mono text-xs text-ops-ok">
                    <AlertOctagon className="h-3.5 w-3.5" />
                    已处理
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      </Card>

      <div className="grid gap-4 xl:grid-cols-5">
        <Card
          title="死信队列 (DLQ_EVENTS)"
          className="xl:col-span-3 border-ops-border bg-ops-panel"
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left font-mono text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
                <tr>
                  <th className="py-2 pr-3 font-medium">DLQ ID</th>
                  <th className="py-2 pr-3 font-medium">原始主题</th>
                  <th className="py-2 pr-3 font-medium">消费者</th>
                  <th className="py-2 pr-3 text-right font-medium">投递次数</th>
                  <th className="py-2 pr-3 font-medium">状态</th>
                  <th className="py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {deadLetters.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-xs text-terminal-muted">
                      暂无死信队列记录。
                    </td>
                  </tr>
                )}
                {deadLetters.map((d) => {
                  const isSelected = selectedDlq?.id === d.id;
                  const statusTone =
                    d.status === "replayed"
                      ? "online"
                      : d.status === "discarded"
                        ? "offline"
                        : "degraded";
                  const statusLabel =
                    d.status === "replayed"
                      ? "已重放"
                      : d.status === "discarded"
                        ? "已丢弃"
                        : "待处理";
                  return (
                    <tr
                      key={d.id}
                      className={isSelected ? "bg-ops-teal/5" : "hover:bg-ops-panel-alt/50"}
                    >
                      <td className="py-2.5 pr-3">
                        <button
                          type="button"
                          onClick={() => setSelectedDlqId(d.id)}
                          className="font-semibold text-ops-teal hover:underline cursor-pointer"
                        >
                          {d.id}
                        </button>
                      </td>
                      <td className="py-2.5 pr-3 text-terminal-text">{d.originalSubject}</td>
                      <td className="py-2.5 pr-3 text-terminal-muted">{d.consumerName}</td>
                      <td className="py-2.5 pr-3 text-right text-terminal-text">
                        {d.deliverCount}
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge tone={statusTone} label={statusLabel} />
                      </td>
                      <td className="py-2.5 text-right">
                        {d.status === "pending" ? (
                          <Button
                            variant="secondary"
                            className="px-2 py-1 text-xs"
                            disabled={!canMutate}
                            onClick={() => openReplayDlq(d)}
                          >
                            <RotateCw className="h-3 w-3" />
                            重放
                          </Button>
                        ) : (
                          <span className="text-[11px] text-terminal-muted">
                            {d.replayedBy || "—"}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>

        <Card
          title={selectedDlq ? `死信详情 · ${selectedDlq.id}` : "死信详情"}
          className="xl:col-span-2 border-ops-border bg-ops-panel"
        >
          {selectedDlq ? (
            <div className="space-y-3 text-xs">
              <dl className="space-y-2 rounded-lg border border-ops-border bg-ops-canvas p-3 font-mono text-[11px]">
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">event_id</dt>
                  <dd className="text-terminal-text">{selectedDlq.eventId}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">original_stream</dt>
                  <dd className="text-ops-p2">{selectedDlq.originalStream}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">contract_digest</dt>
                  <dd className="text-terminal-text">
                    {shortenHash(selectedDlq.contractDigest, 12, 6)}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">schema_fingerprint</dt>
                  <dd className="text-terminal-text">{selectedDlq.schemaFingerprint}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">入列时间</dt>
                  <dd className="text-terminal-muted">
                    {formatTimestamp(selectedDlq.createdAtMs)}
                  </dd>
                </div>
              </dl>
              <div className="rounded-lg border border-ops-p0/35 bg-ops-p0/10 p-3">
                <div className="mb-1 font-mono text-[11px] font-semibold text-ops-p0">失败原因</div>
                <p className="font-mono text-[11px] leading-relaxed text-terminal-text">
                  {selectedDlq.failureReason}
                </p>
              </div>
              {selectedDlq.status === "pending" && (
                <Button
                  variant="primary"
                  className="w-full"
                  disabled={!canMutate}
                  onClick={() => openReplayDlq(selectedDlq)}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {canMutate ? "一键受控重放" : "登录后可重放"}
                </Button>
              )}
            </div>
          ) : (
            <p className="text-xs text-terminal-muted">选择一条死信记录以查看详情。</p>
          )}
        </Card>
      </div>

      <Card
        title="180d Agent 过期倒计时健康表"
        action={
          <span className="inline-flex items-center gap-1.5 rounded border border-ops-ok/40 bg-ops-ok/10 px-2 py-0.5 font-mono text-[11px] text-ops-ok">
            <ShieldCheck className="h-3.5 w-3.5" />
            零私钥 / 零密文物理隔离展示
          </span>
        }
        className="border-ops-border bg-ops-panel"
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left font-mono text-xs ops-tabular">
            <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
              <tr>
                <th className="py-2 pr-4 font-medium">账户 ID</th>
                <th className="py-2 pr-4 font-medium">执行网络</th>
                <th className="py-2 pr-4 font-medium">主钱包（脱敏）</th>
                <th className="py-2 pr-4 font-medium">Agent 地址（脱敏）</th>
                <th className="py-2 pr-4 font-medium">剩余倒计时</th>
                <th className="py-2 pr-4 font-medium">状态</th>
                <th className="py-2 pr-4 text-right font-medium">连续失败</th>
                <th className="py-2 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ops-border/60">
              {safeAgents.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-xs text-terminal-muted">
                    暂无后端数据 / 待接入 180d Agent 健康列表接口
                  </td>
                </tr>
              )}
              {safeAgents.map((ag) => {
                const cd = formatRemainingCountdown(ag.expiresAtMs, nowMs);
                const cdColor =
                  cd.tier === "expired" || cd.tier === "urgent"
                    ? "text-ops-p0"
                    : cd.tier === "expiring"
                      ? "text-ops-p1"
                      : "text-ops-ok";
                return (
                  <tr key={ag.accountId} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2.5 pr-4 font-semibold text-terminal-text">{ag.accountId}</td>
                    <td className="py-2.5 pr-4 text-ops-p2">
                      {ag.executionNetwork === "NETWORK_MODE_MAINNET" ? "MAINNET" : "TESTNET"}
                    </td>
                    <td className="py-2.5 pr-4 text-terminal-muted">{ag.walletAddressMasked}</td>
                    <td className="py-2.5 pr-4 text-terminal-text">{ag.agentAddressMasked}</td>
                    <td className={`py-2.5 pr-4 font-semibold ${cdColor}`}>{cd.label}</td>
                    <td className="py-2.5 pr-4">
                      <StatusBadge
                        tone={
                          ag.renewState === "active"
                            ? "online"
                            : ag.renewState === "expiring" || ag.renewState === "rotating"
                              ? "degraded"
                              : "offline"
                        }
                        label={
                          ag.renewState === "active"
                            ? "正常"
                            : ag.renewState === "rotating"
                              ? "轮换中"
                              : ag.renewState === "expiring"
                                ? "待续签"
                                : "已过期"
                        }
                      />
                    </td>
                    <td
                      className={`py-2.5 pr-4 text-right ${ag.consecutiveFailures > 0 ? "font-semibold text-ops-p1" : "text-terminal-muted"}`}
                    >
                      {ag.consecutiveFailures}
                    </td>
                    <td className="py-2.5 text-right">
                      <Button
                        variant="danger"
                        className="px-2.5 py-1 text-xs"
                        disabled={!canMutate}
                        onClick={() => openForceRotate(ag)}
                      >
                        <KeySquare className="h-3 w-3" />
                        强制轮换
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
