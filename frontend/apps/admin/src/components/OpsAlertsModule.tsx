import { Button, Card, StatusBadge } from "@echelonfi/ui";
import {
  Activity,
  AlertOctagon,
  ArrowRight,
  BellRing,
  CheckCircle,
  Cpu,
  KeySquare,
  RefreshCw,
  RotateCw,
  Save,
  Settings2,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import { isBuilderFeeNamespace } from "../lib/adminApi.js";
import type {
  AdminModuleId,
  AgentHealthView,
  AlertEventView,
  AlertSeverity,
  ConfirmDialogRequest,
  DeadLetterView,
  GeminiQuotaView,
  NetworkModeLabel,
  PromptCacheEntryView,
  PromptSkillView,
  RuntimeActivityView,
  RuntimeConfigView,
} from "../lib/adminTypes.js";
import {
  formatBytes,
  formatNumber,
  formatRemainingCountdown,
  formatTimestamp,
  sanitizeAgentList,
  severityBadgeClass,
  shortenHash,
  summarizeJsonChanges,
  validateJsonObject,
} from "../lib/adminUtils.js";
import { DecisionModule } from "./DecisionModule.js";
import { ProgressTrack } from "./ProgressTrack.js";
import { PulseDot, type PulseState } from "./PulseDot.js";

export type OpsTab = "alerts_dlq" | "agents" | "decision" | "configs";

export interface OpsAlertsModuleProps {
  readonly alerts: readonly AlertEventView[];
  readonly deadLetters: readonly DeadLetterView[];
  readonly agents: readonly AgentHealthView[];
  readonly runtimeActivity: RuntimeActivityView | null;
  readonly promptSkills: readonly PromptSkillView[];
  readonly promptCacheEntries: readonly PromptCacheEntryView[];
  readonly geminiQuota: GeminiQuotaView | null;
  readonly runtimeConfigs: readonly RuntimeConfigView[];
  readonly nowMs?: number;
  readonly canMutate?: boolean;
  readonly onNavigate?: (moduleId: AdminModuleId) => void;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onAckAlert: (params: { alertId: string; note: string }) => Promise<void>;
  readonly onReplayDeadLetter: (params: { deadLetterId: string; note: string }) => Promise<void>;
  readonly onForceRotateAgent: (params: {
    accountId: string;
    executionNetwork: NetworkModeLabel;
    reason: string;
  }) => Promise<void>;
  readonly onActivateSkill: (skill: PromptSkillView, reason: string) => Promise<void>;
  readonly onSaveRuntimeConfig: (params: {
    configNamespace: string;
    expectedConfigDigest: string;
    payloadJson: string;
    reason: string;
  }) => Promise<void>;
}

function taskStateToPulse(state: string): PulseState {
  const s = state.toLowerCase();
  if (s === "error" || s === "failed" || s === "degraded") return "error";
  if (s === "backoff" || s === "throttled") return "backoff";
  if (s === "running") return "running";
  if (s === "ok" || s === "healthy" || s === "completed") return "ok";
  return "idle";
}

export function OpsAlertsModule({
  alerts,
  deadLetters,
  agents,
  runtimeActivity,
  promptSkills,
  promptCacheEntries,
  geminiQuota,
  runtimeConfigs,
  nowMs = Date.now(),
  canMutate = true,
  onNavigate,
  onRequestConfirm,
  onAckAlert,
  onReplayDeadLetter,
  onForceRotateAgent,
  onActivateSkill,
  onSaveRuntimeConfig,
}: OpsAlertsModuleProps) {
  const [tab, setTab] = useState<OpsTab>("alerts_dlq");
  const [sevFilter, setSevFilter] = useState<"all" | AlertSeverity>("all");
  const [selectedDlqId, setSelectedDlqId] = useState<string>(deadLetters[0]?.id ?? "");

  // 硬过滤 engine.builder_fee.*，强制引导至「盈利与费率」5 步高危向导。
  const safeConfigs = runtimeConfigs.filter((c) => !isBuilderFeeNamespace(c.configNamespace));
  const [selectedNs, setSelectedNs] = useState<string>(safeConfigs[0]?.configNamespace ?? "");
  const currentConfig =
    safeConfigs.find((c) => c.configNamespace === selectedNs) ?? safeConfigs[0];
  const activeNamespace = currentConfig?.configNamespace ?? "";
  const [draftJson, setDraftJson] = useState(currentConfig?.payloadJson ?? "{}");
  const [changeReason, setChangeReason] = useState("");

  useEffect(() => {
    setDraftJson(currentConfig?.payloadJson ?? "{}");
    setChangeReason("");
  }, [activeNamespace, currentConfig?.payloadJson]);

  const safeAgents = sanitizeAgentList(agents);
  const filteredAlerts =
    sevFilter === "all" ? alerts : alerts.filter((a) => a.severity === sevFilter);
  const selectedDlq = deadLetters.find((d) => d.id === selectedDlqId) ?? deadLetters[0] ?? null;

  const liveTasks = runtimeActivity?.liveTasks ?? [];
  const natsStreams = runtimeActivity?.natsStreams ?? [];
  const outbox = runtimeActivity?.outboxSummary ?? null;
  const backtestJobs = runtimeActivity?.backtestJobs ?? [];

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
      onConfirm: async (note) => {
        await onAckAlert({ alertId: a.alertId, note });
      },
    });
  };

  const openReplayDlq = (d: DeadLetterView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `受控重放死信：${d.id}`,
      description: `将携带幂等键重投至原流 ${d.originalStream} / ${d.originalSubject}。`,
      tone: "warning",
      confirmLabel: "确认一键重放",
      requireReason: true,
      reasonLabel: "重放备注（必填）",
      defaultReason: "下游依赖已恢复，执行受控重放",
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
        "调用账户金库生成待签 Agent 密钥，需用户主钱包亲签 ApproveAgent 生效；前端不会接触或展示任何私钥或密文。",
      tone: "danger",
      confirmLabel: "确认强制轮换",
      requireReason: true,
      reasonLabel: "轮换审计原因（必填）",
      defaultReason: "临近过期阈值，管理员触发预防性强制轮换",
      onConfirm: async (reason) => {
        await onForceRotateAgent({
          accountId: agent.accountId,
          executionNetwork: agent.executionNetwork,
          reason,
        });
      },
    });
  };

  const draftCheck = validateJsonObject(draftJson);
  const handleSaveConfig = () => {
    if (!canMutate || !currentConfig || !draftCheck.valid) return;
    const diffSummary = summarizeJsonChanges(currentConfig.payloadJson, draftJson);
    onRequestConfirm({
      title: `热更新配置：${currentConfig.configNamespace}`,
      description: `确认提交 config_hot_reload 变更（${diffSummary}）。`,
      tone: "warning",
      confirmLabel: "确认写入热配置",
      requireReason: true,
      defaultReason: changeReason.trim() || "管理员热调运行时参数",
      onConfirm: async (reason) => {
        await onSaveRuntimeConfig({
          configNamespace: currentConfig.configNamespace,
          expectedConfigDigest: currentConfig.configDigest,
          payloadJson: draftJson,
          reason,
        });
      },
    });
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-5">
        <Card
          title="常驻任务 Valkey 秒级心跳"
          action={<Activity className="h-4 w-4 text-ops-teal" />}
          className="xl:col-span-3 border-ops-border bg-ops-panel"
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left font-mono text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
                <tr>
                  <th className="py-2 pr-3 font-medium">服务 / 任务</th>
                  <th className="py-2 pr-3 font-medium">状态</th>
                  <th className="py-2 pr-3 font-medium">当前批次</th>
                  <th className="py-2 pr-3 text-right font-medium">速率 / 积压</th>
                  <th className="py-2 text-right font-medium">心跳时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {liveTasks.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-xs text-terminal-muted">
                      暂无 Valkey 实时心跳上报。
                    </td>
                  </tr>
                )}
                {liveTasks.map((t) => (
                  <tr key={`${t.service}-${t.taskKey}`} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2 pr-3">
                      <div className="font-semibold text-terminal-text">{t.service}</div>
                      <div className="text-[10px] text-terminal-muted">{t.taskKey}</div>
                    </td>
                    <td className="py-2 pr-3">
                      <PulseDot state={taskStateToPulse(t.state)} label={t.state} />
                    </td>
                    <td className="py-2 pr-3 text-terminal-text max-w-[160px] truncate">
                      {t.currentBatch || "—"}
                    </td>
                    <td className="py-2 pr-3 text-right text-terminal-muted">
                      {t.ratePerMin > 0 ? `${t.ratePerMin.toFixed(1)}/m` : "—"} / {t.backlog}
                    </td>
                    <td className="py-2 text-right text-terminal-muted">
                      {t.lastHeartbeatMs ? formatTimestamp(t.lastHeartbeatMs) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card
          title="Outbox 投递与回测队列"
          className="xl:col-span-2 border-ops-border bg-ops-panel space-y-3"
        >
          <div className="grid grid-cols-3 gap-2 font-mono text-xs ops-tabular text-center">
            <div className="rounded border border-ops-border bg-ops-canvas py-2">
              <div className="text-[10px] text-terminal-muted">待投递</div>
              <div className="mt-0.5 font-semibold text-terminal-text">
                {outbox ? formatNumber(outbox.pendingCount) : "—"}
              </div>
            </div>
            <div className="rounded border border-ops-border bg-ops-canvas py-2">
              <div className="text-[10px] text-terminal-muted">发送中</div>
              <div className="mt-0.5 font-semibold text-ops-teal">
                {outbox ? formatNumber(outbox.sendingCount) : "—"}
              </div>
            </div>
            <div className="rounded border border-ops-border bg-ops-canvas py-2">
              <div className="text-[10px] text-terminal-muted">死信</div>
              <div
                className={`mt-0.5 font-semibold ${
                  outbox && outbox.deadCount > 0 ? "text-ops-p0" : "text-ops-ok"
                }`}
              >
                {outbox ? formatNumber(outbox.deadCount) : "—"}
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-[11px] font-medium text-terminal-muted">近期回测任务队列</div>
            {backtestJobs.length === 0 ? (
              <p className="py-3 text-center text-xs text-terminal-muted">暂无近期回测任务。</p>
            ) : (
              <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                {backtestJobs.slice(0, 6).map((j) => (
                  <ProgressTrack
                    key={j.jobId}
                    label={j.name || j.jobId}
                    subtitle={j.network}
                    completed={j.processedEvents}
                    denominator={j.totalEventsEst}
                    hasDenominator={j.totalEventsEst > 0}
                    unit="事件"
                    status={j.status}
                    lastError={j.errorMessage}
                    compact
                  />
                ))}
              </div>
            )}
          </div>
        </Card>
      </div>

      <Card title="NATS JetStream 流与消费者积压" className="border-ops-border bg-ops-panel">
        {natsStreams.length === 0 ? (
          <p className="py-4 text-center text-xs text-terminal-muted">暂无 NATS 流监控数据。</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {natsStreams.map((s) => (
              <div
                key={s.name}
                className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2"
              >
                <div className="flex items-center justify-between font-mono text-xs ops-tabular">
                  <span className="font-semibold text-terminal-text">{s.name}</span>
                  <span className="text-terminal-muted">
                    {formatNumber(s.messages)} msg · {formatBytes(s.bytes)}
                  </span>
                </div>
                {s.consumers.length === 0 ? (
                  <div className="text-[11px] text-terminal-muted">暂无活跃消费者</div>
                ) : (
                  <ul className="space-y-1 font-mono text-[11px] ops-tabular">
                    {s.consumers.map((c) => (
                      <li
                        key={c.name}
                        className={`flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1 ${
                          c.isOrphan
                            ? "border border-ops-p0/45 bg-ops-p0/15 text-ops-p0"
                            : "bg-ops-panel text-terminal-muted"
                        }`}
                      >
                        <span className="truncate font-medium">
                          {c.name}
                          {c.isOrphan ? " · 孤儿消费者" : ""}
                        </span>
                        <span>
                          pending={c.numPending} ack={c.numAckPending} wait={c.numWaiting}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-ops-border pb-3">
        {(
          [
            { id: "alerts_dlq", label: "告警与 DLQ", icon: BellRing },
            { id: "agents", label: "180d Agent 监控", icon: KeySquare },
            { id: "decision", label: "决策与配额", icon: Cpu },
            { id: "configs", label: "通用热配置", icon: Settings2 },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                active
                  ? "border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                  : "border-ops-border bg-ops-panel text-terminal-muted hover:text-terminal-text"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === "alerts_dlq" && (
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
                    className={`rounded px-2.5 py-1 font-mono text-[11px] font-medium cursor-pointer ${
                      sevFilter === sev
                        ? "border border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                        : "border border-ops-border bg-ops-canvas text-terminal-muted"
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
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${severityBadgeClass(a.severity)}`}
                      >
                        {a.severity}
                      </span>
                      <span className="font-mono text-xs text-terminal-muted">{a.alertId}</span>
                      <span className="font-mono text-xs text-ops-p2">{a.sourceService}</span>
                      <StatusBadge
                        tone={a.status === "firing" ? "offline" : "online"}
                        label={
                          a.status === "firing"
                            ? "未闭环"
                            : a.status === "resolved"
                              ? "已恢复"
                              : "已确认"
                        }
                      />
                    </div>
                    <div className="text-sm font-medium text-terminal-text">{a.title}</div>
                    <p className="text-xs text-terminal-muted">{a.summary}</p>
                  </div>
                  <div className="shrink-0">
                    {a.status === "firing" ? (
                      <Button variant="secondary" disabled={!canMutate} onClick={() => openAckAlert(a)}>
                        <CheckCircle className="h-3.5 w-3.5 text-ops-ok" />
                        确认闭环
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
            <Card title="死信队列 (DLQ_EVENTS)" className="xl:col-span-3 border-ops-border bg-ops-panel">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-left font-mono text-xs ops-tabular">
                  <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
                    <tr>
                      <th className="py-2 pr-3 font-medium">DLQ ID</th>
                      <th className="py-2 pr-3 font-medium">原始主题</th>
                      <th className="py-2 pr-3 font-medium">消费者</th>
                      <th className="py-2 pr-3 text-right font-medium">投递</th>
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
                      const statusTone =
                        d.status === "replayed"
                          ? "online"
                          : d.status === "ignored"
                            ? "offline"
                            : "degraded";
                      const statusLabel =
                        d.status === "replayed"
                          ? "已重放"
                          : d.status === "ignored"
                            ? "已忽略"
                            : "待处理";
                      return (
                        <tr key={d.id} className="hover:bg-ops-panel-alt/50">
                          <td className="py-2 pr-3">
                            <button
                              type="button"
                              onClick={() => setSelectedDlqId(d.id)}
                              className="font-semibold text-ops-teal hover:underline cursor-pointer"
                            >
                              {d.id}
                            </button>
                          </td>
                          <td className="py-2 pr-3 text-terminal-text">{d.originalSubject}</td>
                          <td className="py-2 pr-3 text-terminal-muted">{d.consumerName}</td>
                          <td className="py-2 pr-3 text-right text-terminal-text">{d.deliverCount}</td>
                          <td className="py-2 pr-3">
                            <StatusBadge tone={statusTone} label={statusLabel} />
                          </td>
                          <td className="py-2 text-right">
                            {d.status === "open" || d.status === "pending" ? (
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
                  <div className="rounded border border-ops-p0/35 bg-ops-p0/10 p-3 font-mono text-[11px] text-terminal-text">
                    {selectedDlq.failureReason}
                  </div>
                  {(selectedDlq.status === "open" || selectedDlq.status === "pending") && (
                    <Button
                      variant="primary"
                      className="w-full"
                      disabled={!canMutate}
                      onClick={() => openReplayDlq(selectedDlq)}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      一键受控重放
                    </Button>
                  )}
                </div>
              ) : (
                <p className="text-xs text-terminal-muted">选择一条死信记录以查看详情。</p>
              )}
            </Card>
          </div>
        </div>
      )}

      {tab === "agents" && (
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
                  <th className="py-2 pr-4 font-medium">网络</th>
                  <th className="py-2 pr-4 font-medium">主钱包（脱敏）</th>
                  <th className="py-2 pr-4 font-medium">Agent 地址（脱敏）</th>
                  <th className="py-2 pr-4 font-medium">剩余倒计时</th>
                  <th className="py-2 pr-4 text-right font-medium">连续失败</th>
                  <th className="py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {safeAgents.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-xs text-terminal-muted">
                      暂无后端数据 / 待接入 180d Agent 健康列表接口
                    </td>
                  </tr>
                )}
                {safeAgents.map((ag) => {
                  const cd = formatRemainingCountdown(ag.expiresAtMs, nowMs);
                  return (
                    <tr key={ag.accountId} className="hover:bg-ops-panel-alt/60">
                      <td className="py-2.5 pr-4 font-semibold text-terminal-text">{ag.accountId}</td>
                      <td className="py-2.5 pr-4 text-ops-p2">
                        {ag.executionNetwork === "NETWORK_MODE_MAINNET" ? "MAINNET" : "TESTNET"}
                      </td>
                      <td className="py-2.5 pr-4 text-terminal-muted">{ag.walletAddressMasked}</td>
                      <td className="py-2.5 pr-4 text-terminal-text">{ag.agentAddressMasked}</td>
                      <td className="py-2.5 pr-4 font-semibold text-ops-ok">{cd.label}</td>
                      <td className="py-2.5 pr-4 text-right text-terminal-muted">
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
      )}

      {tab === "decision" && (
        <DecisionModule
          skills={promptSkills}
          cacheEntries={promptCacheEntries}
          quota={geminiQuota}
          canMutate={canMutate}
          onRequestConfirm={onRequestConfirm}
          onActivateSkill={onActivateSkill}
        />
      )}

      {tab === "configs" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ops-p1/35 bg-ops-p1/10 px-4 py-2.5 text-xs text-ops-p1">
            <span>
              安全隔离：Builder Fee 收款地址与费率配置（engine.builder_fee.*）已在此处物理隐藏，请前往「盈利与费率」通过 5 步高危向导修改。
            </span>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate("revenue")}
                className="inline-flex items-center gap-1 font-mono font-semibold underline cursor-pointer"
              >
                前往盈利与费率
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>

          <Card title="ops.runtime_configs 通用热配置编辑器" className="border-ops-border bg-ops-panel">
            {safeConfigs.length === 0 ? (
              <p className="py-6 text-center text-xs text-terminal-muted">
                暂无可编辑的通用热配置项。
              </p>
            ) : (
              <div className="grid gap-4 lg:grid-cols-3">
                <div className="space-y-1.5">
                  {safeConfigs.map((c) => (
                    <button
                      key={c.configNamespace}
                      type="button"
                      onClick={() => setSelectedNs(c.configNamespace)}
                      className={`w-full rounded border px-3 py-2 text-left font-mono text-xs cursor-pointer ${
                        activeNamespace === c.configNamespace
                          ? "border-ops-teal/50 bg-ops-teal/10 text-ops-teal"
                          : "border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
                      }`}
                    >
                      <div className="font-semibold truncate">{c.configNamespace}</div>
                      <div className="text-[10px] opacity-75">
                        {shortenHash(c.configDigest, 10, 4)}
                      </div>
                    </button>
                  ))}
                </div>

                {currentConfig && (
                  <div className="lg:col-span-2 space-y-3 text-xs">
                    <textarea
                      rows={10}
                      value={draftJson}
                      onChange={(e) => setDraftJson(e.target.value)}
                      className="w-full rounded-md border border-ops-border-strong bg-ops-canvas p-3 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                    />
                    {!draftCheck.valid && (
                      <p className="text-ops-p0">JSON 校验失败：{draftCheck.error}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={changeReason}
                        onChange={(e) => setChangeReason(e.target.value)}
                        placeholder="变更原因（可选）"
                        className="flex-1 min-w-[200px] rounded border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text"
                      />
                      <Button
                        variant="primary"
                        disabled={!canMutate || !draftCheck.valid}
                        onClick={handleSaveConfig}
                      >
                        <Save className="h-3.5 w-3.5" />
                        提交热更新
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
