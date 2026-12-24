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
  Settings2,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import { isBuilderFeeNamespace } from "../lib/adminApi.js";
import {
  formatNatsConsumer,
  formatNatsStream,
  formatServiceName,
  formatTaskState,
} from "../lib/adminLabels.js";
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
} from "../lib/adminUtils.js";
import { DecisionModule } from "./DecisionModule.js";
import { PulseDot, type PulseState } from "./PulseDot.js";
import { RuntimeConfigEditor } from "./RuntimeConfigEditor.js";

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

  // 硬过滤服务费收款配置，强制引导至「盈利与费率」安全向导。
  const safeConfigs = runtimeConfigs.filter((c) => !isBuilderFeeNamespace(c.configNamespace));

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
      title: `确认处理告警`,
      description: `确认已知悉「${a.title}」并完成跟进处理。`,
      tone: a.severity === "P0" ? "danger" : "warning",
      confirmLabel: "确认已处理",
      requireReason: true,
      reasonLabel: "处理说明（必填）",
      defaultReason: "已介入排查并确认运行指标恢复",
      onConfirm: async (note) => {
        await onAckAlert({ alertId: a.alertId, note });
      },
    });
  };

  const openReplayDlq = (d: DeadLetterView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `重新投递失败消息`,
      description: `将把该条失败消息重新送回原通道处理，请确认相关服务已恢复正常。`,
      tone: "warning",
      confirmLabel: "确认重新投递",
      requireReason: true,
      reasonLabel: "操作备注（必填）",
      defaultReason: "相关依赖已恢复，执行重新投递",
      onConfirm: async (note) => {
        await onReplayDeadLetter({ deadLetterId: d.id, note });
      },
    });
  };

  const openForceRotate = (agent: AgentHealthView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `强制更换交易授权密钥`,
      description:
        "系统将生成新的无提币权限交易授权密钥，生效前仍需用户主钱包亲自签名确认。后台绝不接触或展示任何私钥。",
      tone: "danger",
      confirmLabel: "确认发起更换",
      requireReason: true,
      reasonLabel: "操作原因（必填）",
      defaultReason: "临近过期时间，管理员提前发起更换",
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
      <div className="grid gap-4 xl:grid-cols-5">
        <Card
          title="后台常驻服务实时动态"
          action={<Activity className="h-4 w-4 text-ops-teal" />}
          className="xl:col-span-3 border-ops-border bg-ops-panel"
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] text-left text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                <tr>
                  <th className="py-2 pr-3 font-medium">服务名称</th>
                  <th className="py-2 pr-3 font-medium">运行状态</th>
                  <th className="py-2 pr-3 font-medium">正在处理</th>
                  <th className="py-2 pr-3 text-right font-medium">处理速度 / 积压</th>
                  <th className="py-2 text-right font-medium">最近心跳</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {liveTasks.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-xs text-terminal-muted">
                      暂无后台服务实时动态。
                    </td>
                  </tr>
                )}
                {liveTasks.map((t) => (
                  <tr key={`${t.service}-${t.taskKey}`} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2 pr-3 font-medium text-terminal-text">
                      {formatServiceName(t.service)}
                    </td>
                    <td className="py-2 pr-3">
                      <PulseDot state={taskStateToPulse(t.state)} label={formatTaskState(t.state)} />
                    </td>
                    <td className="py-2 pr-3 text-terminal-text max-w-[200px] truncate">
                      {t.currentBatch || "等待任务"}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-terminal-muted">
                      {t.ratePerMin > 0 ? `${t.ratePerMin.toFixed(1)}/分` : "—"} / {t.backlog}
                    </td>
                    <td className="py-2 text-right font-mono text-[11px] text-terminal-muted">
                      {t.lastHeartbeatMs ? formatTimestamp(t.lastHeartbeatMs) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card
          title="可靠消息投递队列（Outbox）"
          className="xl:col-span-2 border-ops-border bg-ops-panel space-y-3"
        >
          <div className="grid grid-cols-3 gap-2 text-xs ops-tabular text-center">
            <div className="rounded border border-ops-border bg-ops-canvas py-2">
              <div className="text-[10px] text-terminal-muted">待投递</div>
              <div className="mt-0.5 font-mono font-semibold text-terminal-text">
                {outbox ? formatNumber(outbox.pendingCount) : "—"}
              </div>
            </div>
            <div className="rounded border border-ops-border bg-ops-canvas py-2">
              <div className="text-[10px] text-terminal-muted">投递中</div>
              <div className="mt-0.5 font-mono font-semibold text-ops-teal">
                {outbox ? formatNumber(outbox.sendingCount) : "—"}
              </div>
            </div>
            <div className="rounded border border-ops-border bg-ops-canvas py-2">
              <div className="text-[10px] text-terminal-muted">投递失败</div>
              <div
                className={`mt-0.5 font-mono font-semibold ${
                  outbox && outbox.deadCount > 0 ? "text-ops-p0" : "text-ops-ok"
                }`}
              >
                {outbox ? formatNumber(outbox.deadCount) : "—"}
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-ops-border bg-ops-canvas px-3 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2">
            <span className="text-terminal-muted">
              历史回测资产与实时队列已独立升格为一级菜单
              {backtestJobs.length > 0 ? `（当前近期记录 ${backtestJobs.length} 项）` : ""}
            </span>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate("backtest")}
                className="inline-flex items-center gap-1 font-medium text-ops-teal hover:underline cursor-pointer"
              >
                前往「历史回测」
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
        </Card>
      </div>

      <Card title="内部消息通道积压情况" className="border-ops-border bg-ops-panel">
        {natsStreams.length === 0 ? (
          <p className="py-4 text-center text-xs text-terminal-muted">暂无消息通道数据。</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {natsStreams.map((s) => (
              <div
                key={s.name}
                className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2"
              >
                <div className="flex items-center justify-between text-xs ops-tabular">
                  <span className="font-semibold text-terminal-text">
                    {formatNatsStream(s.name)}
                  </span>
                  <span className="font-mono text-terminal-muted">
                    {formatNumber(s.messages)} 条 · {formatBytes(s.bytes)}
                  </span>
                </div>
                {s.consumers.length === 0 ? (
                  <div className="text-[11px] text-terminal-muted">当前无监听任务</div>
                ) : (
                  <ul className="space-y-1 text-[11px] ops-tabular">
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
                          {formatNatsConsumer(c.name)}
                          {c.isOrphan ? " · 异常无监听（建议清理）" : ""}
                        </span>
                        <span className="font-mono">
                          待处理 {c.numPending} · 处理中 {c.numAckPending} · 在线监听 {c.numWaiting}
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
            { id: "alerts_dlq", label: "告警与失败消息", icon: BellRing },
            { id: "agents", label: "交易授权密钥监控", icon: KeySquare },
            { id: "decision", label: "AI 决策与配额", icon: Cpu },
            { id: "configs", label: "系统运行参数", icon: Settings2 },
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
            title="系统告警记录"
            action={
              <div className="flex items-center gap-1.5">
                {(
                  [
                    { id: "all", label: "全部级别" },
                    { id: "P0", label: "紧急" },
                    { id: "P1", label: "重要" },
                    { id: "P2", label: "提示" },
                  ] as const
                ).map((sev) => (
                  <button
                    key={sev.id}
                    type="button"
                    onClick={() => setSevFilter(sev.id)}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                      sevFilter === sev.id
                        ? "border border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                        : "border border-ops-border bg-ops-canvas text-terminal-muted"
                    }`}
                  >
                    {sev.label}
                  </button>
                ))}
              </div>
            }
            className="border-ops-border bg-ops-panel"
          >
            <div className="space-y-2.5">
              {filteredAlerts.length === 0 && (
                <p className="py-6 text-center text-xs text-terminal-muted">暂无匹配级别的告警。</p>
              )}
              {filteredAlerts.map((a) => (
                <div
                  key={a.alertId}
                  className="flex flex-col gap-3 rounded-lg border border-ops-border bg-ops-canvas p-3 md:flex-row md:items-center md:justify-between"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${severityBadgeClass(a.severity)}`}
                      >
                        {a.severity === "P0" ? "紧急" : a.severity === "P1" ? "重要" : "提示"}
                      </span>
                      <span className="text-xs text-ops-p2">
                        {formatServiceName(a.sourceService)}
                      </span>
                      <StatusBadge
                        tone={a.status === "firing" ? "offline" : "online"}
                        label={
                          a.status === "firing"
                            ? "待处理"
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
                        确认已处理
                      </Button>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs text-ops-ok">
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
            <Card title="失败消息待重放列表" className="xl:col-span-3 border-ops-border bg-ops-panel">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-left text-xs ops-tabular">
                  <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                    <tr>
                      <th className="py-2 pr-3 font-medium">记录编号</th>
                      <th className="py-2 pr-3 font-medium">所属通道</th>
                      <th className="py-2 pr-3 font-medium">消费服务</th>
                      <th className="py-2 pr-3 text-right font-medium">重试次数</th>
                      <th className="py-2 pr-3 font-medium">状态</th>
                      <th className="py-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ops-border/60">
                    {deadLetters.length === 0 && (
                      <tr>
                        <td colSpan={6} className="py-6 text-center text-xs text-terminal-muted">
                          暂无失败消息记录。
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
                              className="font-mono font-semibold text-ops-teal hover:underline cursor-pointer"
                            >
                              {d.id}
                            </button>
                          </td>
                          <td className="py-2 pr-3 text-terminal-text">{d.originalSubject}</td>
                          <td className="py-2 pr-3 text-terminal-muted">{d.consumerName}</td>
                          <td className="py-2 pr-3 text-right font-mono text-terminal-text">
                            {d.deliverCount} 次
                          </td>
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
              title={selectedDlq ? `失败原因详情 · ${selectedDlq.id}` : "失败原因详情"}
              className="xl:col-span-2 border-ops-border bg-ops-panel"
            >
              {selectedDlq ? (
                <div className="space-y-3 text-xs">
                  <div className="rounded border border-ops-p0/35 bg-ops-p0/10 p-3 text-[11px] text-terminal-text">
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
                      一键重新投递
                    </Button>
                  )}
                </div>
              ) : (
                <p className="text-xs text-terminal-muted">选择一条失败消息以查看详情。</p>
              )}
            </Card>
          </div>
        </div>
      )}

      {tab === "agents" && (
        <Card
          title="用户交易授权密钥有效期监控"
          action={
            <span className="inline-flex items-center gap-1.5 rounded border border-ops-ok/40 bg-ops-ok/10 px-2 py-0.5 text-[11px] text-ops-ok">
              <ShieldCheck className="h-3.5 w-3.5" />
              零私钥 / 零密文物理隔离展示
            </span>
          }
          className="border-ops-border bg-ops-panel"
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-left text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                <tr>
                  <th className="py-2 pr-4 font-medium">账户编号</th>
                  <th className="py-2 pr-4 font-medium">运行网络</th>
                  <th className="py-2 pr-4 font-medium">主钱包（脱敏）</th>
                  <th className="py-2 pr-4 font-medium">授权地址（脱敏）</th>
                  <th className="py-2 pr-4 font-medium">剩余有效期</th>
                  <th className="py-2 pr-4 text-right font-medium">连续失败</th>
                  <th className="py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {safeAgents.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-xs text-terminal-muted">
                      暂无需要监控的交易授权密钥数据。
                    </td>
                  </tr>
                )}
                {safeAgents.map((ag) => {
                  const cd = formatRemainingCountdown(ag.expiresAtMs, nowMs);
                  return (
                    <tr key={ag.accountId} className="hover:bg-ops-panel-alt/60">
                      <td className="py-2.5 pr-4 font-mono font-semibold text-terminal-text">
                        {ag.accountId}
                      </td>
                      <td className="py-2.5 pr-4 text-ops-p2">
                        {ag.executionNetwork === "NETWORK_MODE_MAINNET" ? "正式主网" : "联调测试网"}
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-terminal-muted">
                        {ag.walletAddressMasked}
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-terminal-text">
                        {ag.agentAddressMasked}
                      </td>
                      <td className="py-2.5 pr-4 font-semibold text-ops-ok">{cd.label}</td>
                      <td className="py-2.5 pr-4 text-right font-mono text-terminal-muted">
                        {ag.consecutiveFailures} 次
                      </td>
                      <td className="py-2.5 text-right">
                        <Button
                          variant="danger"
                          className="px-2.5 py-1 text-xs"
                          disabled={!canMutate}
                          onClick={() => openForceRotate(ag)}
                        >
                          <KeySquare className="h-3 w-3" />
                          发起更换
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
              安全隔离提示：平台服务费收款地址与费率已从此处隐藏，如需调整请前往「盈利与费率」通过 5 步安全确认向导修改。
            </span>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate("revenue")}
                className="inline-flex items-center gap-1 font-semibold underline cursor-pointer"
              >
                前往盈利与费率
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>

          <RuntimeConfigEditor
            runtimeConfigs={safeConfigs}
            canMutate={canMutate}
            onRequestConfirm={onRequestConfirm}
            onSaveRuntimeConfig={onSaveRuntimeConfig}
          />
        </div>
      )}
    </div>
  );
}
