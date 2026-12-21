import { Button, StatusBadge } from "@echelonfi/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Activity,
  BellRing,
  Cpu,
  FlaskConical,
  Globe,
  KeyRound,
  Radar,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AuthModal } from "./components/AuthModal.js";
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import { DecisionModule } from "./components/DecisionModule.js";
import { IntelModule } from "./components/IntelModule.js";
import { OpsAlertsModule } from "./components/OpsAlertsModule.js";
import { OverviewModule } from "./components/OverviewModule.js";
import { RadarModule } from "./components/RadarModule.js";
import { ResearchModule } from "./components/ResearchModule.js";
import {
  adminMutations,
  checkGatewayHealth,
  fetchAdminSnapshot,
  logoutAdminSession,
} from "./lib/adminApi.js";
import type {
  AdminModuleId,
  AdminSession,
  AdminSnapshot,
  ConfirmDialogRequest,
  NetworkModeLabel,
  PromptSkillView,
} from "./lib/adminTypes.js";
import { shortenHash } from "./lib/adminUtils.js";
import { createAdminSnapshot } from "./lib/mockData.js";

const queryClient = new QueryClient();

export interface AdminNavItem {
  readonly id: AdminModuleId;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export const ADMIN_NAV_ITEMS: readonly AdminNavItem[] = [
  {
    id: "overview",
    label: "系统总览与存储水位",
    shortLabel: "系统总览",
    description: "服务健康、system.parts 压缩比、双口径磁盘水位与 371 币同步",
  },
  {
    id: "radar",
    label: "锦鲤雷达治理",
    shortLabel: "锦鲤雷达",
    description: "活跃规则集权重、候选池队列淘汰审计与手动复算",
  },
  {
    id: "intel",
    label: "情报采集治理",
    shortLabel: "情报治理",
    description: "数据源注册表、风险分类字典与资产别名热配置",
  },
  {
    id: "decision",
    label: "决策 Prompt Skill 与配额",
    shortLabel: "决策与配额",
    description: "活跃 Skill 切换、prompt_cache 命中率与 Gemini UTC 配额",
  },
  {
    id: "research",
    label: "AI 研究中心与提案审批",
    shortLabel: "研究与审批",
    description: "实验轮次评审、提案列表与 expected_digest 审批回滚",
  },
  {
    id: "ops",
    label: "运维告警、DLQ 与 Agent 监控",
    shortLabel: "告警与 DLQ",
    description: "告警闭环、死信重放与 30d Agent 过期倒计时健康表",
  },
];

function navIcon(id: AdminModuleId) {
  switch (id) {
    case "overview":
      return <Activity className="h-4 w-4 shrink-0" />;
    case "radar":
      return <Radar className="h-4 w-4 shrink-0" />;
    case "intel":
      return <Globe className="h-4 w-4 shrink-0" />;
    case "decision":
      return <Cpu className="h-4 w-4 shrink-0" />;
    case "research":
      return <FlaskConical className="h-4 w-4 shrink-0" />;
    case "ops":
      return <BellRing className="h-4 w-4 shrink-0" />;
  }
}

interface ToastState {
  readonly tone: "ok" | "warn" | "err";
  readonly text: string;
}

export interface AdminConsoleProps {
  readonly initialModule?: AdminModuleId;
  readonly initialSnapshot?: AdminSnapshot;
  readonly initialNowMs?: number;
}

export function AdminConsole({
  initialModule = "overview",
  initialSnapshot,
  initialNowMs,
}: AdminConsoleProps) {
  const [activeModule, setActiveModule] = useState<AdminModuleId>(initialModule);
  const [snapshot, setSnapshot] = useState<AdminSnapshot>(
    () => initialSnapshot ?? createAdminSnapshot(),
  );
  const [dataSource, setDataSource] = useState<"live" | "snapshot">("snapshot");
  const [gatewayOnline, setGatewayOnline] = useState<boolean>(false);
  const [gatewayLabel, setGatewayLabel] = useState<string>("检测中");
  const [bannerNote, setBannerNote] = useState<string | null>(
    "当前处于离线治理演练模式，登录管理员会话并连接网关后自动同步实时数据。",
  );
  const [session, setSession] = useState<AdminSession | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [confirmReq, setConfirmReq] = useState<ConfirmDialogRequest | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const showToast = useCallback((tone: ToastState["tone"], text: string) => {
    setToast({ tone, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const refreshAll = useCallback(
    async (activeSession: AdminSession | null = session) => {
      setRefreshing(true);
      try {
        const [health, loaded] = await Promise.all([
          checkGatewayHealth(),
          fetchAdminSnapshot(activeSession?.accessToken),
        ]);
        setGatewayOnline(health.online);
        setGatewayLabel(health.statusText);
        setSnapshot(loaded.snapshot);
        setDataSource(loaded.source);
        setBannerNote(loaded.warning ?? null);
      } finally {
        setRefreshing(false);
      }
    },
    [session],
  );

  useEffect(() => {
    if (initialSnapshot) return;
    void refreshAll(null);
  }, [initialSnapshot, refreshAll]);

  const openAlertsCount = snapshot.alerts.filter((a) => a.status === "open").length;
  const pendingProposalsCount = snapshot.proposals.filter(
    (p) => p.status === "pending_review",
  ).length;
  const pendingDlqCount = snapshot.deadLetters.filter((d) => d.status === "pending").length;

  const badgeCount = (id: AdminModuleId): number => {
    if (id === "research") return pendingProposalsCount;
    if (id === "ops") return openAlertsCount + pendingDlqCount;
    return 0;
  };

  const handleAuthenticated = (nextSession: AdminSession) => {
    setSession(nextSession);
    showToast("ok", `已挂载管理员会话：${shortenHash(nextSession.walletAddress, 8, 6)}`);
    void refreshAll(nextSession);
  };

  const handleLogout = () => {
    const token = session?.accessToken;
    setSession(null);
    setDataSource("snapshot");
    setBannerNote("管理员会话已注销，已切换为只读离线演练视图。");
    if (token) {
      void logoutAdminSession(token).catch(() => undefined);
    }
    showToast("warn", "已注销管理员会话");
  };

  const handleTriggerRescore = async (params: {
    signalNetwork: NetworkModeLabel;
    rulesetHash: string;
    reason: string;
  }) => {
    if (session) {
      await adminMutations.triggerRadarRescore(params, session.accessToken);
      showToast("ok", `已向网关投递雷达复算任务（${params.signalNetwork}）`);
    } else {
      showToast(
        "warn",
        `演练模式已模拟投递雷达复算（规则 ${shortenHash(params.rulesetHash, 8, 4)}）`,
      );
    }
  };

  const handleSaveRuntimeConfig = async (params: {
    configNamespace: string;
    expectedConfigDigest: string;
    payloadJson: string;
    reason: string;
  }) => {
    let nextDigest = `sha256:${Math.random().toString(16).slice(2, 18)}`;
    if (session) {
      const resp = await adminMutations.updateRuntimeConfig(params, session.accessToken);
      if (resp.configDigest) nextDigest = resp.configDigest;
    }
    setSnapshot((prev) => ({
      ...prev,
      runtimeConfigs: prev.runtimeConfigs.map((cfg) =>
        cfg.configNamespace === params.configNamespace
          ? {
              ...cfg,
              payloadJson: params.payloadJson,
              configDigest: nextDigest,
              reason: params.reason,
              updatedBy: session?.subjectId ?? "admin-preview",
              activatedAtMs: Date.now(),
            }
          : cfg,
      ),
    }));
    showToast(
      session ? "ok" : "warn",
      `${session ? "热更新已写入" : "演练模式已更新"} ${params.configNamespace} (${shortenHash(nextDigest, 12, 4)})`,
    );
  };

  const handleActivateSkill = async (skill: PromptSkillView, reason: string) => {
    if (session) {
      await adminMutations.activatePromptSkill(skill, reason, session.accessToken);
    }
    setSnapshot((prev) => ({
      ...prev,
      promptSkills: prev.promptSkills.map((s) => ({
        ...s,
        isActive: s.skillId === skill.skillId,
      })),
    }));
    showToast(session ? "ok" : "warn", `已切换活跃 Prompt Skill：${skill.title}`);
  };

  const handleSubmitReleaseProposal = async (params: {
    targetService: string;
    targetVersion: string;
    gitCommitSha: string;
    prevCommitSha?: string;
    title: string;
    summary?: string;
  }) => {
    if (session) {
      await adminMutations.submitReleaseProposal(params, session.accessToken);
      showToast("ok", `已提交 ${params.targetService} ${params.targetVersion} 迭代申请`);
      void refreshAll(session);
    } else {
      showToast(
        "warn",
        `演练模式：已模拟提交 ${params.targetService} ${params.targetVersion} 迭代申请`,
      );
    }
  };

  const handleApproveProposal = async (params: {
    proposalId: string;
    expectedDigest: string;
    reason: string;
  }) => {
    if (session) {
      await adminMutations.approveProposal(params, session.accessToken);
    }
    setSnapshot((prev) => ({
      ...prev,
      proposals: prev.proposals.map((p) =>
        p.proposalId === params.proposalId
          ? {
              ...p,
              status: "releasing",
              reviewedBy: session?.subjectId ?? "admin-preview",
              reviewComment: params.reason,
              updatedAtMs: Date.now(),
            }
          : p,
      ),
    }));
    showToast(
      session ? "ok" : "warn",
      `提案 ${params.proposalId} 已通过 expected_digest 核验并进入发布中`,
    );
  };

  const handleRejectProposal = async (params: { proposalId: string; reason: string }) => {
    if (session) {
      await adminMutations.rejectProposal(params, session.accessToken);
    }
    setSnapshot((prev) => ({
      ...prev,
      proposals: prev.proposals.map((p) =>
        p.proposalId === params.proposalId
          ? {
              ...p,
              status: "rejected",
              reviewedBy: session?.subjectId ?? "admin-preview",
              reviewComment: params.reason,
              updatedAtMs: Date.now(),
            }
          : p,
      ),
    }));
    showToast(session ? "ok" : "warn", `提案 ${params.proposalId} 已驳回并记录审计备注`);
  };

  const handleRollbackProposal = async (params: { proposalId: string; reason: string }) => {
    if (session) {
      await adminMutations.rollbackProposal(params, session.accessToken);
    }
    setSnapshot((prev) => ({
      ...prev,
      proposals: prev.proposals.map((p) =>
        p.proposalId === params.proposalId
          ? {
              ...p,
              status: "rolled_back",
              reviewedBy: session?.subjectId ?? "admin-preview",
              reviewComment: params.reason,
              updatedAtMs: Date.now(),
            }
          : p,
      ),
    }));
    showToast(session ? "ok" : "warn", `提案 ${params.proposalId} 已触发基线回滚`);
  };

  const handleAckAlert = async (params: { alertId: string; note: string }) => {
    if (session) {
      await adminMutations.ackAlertEvent(params, session.accessToken);
    }
    setSnapshot((prev) => ({
      ...prev,
      alerts: prev.alerts.map((a) =>
        a.alertId === params.alertId
          ? {
              ...a,
              status: "acknowledged",
              acknowledgedBy: session?.subjectId ?? "admin-preview",
            }
          : a,
      ),
    }));
    showToast(session ? "ok" : "warn", `告警 ${params.alertId} 已确认闭环`);
  };

  const handleReplayDeadLetter = async (params: { deadLetterId: string; note: string }) => {
    if (session) {
      await adminMutations.replayDeadLetter(params, session.accessToken);
    }
    setSnapshot((prev) => ({
      ...prev,
      deadLetters: prev.deadLetters.map((d) =>
        d.id === params.deadLetterId
          ? {
              ...d,
              status: "replayed",
              replayedBy: session?.subjectId ?? "admin-preview",
              replayedAtMs: Date.now(),
            }
          : d,
      ),
    }));
    showToast(session ? "ok" : "warn", `死信 ${params.deadLetterId} 已受控重放`);
  };

  const handleForceRotateAgent = async (params: {
    accountId: string;
    executionNetwork: NetworkModeLabel;
    reason: string;
  }) => {
    if (session) {
      await adminMutations.forceRotateAgent(params, session.accessToken);
    }
    setSnapshot((prev) => ({
      ...prev,
      agents: prev.agents.map((ag) =>
        ag.accountId === params.accountId
          ? { ...ag, renewState: "rotating", lastRotatedAtMs: Date.now() }
          : ag,
      ),
    }));
    showToast(session ? "ok" : "warn", `账户 ${params.accountId} 已触发 30d Agent 强制轮换`);
  };

  const currentNav = ADMIN_NAV_ITEMS.find((n) => n.id === activeModule) ?? {
    id: "overview" as const,
    label: "系统总览与存储水位",
    shortLabel: "系统总览",
    description: "服务健康、system.parts 压缩比、双口径磁盘水位与 371 币同步",
  };

  return (
    <div className="flex min-h-screen bg-ops-canvas text-terminal-text">
      <aside className="hidden w-64 shrink-0 flex-col border-r border-ops-border bg-ops-panel lg:flex">
        <div className="flex h-14 items-center gap-2.5 border-b border-ops-border px-4">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-ops-teal/15 text-ops-teal">
            <ShieldCheck className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="font-mono text-xs font-semibold tracking-wider text-terminal-text uppercase truncate">
              EchelonFi Admin
            </div>
            <div className="font-mono text-[10px] text-terminal-muted">运维治理台 · 端口 5281</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="治理模块导航">
          {ADMIN_NAV_ITEMS.map((item) => {
            const active = activeModule === item.id;
            const count = badgeCount(item.id);
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => setActiveModule(item.id)}
                className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? "border-ops-teal/40 bg-ops-teal/10 text-ops-teal"
                    : "border-transparent text-terminal-muted hover:bg-ops-panel-alt hover:text-terminal-text"
                }`}
              >
                <span className="flex items-center gap-2.5 truncate">
                  {navIcon(item.id)}
                  <span className="truncate">{item.shortLabel}</span>
                </span>
                {count > 0 && (
                  <span className="rounded-full bg-ops-p0/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold ops-tabular text-ops-p0">
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-ops-border p-3 font-mono text-[11px] space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-terminal-muted">绑定地址</span>
            <span className="ops-tabular text-ops-teal">127.0.0.1:5281</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-terminal-muted">内部直连</span>
            <span className="text-ops-p0">已物理阻断</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-terminal-muted">契约边界</span>
            <span className="text-terminal-text">public / admin</span>
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex flex-wrap items-center justify-between gap-3 border-b border-ops-border bg-ops-panel/95 px-5 py-3 backdrop-blur">
          <div className="min-w-0">
            <h1 className="text-sm font-semibold text-terminal-text truncate">
              {currentNav.label}
            </h1>
            <p className="text-xs text-terminal-muted truncate">{currentNav.description}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              tone={gatewayOnline ? "online" : "degraded"}
              label={gatewayOnline ? "网关在线" : gatewayLabel}
            />
            <StatusBadge
              tone={dataSource === "live" ? "online" : "pending"}
              label={dataSource === "live" ? "实时数据" : "演练快照"}
            />
            <Button
              variant="secondary"
              onClick={() => void refreshAll(session)}
              disabled={refreshing}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              刷新
            </Button>
            <Button variant={session ? "secondary" : "primary"} onClick={() => setAuthOpen(true)}>
              <KeyRound className="h-3.5 w-3.5" />
              {session ? shortenHash(session.walletAddress, 6, 4) : "管理员登录"}
            </Button>
          </div>
        </header>

        <nav
          className="flex gap-1.5 overflow-x-auto border-b border-ops-border bg-ops-panel px-4 py-2 lg:hidden"
          aria-label="移动端治理导航"
        >
          {ADMIN_NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveModule(item.id)}
              className={`shrink-0 rounded-md border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                activeModule === item.id
                  ? "border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                  : "border-ops-border bg-ops-canvas text-terminal-muted"
              }`}
            >
              {item.shortLabel}
            </button>
          ))}
        </nav>

        <main className="mx-auto w-full max-w-[1440px] flex-1 space-y-4 p-5">
          {bannerNote && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ops-p1/35 bg-ops-p1/10 px-4 py-2 text-xs text-ops-p1">
              <span>{bannerNote}</span>
              {!session && (
                <button
                  type="button"
                  onClick={() => setAuthOpen(true)}
                  className="font-mono font-semibold underline cursor-pointer"
                >
                  立即登录管理员会话
                </button>
              )}
            </div>
          )}

          {activeModule === "overview" && (
            <OverviewModule
              services={snapshot.services}
              disks={snapshot.disks}
              tables={snapshot.tables}
              watermarks={snapshot.watermarks}
              coinSync={snapshot.coinSync}
              observedAtMs={snapshot.observedAtMs}
            />
          )}

          {activeModule === "radar" && (
            <RadarModule
              rulesets={snapshot.rulesets}
              candidates={snapshot.candidates}
              onRequestConfirm={setConfirmReq}
              onTriggerRescore={handleTriggerRescore}
            />
          )}

          {activeModule === "intel" && (
            <IntelModule
              sources={snapshot.intelSources}
              taxonomies={snapshot.intelTaxonomies}
              runtimeConfigs={snapshot.runtimeConfigs}
              onRequestConfirm={setConfirmReq}
              onSaveRuntimeConfig={handleSaveRuntimeConfig}
            />
          )}

          {activeModule === "decision" && (
            <DecisionModule
              skills={snapshot.promptSkills}
              cacheEntries={snapshot.promptCacheEntries}
              quota={snapshot.geminiQuota}
              onRequestConfirm={setConfirmReq}
              onActivateSkill={handleActivateSkill}
            />
          )}

          {activeModule === "research" && (
            <ResearchModule
              experiments={snapshot.experiments}
              proposals={snapshot.proposals}
              onRequestConfirm={setConfirmReq}
              onSubmitReleaseProposal={handleSubmitReleaseProposal}
              onApproveProposal={handleApproveProposal}
              onRejectProposal={handleRejectProposal}
              onRollbackProposal={handleRollbackProposal}
            />
          )}

          {activeModule === "ops" && (
            <OpsAlertsModule
              alerts={snapshot.alerts}
              deadLetters={snapshot.deadLetters}
              agents={snapshot.agents}
              nowMs={initialNowMs ?? snapshot.observedAtMs}
              onRequestConfirm={setConfirmReq}
              onAckAlert={handleAckAlert}
              onReplayDeadLetter={handleReplayDeadLetter}
              onForceRotateAgent={handleForceRotateAgent}
            />
          )}
        </main>
      </div>

      <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(null)} />
      <AuthModal
        open={authOpen}
        session={session}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={handleAuthenticated}
        onLogout={handleLogout}
      />

      {toast && (
        <div
          role="status"
          className={`fixed right-5 bottom-5 z-50 rounded-lg border px-4 py-2.5 text-xs font-medium shadow-xl ${
            toast.tone === "ok"
              ? "border-ops-ok/50 bg-ops-panel text-ops-ok"
              : toast.tone === "err"
                ? "border-ops-p0/50 bg-ops-panel text-ops-p0"
                : "border-ops-p1/50 bg-ops-panel text-ops-p1"
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AdminConsole />
    </QueryClientProvider>
  );
}
