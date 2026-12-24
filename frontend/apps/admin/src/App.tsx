import { Button, ErrorBoundary, StatusBadge } from "@echelonfi/ui";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Activity,
  ArrowRightLeft,
  BellRing,
  Coins,
  History,
  KeyRound,
  Pause,
  Play,
  Radar,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AuthModal } from "./components/AuthModal.js";
import { BacktestModule, type BacktestFilterState } from "./components/BacktestModule.js";
import { ConfirmDialog } from "./components/ConfirmDialog.js";
import { CopyTradeModule, type CopyTradeFilterState } from "./components/CopyTradeModule.js";
import { OpsAlertsModule } from "./components/OpsAlertsModule.js";
import { OverviewModule } from "./components/OverviewModule.js";
import { PipelineModule } from "./components/PipelineModule.js";
import {
  RadarModule,
  type RadarCandidateFilterState,
  type RadarEventFilterState,
} from "./components/RadarModule.js";
import { RevenueModule } from "./components/RevenueModule.js";
import {
  adminMutations,
  checkGatewayHealth,
  fetchBacktestAssets,
  fetchBusinessOverview,
  fetchCopyTradeOverview,
  fetchOpsGovernance,
  fetchPipelineMeta,
  fetchRadarCandidates,
  fetchRadarFunnel,
  fetchRadarPoolEvents,
  fetchRadarRulesetsOnly,
  fetchRuntimeActivity,
  fetchSystemStatusOnly,
  isForbiddenError,
  isUnauthorizedError,
  logoutAdminSession,
  refreshAdminSession,
  type UpdateBuilderFeeConfigParams,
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
import { createEmptyAdminSnapshot } from "./lib/mockData.js";

const HasQueryClientContext = createContext(false);

const defaultQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export interface AdminNavItem {
  readonly id: AdminModuleId;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export const ADMIN_NAV_ITEMS: readonly AdminNavItem[] = [
  {
    id: "overview",
    label: "作战总览",
    shortLabel: "作战总览",
    description: "收益概览、核心服务健康状态、采集进度与告警态势",
  },
  {
    id: "revenue",
    label: "盈利与费率",
    shortLabel: "盈利与费率",
    description: "主网与测试网收益对账、用户授权覆盖率及收款地址安全变更",
  },
  {
    id: "copytrade",
    label: "跟单实况",
    shortLabel: "跟单实况",
    description: "全站跟单订阅、带单信号、下单指令与成交回报永久资产视图",
  },
  {
    id: "backtest",
    label: "历史回测",
    shortLabel: "历史回测",
    description: "独立实时回测队列与全站永久留存回测资产库（AI 自主进化数据底座）",
  },
  {
    id: "pipeline",
    label: "采集与数据",
    shortLabel: "采集与数据",
    description: "后台数据采集进度、资讯源管理与数据库磁盘空间",
  },
  {
    id: "radar",
    label: "锦鲤雷达",
    shortLabel: "锦鲤雷达",
    description: "筛选漏斗分布、淘汰原因分析、候选名单与变动记录",
  },
  {
    id: "ops",
    label: "运维与风控",
    shortLabel: "运维与风控",
    description: "服务运行动态、消息投递队列、告警处理、授权监控与系统参数",
  },
];

function navIcon(id: AdminModuleId) {
  switch (id) {
    case "overview":
      return <TrendingUp className="h-4 w-4 shrink-0" />;
    case "revenue":
      return <Coins className="h-4 w-4 shrink-0" />;
    case "copytrade":
      return <ArrowRightLeft className="h-4 w-4 shrink-0" />;
    case "backtest":
      return <History className="h-4 w-4 shrink-0" />;
    case "pipeline":
      return <Activity className="h-4 w-4 shrink-0" />;
    case "radar":
      return <Radar className="h-4 w-4 shrink-0" />;
    case "ops":
      return <BellRing className="h-4 w-4 shrink-0" />;
  }
}

interface ToastState {
  readonly tone: "ok" | "warn" | "err";
  readonly text: string;
}

const ADMIN_SESSION_STORAGE_KEY = "echelonfi.admin.session.v1";

function readPersistedAdminSession(): AdminSession | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    // 清理早期写入 localStorage 的旧会话键，避免长期落盘残留
    window.localStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
    const raw = window.sessionStorage.getItem(ADMIN_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AdminSession>;
    if (
      !parsed.accessToken ||
      !parsed.walletAddress ||
      !Array.isArray(parsed.roles)
    ) {
      window.sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
      return null;
    }
    if (
      !parsed.refreshToken &&
      (!parsed.expiresAtMs || parsed.expiresAtMs <= Date.now())
    ) {
      window.sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
      return null;
    }
    return parsed as AdminSession;
  } catch {
    return null;
  }
}

function persistAdminSession(sess: AdminSession | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
    if (!sess) {
      window.sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(ADMIN_SESSION_STORAGE_KEY, JSON.stringify(sess));
  } catch {
    // 忽略无存储权限环境
  }
}

export interface AdminConsoleProps {
  readonly initialModule?: AdminModuleId;
  readonly initialSnapshot?: AdminSnapshot;
  readonly initialNowMs?: number;
}

function AdminConsoleInner({
  initialModule = "overview",
  initialSnapshot,
  initialNowMs,
}: AdminConsoleProps) {
  const queryClient = useQueryClient();
  const [activeModule, setActiveModule] = useState<AdminModuleId>(initialModule);
  const [session, setSession] = useState<AdminSession | null>(() =>
    initialSnapshot ? null : readPersistedAdminSession(),
  );
  const [authOpen, setAuthOpen] = useState(false);
  const [confirmReq, setConfirmReq] = useState<ConfirmDialogRequest | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [countdown, setCountdown] = useState(10);
  const refreshingRef = useRef(false);

  const [candFilter, setCandFilter] = useState<RadarCandidateFilterState>({
    backfillStatus: "",
    antiCheatStatus: "",
    source: "",
    addressQuery: "",
    cursor: "",
  });
  const [evtFilter, setEvtFilter] = useState<RadarEventFilterState>({
    eventType: "",
    addressQuery: "",
    cursor: "",
  });
  const [copyTradeFilter, setCopyTradeFilter] = useState<CopyTradeFilterState>({
    executionNetwork: "",
    statusFilter: "",
    query: "",
  });
  const [backtestFilter, setBacktestFilter] = useState<BacktestFilterState>({
    statusFilter: "",
    networkFilter: "",
    query: "",
    cursor: "",
  });

  const liveMode = !initialSnapshot;
  const isAdminSession = Boolean(session?.roles.includes("admin"));
  const token = session?.accessToken ?? "";
  const isAccessTokenStale = Boolean(
    session?.authMode === "siwe" &&
      session.refreshToken &&
      (!session.expiresAtMs || session.expiresAtMs <= Date.now() + 60_000),
  );
  const queryEnabled =
    liveMode && isAdminSession && !forbidden && Boolean(token) && !isAccessTokenStale;
  const canMutate = initialSnapshot ? true : isAdminSession;
  const fastInterval = autoRefresh ? 10_000 : false;
  const slowInterval = autoRefresh ? 30_000 : false;

  const showToast = useCallback((tone: ToastState["tone"], text: string) => {
    setToast({ tone, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!queryEnabled || !autoRefresh) return;
    setCountdown(10);
    const timer = window.setInterval(() => {
      setCountdown((prev) => (prev <= 1 ? 10 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [queryEnabled, autoRefresh]);

  // 页面刷新恢复会话后，若 accessToken 已临近或过期且存在 refreshToken，主动静默续期避免先撞 401
  useEffect(() => {
    if (
      initialSnapshot ||
      session?.authMode !== "siwe" ||
      !session.refreshToken ||
      !isAccessTokenStale ||
      refreshingRef.current
    ) {
      return;
    }
    refreshingRef.current = true;
    void refreshAdminSession(session.refreshToken, session)
      .then((nextSession) => {
        persistAdminSession(nextSession);
        setSession(nextSession);
        void queryClient.invalidateQueries({ queryKey: ["admin"] });
      })
      .catch(() => {
        persistAdminSession(null);
        setSession(null);
        setForbidden(false);
        setAuthOpen(true);
        showToast("err", "管理员会话已失效，请重新签名登录");
      })
      .finally(() => {
        refreshingRef.current = false;
      });
  }, [initialSnapshot, isAccessTokenStale, queryClient, session, showToast]);

  const handleQueryError = useCallback(
    (err: unknown) => {
      if (!err) return;
      if (isUnauthorizedError(err)) {
        if (
          session?.authMode === "siwe" &&
          session.refreshToken &&
          !refreshingRef.current
        ) {
          refreshingRef.current = true;
          void refreshAdminSession(session.refreshToken, session)
            .then((nextSession) => {
              persistAdminSession(nextSession);
              setSession(nextSession);
              void queryClient.invalidateQueries({ queryKey: ["admin"] });
            })
            .catch(() => {
              persistAdminSession(null);
              setSession(null);
              setForbidden(false);
              setAuthOpen(true);
              showToast("err", "管理员会话已失效（401），请重新登录");
            })
            .finally(() => {
              refreshingRef.current = false;
            });
          return;
        }
        persistAdminSession(null);
        setSession(null);
        setForbidden(false);
        setAuthOpen(true);
        showToast("err", "管理员会话已失效（401），请重新登录");
      } else if (isForbiddenError(err)) {
        setForbidden(true);
        showToast("warn", "当前钱包无管理员权限（403）");
      }
    },
    [queryClient, session, showToast],
  );

  const healthQuery = useQuery({
    queryKey: ["admin", "gateway-health"],
    queryFn: () => checkGatewayHealth(),
    enabled: liveMode,
    refetchInterval: fastInterval,
  });

  const sysStatusQuery = useQuery({
    queryKey: ["admin", "system-status", token],
    queryFn: () => fetchSystemStatusOnly(token),
    enabled: queryEnabled && (activeModule === "overview" || activeModule === "ops"),
    refetchInterval: fastInterval,
  });

  const runtimeQuery = useQuery({
    queryKey: ["admin", "runtime-activity", token],
    queryFn: () => fetchRuntimeActivity(token),
    enabled:
      queryEnabled &&
      (activeModule === "overview" || activeModule === "pipeline" || activeModule === "ops"),
    refetchInterval: fastInterval,
  });

  const businessQuery = useQuery({
    queryKey: ["admin", "business-overview", token],
    queryFn: () => fetchBusinessOverview(token),
    enabled: queryEnabled && (activeModule === "overview" || activeModule === "revenue"),
    refetchInterval: slowInterval,
  });

  const pipelineMetaQuery = useQuery({
    queryKey: ["admin", "pipeline-meta", token],
    queryFn: () => fetchPipelineMeta(token),
    enabled: queryEnabled && activeModule === "pipeline",
    refetchInterval: slowInterval,
  });

  const radarFunnelQuery = useQuery({
    queryKey: ["admin", "radar-funnel", token],
    queryFn: () => fetchRadarFunnel(token),
    enabled: queryEnabled && (activeModule === "overview" || activeModule === "radar"),
    refetchInterval: fastInterval,
  });

  const radarCandidatesQuery = useQuery({
    queryKey: ["admin", "radar-candidates", token, candFilter],
    queryFn: () =>
      fetchRadarCandidates(
        {
          backfillStatusFilter: candFilter.backfillStatus,
          antiCheatStatusFilter: candFilter.antiCheatStatus,
          sourceFilter: candFilter.source,
          addressQuery: candFilter.addressQuery,
          cursor: candFilter.cursor,
          limit: 30,
        },
        token,
      ),
    enabled: queryEnabled && activeModule === "radar",
    refetchInterval: slowInterval,
  });

  const radarEventsQuery = useQuery({
    queryKey: ["admin", "radar-events", token, evtFilter],
    queryFn: () =>
      fetchRadarPoolEvents(
        {
          eventTypeFilter: evtFilter.eventType,
          addressQuery: evtFilter.addressQuery,
          cursor: evtFilter.cursor,
          limit: 30,
        },
        token,
      ),
    enabled: queryEnabled && activeModule === "radar",
    refetchInterval: slowInterval,
  });

  const radarRulesetsQuery = useQuery({
    queryKey: ["admin", "radar-rulesets", token],
    queryFn: () => fetchRadarRulesetsOnly(token),
    enabled: queryEnabled && activeModule === "radar",
    refetchInterval: slowInterval,
  });

  const opsGovQuery = useQuery({
    queryKey: ["admin", "ops-gov", token],
    queryFn: () => fetchOpsGovernance(token),
    enabled:
      queryEnabled &&
      (activeModule === "overview" || activeModule === "pipeline" || activeModule === "ops"),
    refetchInterval: slowInterval,
  });

  const copyTradeQuery = useQuery({
    queryKey: ["admin", "copy-trade", token, copyTradeFilter],
    queryFn: () =>
      fetchCopyTradeOverview(
        {
          executionNetwork: copyTradeFilter.executionNetwork,
          statusFilter: copyTradeFilter.statusFilter,
          query: copyTradeFilter.query,
          limit: 30,
        },
        token,
      ),
    enabled: queryEnabled && activeModule === "copytrade",
    refetchInterval: fastInterval,
  });

  const backtestAssetsQuery = useQuery({
    queryKey: ["admin", "backtest-assets", token, backtestFilter],
    queryFn: () =>
      fetchBacktestAssets(
        {
          statusFilter: backtestFilter.statusFilter,
          networkFilter: backtestFilter.networkFilter,
          query: backtestFilter.query,
          cursor: backtestFilter.cursor,
          limit: 30,
        },
        token,
      ),
    enabled: queryEnabled && activeModule === "backtest",
    refetchInterval: fastInterval,
  });

  useEffect(() => {
    const firstErr =
      sysStatusQuery.error ??
      runtimeQuery.error ??
      businessQuery.error ??
      pipelineMetaQuery.error ??
      radarFunnelQuery.error ??
      radarCandidatesQuery.error ??
      radarEventsQuery.error ??
      radarRulesetsQuery.error ??
      opsGovQuery.error ??
      copyTradeQuery.error ??
      backtestAssetsQuery.error;
    if (firstErr) handleQueryError(firstErr);
  }, [
    sysStatusQuery.error,
    runtimeQuery.error,
    businessQuery.error,
    pipelineMetaQuery.error,
    radarFunnelQuery.error,
    radarCandidatesQuery.error,
    radarEventsQuery.error,
    radarRulesetsQuery.error,
    opsGovQuery.error,
    copyTradeQuery.error,
    backtestAssetsQuery.error,
    handleQueryError,
  ]);

  const empty = createEmptyAdminSnapshot(initialNowMs);
  const services = initialSnapshot ? initialSnapshot.services : (sysStatusQuery.data?.services ?? []);
  const disks = initialSnapshot
    ? initialSnapshot.disks
    : (pipelineMetaQuery.data?.disks ?? sysStatusQuery.data?.disks ?? []);
  const tables = initialSnapshot ? initialSnapshot.tables : (pipelineMetaQuery.data?.tables ?? []);
  const watermarks = initialSnapshot
    ? initialSnapshot.watermarks
    : (pipelineMetaQuery.data?.watermarks ?? []);
  const intelSources = initialSnapshot
    ? initialSnapshot.intelSources
    : (pipelineMetaQuery.data?.intelSources ?? []);
  const intelTaxonomies = initialSnapshot
    ? initialSnapshot.intelTaxonomies
    : (pipelineMetaQuery.data?.intelTaxonomies ?? []);
  const rulesets = initialSnapshot ? initialSnapshot.rulesets : (radarRulesetsQuery.data ?? []);
  const alerts = initialSnapshot ? initialSnapshot.alerts : (opsGovQuery.data?.alerts ?? []);
  const deadLetters = initialSnapshot
    ? initialSnapshot.deadLetters
    : (opsGovQuery.data?.deadLetters ?? []);
  const runtimeConfigs = initialSnapshot
    ? initialSnapshot.runtimeConfigs
    : (opsGovQuery.data?.runtimeConfigs ?? []);
  const promptSkills = initialSnapshot
    ? initialSnapshot.promptSkills
    : (opsGovQuery.data?.promptSkills ?? []);
  const promptCacheEntries = initialSnapshot
    ? initialSnapshot.promptCacheEntries
    : (opsGovQuery.data?.promptCacheEntries ?? []);
  const agents = initialSnapshot ? initialSnapshot.agents : empty.agents;
  const geminiQuota = initialSnapshot ? initialSnapshot.geminiQuota : null;
  const businessOverview = initialSnapshot
    ? (initialSnapshot.businessOverview ?? null)
    : (businessQuery.data ?? null);
  const runtimeActivity = initialSnapshot
    ? (initialSnapshot.runtimeActivity ?? null)
    : (runtimeQuery.data ?? null);
  const radarFunnel = initialSnapshot
    ? (initialSnapshot.radarFunnel ?? null)
    : (radarFunnelQuery.data ?? null);
  const radarCandidatesPage = initialSnapshot
    ? (initialSnapshot.radarCandidatesPage ?? {
        items: [],
        totalCount: 0,
        hasMore: false,
        nextCursor: "",
      })
    : (radarCandidatesQuery.data ?? {
        items: [],
        totalCount: 0,
        hasMore: false,
        nextCursor: "",
      });
  const radarPoolEventsPage = initialSnapshot
    ? (initialSnapshot.radarPoolEventsPage ?? {
        items: [],
        totalCount: 0,
        hasMore: false,
        nextCursor: "",
      })
    : (radarEventsQuery.data ?? {
        items: [],
        totalCount: 0,
        hasMore: false,
        nextCursor: "",
      });
  const copyTradeOverview = initialSnapshot
    ? (initialSnapshot.copyTradeOverview ?? null)
    : (copyTradeQuery.data ?? null);
  const backtestAssetsPage = initialSnapshot
    ? (initialSnapshot.backtestAssetsPage ?? null)
    : (backtestAssetsQuery.data ?? null);
  const observedAtMs =
    initialNowMs ??
    initialSnapshot?.observedAtMs ??
    runtimeQuery.data?.observedAtMs ??
    sysStatusQuery.data?.observedAtMs ??
    empty.observedAtMs;

  const isFetchingAny =
    sysStatusQuery.isFetching ||
    runtimeQuery.isFetching ||
    businessQuery.isFetching ||
    pipelineMetaQuery.isFetching ||
    radarFunnelQuery.isFetching ||
    opsGovQuery.isFetching ||
    copyTradeQuery.isFetching ||
    backtestAssetsQuery.isFetching;

  const gatewayOnline = healthQuery.data?.online ?? false;
  const gatewayLabel = healthQuery.data?.statusText ?? (liveMode ? "检测中" : "离线预览");
  const hasAnyError = Boolean(
    sysStatusQuery.isError ||
      runtimeQuery.isError ||
      businessQuery.isError ||
      pipelineMetaQuery.isError ||
      radarFunnelQuery.isError ||
      opsGovQuery.isError ||
      copyTradeQuery.isError ||
      backtestAssetsQuery.isError,
  );
  const dataSource: "live" | "empty" | "error" = hasAnyError
    ? "error"
    : queryEnabled || Boolean(initialSnapshot)
      ? "live"
      : "empty";

  const openAlertsCount = alerts.filter((a) => a.status === "firing").length;
  const pendingDlqCount = deadLetters.filter(
    (d) => d.status === "open" || d.status === "pending",
  ).length;

  const refreshNow = useCallback(async () => {
    setCountdown(10);
    await queryClient.invalidateQueries({ queryKey: ["admin"] });
  }, [queryClient]);

  const handleAuthenticated = (nextSession: AdminSession) => {
    persistAdminSession(nextSession);
    setSession(nextSession);
    if (!nextSession.roles.includes("admin")) {
      setForbidden(true);
      showToast("warn", "当前钱包未授予管理员权限");
      return;
    }
    setForbidden(false);
    showToast("ok", `已挂载管理员会话：${shortenHash(nextSession.walletAddress, 8, 6)}`);
    void queryClient.invalidateQueries({ queryKey: ["admin"] });
  };

  const handleLogout = () => {
    const activeToken = session?.accessToken;
    persistAdminSession(null);
    setSession(null);
    setForbidden(false);
    queryClient.removeQueries({ queryKey: ["admin"] });
    if (activeToken) {
      void logoutAdminSession(activeToken).catch(() => undefined);
    }
    showToast("warn", "已注销管理员会话");
  };

  const requireSession = (): AdminSession => {
    if (!session) {
      setAuthOpen(true);
      showToast("warn", "请先登录管理员会话后再执行写操作");
      throw new Error("请先登录管理员会话");
    }
    return session;
  };

  const handleUpdateBuilderFee = async (params: UpdateBuilderFeeConfigParams) => {
    const active = requireSession();
    const resp = await adminMutations.updateBuilderFeeConfig(params, active.accessToken);
    showToast("ok", `Builder Fee 配置已更新并写入审计日志`);
    await queryClient.invalidateQueries({ queryKey: ["admin", "business-overview"] });
    return resp;
  };

  const handleTriggerRescore = async (params: {
    signalNetwork: NetworkModeLabel;
    rulesetHash: string;
    reason: string;
  }) => {
    const active = requireSession();
    await adminMutations.triggerRadarRescore(params, active.accessToken);
    showToast("ok", `已向网关投递雷达复算任务（${params.signalNetwork}）`);
    await queryClient.invalidateQueries({ queryKey: ["admin", "radar-funnel"] });
  };

  const handleSaveRuntimeConfig = async (params: {
    configNamespace: string;
    expectedConfigDigest: string;
    payloadJson: string;
    reason: string;
  }) => {
    const active = requireSession();
    const resp = await adminMutations.updateRuntimeConfig(params, active.accessToken);
    showToast(
      "ok",
      `热更新已写入 ${params.configNamespace} (${shortenHash(resp.configDigest ?? "", 12, 4)})`,
    );
    await queryClient.invalidateQueries({ queryKey: ["admin", "ops-gov"] });
  };

  const handleActivateSkill = async (skill: PromptSkillView, reason: string) => {
    const active = requireSession();
    await adminMutations.activatePromptSkill(skill, reason, active.accessToken);
    showToast("ok", `已切换活跃 Prompt Skill：${skill.title}`);
    await queryClient.invalidateQueries({ queryKey: ["admin", "ops-gov"] });
  };

  const handleAckAlert = async (params: { alertId: string; note: string }) => {
    const active = requireSession();
    await adminMutations.ackAlertEvent(params, active.accessToken);
    showToast("ok", `告警 ${params.alertId} 已确认闭环`);
    await queryClient.invalidateQueries({ queryKey: ["admin", "ops-gov"] });
  };

  const handleReplayDeadLetter = async (params: { deadLetterId: string; note: string }) => {
    const active = requireSession();
    await adminMutations.replayDeadLetter(params, active.accessToken);
    showToast("ok", `死信 ${params.deadLetterId} 已受控重放`);
    await queryClient.invalidateQueries({ queryKey: ["admin", "ops-gov"] });
  };

  const handleForceRotateAgent = async (params: {
    accountId: string;
    executionNetwork: NetworkModeLabel;
    reason: string;
  }) => {
    const active = requireSession();
    await adminMutations.forceRotateAgent(params, active.accessToken);
    showToast("ok", `账户 ${params.accountId} 已提交 180d Agent 强制轮换`);
  };

  const currentNav = ADMIN_NAV_ITEMS.find((n) => n.id === activeModule) ?? ADMIN_NAV_ITEMS[0]!;

  return (
    <div className="flex min-h-screen bg-ops-canvas text-terminal-text">
      <aside className="hidden w-64 shrink-0 flex-col border-r border-ops-border bg-ops-panel lg:sticky lg:top-0 lg:flex lg:h-screen">
        <div className="flex h-14 items-center gap-2.5 border-b border-ops-border px-4">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-ops-teal/15 text-ops-teal">
            <ShieldCheck className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="font-mono text-xs font-semibold tracking-wider text-terminal-text uppercase truncate">
              EchelonFi Admin
            </div>
            <div className="font-mono text-[10px] text-terminal-muted">作战治理台 · 端口 5281</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="治理模块导航">
          {ADMIN_NAV_ITEMS.map((item) => {
            const active = activeModule === item.id;
            const count = item.id === "ops" ? openAlertsCount + pendingDlqCount : 0;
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

        <div className="border-t border-ops-border p-3 text-[11px] space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-terminal-muted">管理台地址</span>
            <span className="font-mono ops-tabular text-ops-teal">127.0.0.1:5281</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-terminal-muted">内网直连</span>
            <span className="text-ops-ok">已安全隔离</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-terminal-muted">访问权限</span>
            <span className="text-terminal-text">仅限管理员</span>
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
              tone={
                dataSource === "live" ? "online" : dataSource === "error" ? "offline" : "pending"
              }
              label={
                dataSource === "live" ? "实时数据" : dataSource === "error" ? "接口异常" : "待登录"
              }
            />
            <button
              type="button"
              onClick={() => setAutoRefresh((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border border-ops-border bg-ops-canvas px-2.5 py-1.5 font-mono text-[11px] ops-tabular text-terminal-muted hover:text-terminal-text cursor-pointer"
            >
              {autoRefresh ? <Pause className="h-3 w-3 text-ops-teal" /> : <Play className="h-3 w-3 text-ops-p1" />}
              {autoRefresh ? `自动刷新 ${countdown}s` : "已暂停"}
            </button>
            <Button variant="secondary" onClick={() => void refreshNow()} disabled={isFetchingAny}>
              <RefreshCw className={`h-3.5 w-3.5 ${isFetchingAny ? "animate-spin" : ""}`} />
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
          {!session && liveMode && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ops-p1/35 bg-ops-p1/10 px-4 py-2 text-xs text-ops-p1">
              <span>当前未登录管理员会话，请点击右上角登录后同步网关实时数据。</span>
              <button
                type="button"
                onClick={() => setAuthOpen(true)}
                className="font-mono font-semibold underline cursor-pointer"
              >
                立即登录管理员会话
              </button>
            </div>
          )}

          {forbidden && session ? (
            <div
              data-testid="admin-forbidden-gate"
              className="mx-auto my-12 max-w-lg rounded-xl border border-ops-p1/40 bg-ops-panel p-6 text-center space-y-4"
            >
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-ops-p1/40 bg-ops-p1/10 text-ops-p1">
                <ShieldCheck className="h-6 w-6" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-terminal-text">当前钱包无管理员权限</h2>
                <p className="text-xs leading-relaxed text-terminal-muted">
                  已连接钱包{" "}
                  <span className="font-mono text-terminal-text">
                    {shortenHash(session.walletAddress, 10, 8)}
                  </span>{" "}
                  当前角色为{" "}
                  <span className="rounded border border-ops-border bg-ops-panel-alt px-1.5 py-0.5 font-mono text-[11px] text-ops-p1">
                    {session.roles.join(", ") || "user"}
                  </span>
                  未在管理员白名单中，后台已暂停加载管理数据。
                </p>
              </div>
              <div className="flex items-center justify-center gap-2 pt-1">
                <Button variant="primary" onClick={() => setAuthOpen(true)}>
                  <KeyRound className="h-3.5 w-3.5" />
                  切换钱包登录
                </Button>
                <Button variant="secondary" onClick={handleLogout}>
                  断开连接
                </Button>
              </div>
            </div>
          ) : (
            <ErrorBoundary>
              {activeModule === "overview" && (
                <OverviewModule
                  services={services}
                  businessOverview={businessOverview}
                  runtimeActivity={runtimeActivity}
                  radarFunnel={radarFunnel}
                  alerts={alerts}
                  observedAtMs={observedAtMs}
                  onNavigate={setActiveModule}
                />
              )}

              {activeModule === "revenue" && (
                <RevenueModule
                  overview={businessOverview}
                  adminWallet={session?.walletAddress ?? ""}
                  canMutate={canMutate}
                  onUpdateBuilderFee={handleUpdateBuilderFee}
                />
              )}

              {activeModule === "copytrade" && (
                <CopyTradeModule
                  overview={copyTradeOverview}
                  filter={copyTradeFilter}
                  onFilterChange={setCopyTradeFilter}
                />
              )}

              {activeModule === "backtest" && (
                <BacktestModule
                  page={backtestAssetsPage}
                  filter={backtestFilter}
                  onFilterChange={setBacktestFilter}
                />
              )}

              {activeModule === "pipeline" && (
                <PipelineModule
                  pipelines={runtimeActivity?.pipelines ?? []}
                  watermarks={watermarks}
                  disks={disks}
                  tables={tables}
                  intelSources={intelSources}
                  intelTaxonomies={intelTaxonomies}
                  runtimeConfigs={runtimeConfigs}
                  canMutate={canMutate}
                  nowMs={observedAtMs}
                  onRequestConfirm={setConfirmReq}
                  onSaveRuntimeConfig={handleSaveRuntimeConfig}
                />
              )}

              {activeModule === "radar" && (
                <RadarModule
                  rulesets={rulesets}
                  funnel={radarFunnel}
                  candidatesPage={radarCandidatesPage}
                  poolEventsPage={radarPoolEventsPage}
                  candidateFilter={candFilter}
                  eventFilter={evtFilter}
                  onCandidateFilterChange={setCandFilter}
                  onEventFilterChange={setEvtFilter}
                  canMutate={canMutate}
                  onRequestConfirm={setConfirmReq}
                  onTriggerRescore={handleTriggerRescore}
                />
              )}

              {activeModule === "ops" && (
                <OpsAlertsModule
                  alerts={alerts}
                  deadLetters={deadLetters}
                  agents={agents}
                  runtimeActivity={runtimeActivity}
                  promptSkills={promptSkills}
                  promptCacheEntries={promptCacheEntries}
                  geminiQuota={geminiQuota}
                  runtimeConfigs={runtimeConfigs}
                  nowMs={observedAtMs}
                  canMutate={canMutate}
                  onNavigate={setActiveModule}
                  onRequestConfirm={setConfirmReq}
                  onAckAlert={handleAckAlert}
                  onReplayDeadLetter={handleReplayDeadLetter}
                  onForceRotateAgent={handleForceRotateAgent}
                  onActivateSkill={handleActivateSkill}
                  onSaveRuntimeConfig={handleSaveRuntimeConfig}
                />
              )}
            </ErrorBoundary>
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

export function AdminConsole(props: AdminConsoleProps) {
  const hasProvider = useContext(HasQueryClientContext);
  if (hasProvider) {
    return <AdminConsoleInner {...props} />;
  }
  return (
    <QueryClientProvider client={defaultQueryClient}>
      <HasQueryClientContext.Provider value={true}>
        <AdminConsoleInner {...props} />
      </HasQueryClientContext.Provider>
    </QueryClientProvider>
  );
}

export function App() {
  return <AdminConsole />;
}
