import { ErrorBoundary } from "@echelonfi/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccountBalanceBar } from "./components/AccountBalanceBar.js";
import { BacktestPanel } from "./components/BacktestPanel.js";
import { CopyConsolePanel } from "./components/CopyConsolePanel.js";
import { DecisionDetailDrawer } from "./components/DecisionDetailDrawer.js";
import { IntelStreamPanel } from "./components/IntelStreamPanel.js";
import { RadarPanel } from "./components/RadarPanel.js";
import { TopBar } from "./components/TopBar.js";
import { WalletModal } from "./components/WalletModal.js";
import {
  checkGatewayHealth,
  controlBacktestJob,
  createBacktestJob,
  createCopySubscription,
  ensureTradingAccounts,
  fetchAgentHealth,
  fetchDecisionDetail,
  fetchIntelEvents,
  fetchMacroIndices,
  fetchMarketCandles,
  fetchMyOrders,
  fetchMyProfile,
  fetchMyRealizedPnlUsd,
  fetchMySubscriptions,
  fetchPublicLeaderboard,
  fetchSystemBanner,
  fetchWatchedTraders,
  getBacktestJob,
  issueSiweNonce,
  issueStreamTicket,
  listBacktestJobs,
  listBacktestOperations,
  logoutSession,
  pauseCopySubscription,
  refreshAuthSession,
  requestAgentRenewal,
  setUnauthorizedHandler,
  stopCopySubscription,
  verifySiweSignature,
} from "./lib/api.js";
import {
  createIdempotencyKey,
  filterEligibleTraders,
  formatUsd,
  protoBandToLocal,
} from "./lib/format.js";
import type { BuilderFeeProfile } from "./lib/api.js";
import {
  submitApproveAgentViaWallet,
  submitApproveBuilderFeeViaWallet,
  submitWithdrawViaWallet,
} from "./lib/hlActions.js";
import { fetchHlAccountStates, networkToProtoEnum, protoEnumToNetwork } from "./lib/hlInfo.js";
import {
  DEMO_COPY_OPERATIONS,
  DEMO_INTEL_EVENTS,
  DEMO_MACRO_INDICES,
  DEMO_RAW_WHALE_POOL,
  DEMO_STREAM_NOTIFICATIONS,
} from "./lib/mockData.js";
import {
  type DiscoveredWallet,
  getActiveWalletProvider,
  setActiveWalletProvider,
} from "./lib/walletProviders.js";
import { connectStreamSocket } from "./lib/ws.js";
import type {
  ActiveCopySubscription,
  BacktestStartParams,
  CopyOperationRecord,
  DataSourceMode,
  DecisionDetailRecord,
  ExecutionNetwork,
  FundingAccountState,
  HlPortfolioState,
  IntelEventRecord,
  MacroIndexItem,
  StreamConnectionState,
  StreamNotification,
  SystemBannerState,
  TerminalTab,
  WalletSession,
  WhaleCandidate,
} from "./types/terminal.js";

const queryClient = new QueryClient();
const PUBLIC_POLL_INTERVAL_MS = 30_000;
const ARBITRUM_CHAIN_ID = 42161;
const NETWORK_STORAGE_KEY = "echelonfi_network";
const SESSION_STORAGE_KEY = "echelonfi_session";

function readPersistedSession(): WalletSession | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    // 清理早期写入 localStorage 的旧会话键，改用 sessionStorage（关标签页/浏览器自动销毁）
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
    const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WalletSession>;
    if (
      parsed.mode !== "live" ||
      !parsed.accessToken ||
      !parsed.walletAddress ||
      (!parsed.refreshToken && (!parsed.expiresAtMs || parsed.expiresAtMs <= Date.now()))
    ) {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
      return null;
    }
    return parsed as WalletSession;
  } catch {
    return null;
  }
}

function persistSession(sess: WalletSession | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
    if (!sess || sess.mode !== "live") {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sess));
  } catch {
    // 忽略无存储权限环境
  }
}

const EMPTY_PORTFOLIO: HlPortfolioState = {
  loading: false,
  error: null,
  walletHl: null,
  fundingHl: null,
  copyHl: null,
  updatedAtMs: 0,
};

function readInitialNetwork(): ExecutionNetwork {
  const envDefault =
    String(import.meta.env.VITE_DEFAULT_EXECUTION_NETWORK ?? "").toLowerCase() === "mainnet"
      ? "mainnet"
      : "testnet";
  if (typeof window === "undefined") {
    return envDefault;
  }
  try {
    const saved = window.localStorage.getItem(NETWORK_STORAGE_KEY);
    if (saved === "mainnet" || saved === "testnet") {
      return saved;
    }
    return envDefault;
  } catch {
    return envDefault;
  }
}

export interface TerminalWorkspaceProps {
  readonly initialTab?: TerminalTab;
  readonly initialNetwork?: ExecutionNetwork;
  readonly initialSession?: WalletSession | null;
  readonly initialFundingAccount?: FundingAccountState | null;
  readonly initialRawWhales?: readonly WhaleCandidate[];
}

function resolveBacktestTimeRange(params: BacktestStartParams): { startMs: number; endMs: number } {
  if (params.stage === "custom" && params.customStart && params.customEnd) {
    const startMs = Date.parse(`${params.customStart}T00:00:00Z`);
    const endMs = Date.parse(`${params.customEnd}T23:59:59Z`);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return { startMs, endMs };
    }
  }
  const endMs = Date.now();
  const lookbackDays =
    params.stage === "7d" ? 7 : params.stage === "1m" ? 30 : params.stage === "3m" ? 90 : 180;
  return { startMs: endMs - lookbackDays * 86_400_000, endMs };
}

function extractPromptMeta(rawJson: string | undefined): {
  promptText?: string;
  rawResponse?: string;
  modelName?: string;
  latencyMs?: number;
} {
  if (!rawJson) {
    return {};
  }
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return {
      promptText: typeof parsed.prompt_text === "string" ? parsed.prompt_text : undefined,
      rawResponse:
        typeof parsed.raw_response === "string"
          ? parsed.raw_response
          : parsed.raw_response
            ? JSON.stringify(parsed.raw_response, null, 2)
            : undefined,
      modelName: typeof parsed.model_name === "string" ? parsed.model_name : undefined,
      latencyMs:
        typeof parsed.latency_ms === "number" && Number.isFinite(parsed.latency_ms)
          ? parsed.latency_ms
          : undefined,
    };
  } catch {
    return {};
  }
}

export function TerminalWorkspace({
  initialTab = "radar",
  initialNetwork,
  initialSession = null,
  initialFundingAccount = null,
  initialRawWhales = [],
}: TerminalWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<TerminalTab>(initialTab);
  const [backtestVisited, setBacktestVisited] = useState<boolean>(initialTab === "backtest");
  const [network, setNetwork] = useState<ExecutionNetwork>(
    () => initialNetwork ?? readInitialNetwork(),
  );
  const [gatewayOnline, setGatewayOnline] = useState(false);
  const [gatewayChecked, setGatewayChecked] = useState(false);
  const [realizedPnlLiveUsd, setRealizedPnlLiveUsd] = useState<number | null>(null);
  const [dataMode, setDataMode] = useState<DataSourceMode>("offline");
  const [systemBanner, setSystemBanner] = useState<SystemBannerState | null>(null);
  const [session, setSession] = useState<WalletSession | null>(
    () => initialSession ?? readPersistedSession(),
  );
  const [profileAccounts, setProfileAccounts] = useState<readonly FundingAccountState[]>(() =>
    initialFundingAccount ? [initialFundingAccount] : [],
  );
  const [builderFees, setBuilderFees] = useState<{
    mainnet: BuilderFeeProfile;
    testnet: BuilderFeeProfile;
  }>({
    mainnet: { enabled: false, address: "", feeTenthsBps: 0, approved: false, approvedMaxFee: 0 },
    testnet: { enabled: false, address: "", feeTenthsBps: 0, approved: false, approvedMaxFee: 0 },
  });
  const [agentMeta, setAgentMeta] = useState<{
    agentAddress?: string;
    agentValidUntilMs?: number;
    agentStatus?: string;
    agentRenewState?: string;
  }>({});
  const [portfolio, setPortfolio] = useState<HlPortfolioState>(EMPTY_PORTFOLIO);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);

  // 严格默认空数组，绝不在未明确进入演示模式前静默展示 DEMO_* 假数据
  const [rawWhales, setRawWhales] = useState<readonly WhaleCandidate[]>(initialRawWhales);
  const [radarObservedAtMs, setRadarObservedAtMs] = useState(0);
  const [radarLoading, setRadarLoading] = useState(false);
  const [radarError, setRadarError] = useState<string | null>(null);
  const [selectedAddresses, setSelectedAddresses] = useState<readonly string[]>(() =>
    filterEligibleTraders(initialRawWhales)
      .slice(0, 2)
      .map((w) => w.address),
  );

  const [activeSubscription, setActiveSubscription] = useState<ActiveCopySubscription | null>(null);
  const [copyOperations, setCopyOperations] = useState<readonly CopyOperationRecord[]>([]);
  const [macroIndices, setMacroIndices] = useState<readonly MacroIndexItem[]>([]);
  const [intelEvents, setIntelEvents] = useState<readonly IntelEventRecord[]>([]);
  const [intelLoading, setIntelLoading] = useState(false);
  const [intelError, setIntelError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<StreamConnectionState>("disconnected");
  const [notifications, setNotifications] = useState<readonly StreamNotification[]>([]);
  const [activeDecision, setActiveDecision] = useState<DecisionDetailRecord | null>(null);
  const [toastText, setToastText] = useState<string | null>(null);
  const refreshingSessionRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToastText(msg);
    globalThis.setTimeout(() => {
      setToastText((current) => (current === msg ? null : current));
    }, 3200);
  }, []);

  // 严格按当前全局网络筛选非托管账户（移除跨网兜底，防止主/测试网串网误操作）
  const { fundingAccount, primaryCopyAccount } = useMemo(() => {
    const matched = profileAccounts.filter((acc) => {
      const accNet = protoEnumToNetwork(acc.executionNetwork);
      return accNet === network;
    });
    const fundingBase = matched.find((acc) => acc.role === "funding") ?? null;
    const funding: FundingAccountState | null = fundingBase
      ? { ...fundingBase, ...agentMeta }
      : null;
    const copy = matched.find((acc) => acc.role === "primary_copy") ?? null;
    return { fundingAccount: funding, primaryCopyAccount: copy };
  }, [profileAccounts, network, agentMeta]);

  const realizedPnlUsd = useMemo(() => {
    if (session?.mode === "live" && realizedPnlLiveUsd !== null) {
      return realizedPnlLiveUsd;
    }
    return copyOperations.reduce(
      (acc, op) => acc + (Number.isFinite(op.realizedPnlUsd) ? op.realizedPnlUsd : 0),
      0,
    );
  }, [session?.mode, realizedPnlLiveUsd, copyOperations]);

  const handleNetworkChange = useCallback(
    (next: ExecutionNetwork) => {
      if (next === network) return;
      setNetwork(next);
      // 切网立即清空旧网余额/授权/订阅/订单/已实现盈亏，杜绝 1.35s 残留旧网数据撕裂。
      setAgentMeta({});
      setActiveSubscription(null);
      setCopyOperations([]);
      setRealizedPnlLiveUsd(null);
      setPortfolio({
        walletHl: null,
        fundingHl: null,
        copyHl: null,
        loading: session?.mode === "live",
        error: null,
        updatedAtMs: 0,
      });
      try {
        window.localStorage.setItem(NETWORK_STORAGE_KEY, next);
      } catch {
        // 忽略无存储权限环境
      }
      showToast(
        `下单执行网已切换至 HL ${next.toUpperCase()}（行情、锦鲤信号与历史回测统一来自 MAINNET）`,
      );
    },
    [network, session?.mode, showToast],
  );

  // 切换主导航 Tab 时自动回到页面顶部，避免长列表滚动位置导致新页面标题被遮挡。
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "auto" });
    if (activeTab === "backtest") {
      setBacktestVisited(true);
    }
  }, [activeTab]);

  const refreshPortfolio = useCallback(
    async (
      targetNetwork: ExecutionNetwork,
      walletAddr: string,
      fundingAddr?: string,
      copyAddr?: string,
    ) => {
      setPortfolio((prev) => ({ ...prev, loading: true, error: null }));
      const states = await fetchHlAccountStates(targetNetwork, [walletAddr, fundingAddr, copyAddr]);
      const walletHl = states[walletAddr.toLowerCase()] ?? null;
      const fundingHl = fundingAddr ? (states[fundingAddr.toLowerCase()] ?? null) : null;
      const copyHl = copyAddr ? (states[copyAddr.toLowerCase()] ?? null) : null;

      const errors = [walletHl?.error, fundingHl?.error, copyHl?.error].filter(Boolean) as string[];
      setPortfolio({
        loading: false,
        error: errors.length > 0 ? errors.join("；") : null,
        walletHl,
        fundingHl,
        copyHl,
        updatedAtMs: Date.now(),
      });
    },
    [],
  );

  const eligibleWhales = useMemo(() => filterEligibleTraders(rawWhales), [rawWhales]);

  const loadPublicData = useCallback(async () => {
    setRadarLoading(true);
    setIntelLoading(true);
    setRadarError(null);
    setIntelError(null);

    const healthy = await checkGatewayHealth();
    setGatewayOnline(healthy);
    setGatewayChecked(true);
    if (!healthy) {
      setDataMode((prev) => (prev === "demo" ? "demo" : "offline"));
      setRadarLoading(false);
      setIntelLoading(false);
      return;
    }

    setDataMode((prev) => (prev === "demo" ? "demo" : "live"));
    const [banner, lb, macros, evs] = await Promise.allSettled([
      fetchSystemBanner(),
      fetchPublicLeaderboard(),
      fetchMacroIndices(),
      fetchIntelEvents(),
    ]);

    if (banner.status === "fulfilled") {
      setSystemBanner(banner.value);
    }

    if (lb.status === "fulfilled") {
      setRadarObservedAtMs(lb.value.observedAtMs);
      setRawWhales((prev) =>
        session?.mode === "live" && prev.some((w) => !w.isMaskedAddress) ? prev : lb.value.entries,
      );
    } else {
      setRadarError(lb.reason instanceof Error ? lb.reason.message : "榜单请求失败");
    }

    const intelErrs: string[] = [];
    if (macros.status === "fulfilled") {
      setMacroIndices(macros.value);
    } else {
      intelErrs.push(macros.reason instanceof Error ? macros.reason.message : "宏观指数请求失败");
    }
    if (evs.status === "fulfilled") {
      setIntelEvents(evs.value);
    } else {
      intelErrs.push(evs.reason instanceof Error ? evs.reason.message : "风险事件请求失败");
    }
    if (intelErrs.length > 0) {
      setIntelError(intelErrs.join("；"));
    }

    setRadarLoading(false);
    setIntelLoading(false);
  }, [session?.mode]);

  const loadAuthenticatedData = useCallback(
    async (liveSession: WalletSession, targetNetwork: ExecutionNetwork) => {
      if (liveSession.mode !== "live") {
        return;
      }
      const execNet = networkToProtoEnum(targetNetwork);
      const [profileRes, watchedRes, subsRes, pnlRes] = await Promise.allSettled([
        fetchMyProfile(liveSession.accessToken),
        fetchWatchedTraders(liveSession.accessToken, systemBanner?.defaultSignalNetwork),
        fetchMySubscriptions(liveSession.accessToken, targetNetwork),
        fetchMyRealizedPnlUsd(liveSession.accessToken, targetNetwork),
      ]);
      const traderBySub = new Map<string, string>();
      if (subsRes.status === "fulfilled") {
        for (const s of subsRes.value) {
          if (s.subscriptionId && s.targetTraderAddress) {
            traderBySub.set(s.subscriptionId, s.targetTraderAddress);
          }
        }
      }
      const ordersRes = await fetchMyOrders(liveSession.accessToken, targetNetwork, traderBySub).then(
        (v) => ({ status: "fulfilled" as const, value: v }),
        (r: unknown) => ({ status: "rejected" as const, reason: r }),
      );
      if (pnlRes.status === "fulfilled") {
        setRealizedPnlLiveUsd(pnlRes.value);
      }

      let nextFundingAddr: string | undefined;
      let nextCopyAddr: string | undefined;

      if (profileRes.status === "fulfilled") {
        const accounts = profileRes.value.accounts;
        setProfileAccounts(accounts);
        setBuilderFees({
          mainnet: profileRes.value.mainnetBuilderFee,
          testnet: profileRes.value.testnetBuilderFee,
        });
        const netMatches = accounts.filter((acc) => {
          const accNet = protoEnumToNetwork(acc.executionNetwork);
          return accNet === null || accNet === targetNetwork;
        });
        const fAcc =
          netMatches.find((a) => a.role === "funding") ??
          accounts.find((a) => a.role === "funding");
        const cAcc = netMatches.find((a) => a.role === "primary_copy");
        nextFundingAddr = fAcc?.address || profileRes.value.fundingAddress || undefined;
        nextCopyAddr = cAcc?.address || undefined;

        if (fAcc?.provisioned && fAcc.accountId) {
          const agent = await fetchAgentHealth(
            liveSession.accessToken,
            fAcc.accountId,
            execNet,
          ).catch(() => null);
          if (agent) {
            setAgentMeta({
              agentAddress: agent.agentAddress || undefined,
              agentValidUntilMs: agent.validUntilMs || undefined,
              agentStatus: agent.status,
              agentRenewState: agent.renewState,
            });
          }
        }
      } else {
        showToast(
          `加载账户档案失败：${profileRes.reason instanceof Error ? profileRes.reason.message : "未知错误"}`,
        );
      }

      if (watchedRes.status === "fulfilled" && watchedRes.value.length > 0) {
        const nextList = watchedRes.value;
        setRawWhales(nextList);
        setRadarObservedAtMs(Date.now());
        setRadarError(null);
        // 清理登录前脱敏地址残留的“幽灵选中”，确保防混组状态与复选框严格一致。
        const validSet = new Set(nextList.map((w) => w.address.toLowerCase()));
        setSelectedAddresses((prev) => prev.filter((addr) => validSet.has(addr.toLowerCase())));
      }

      if (subsRes.status === "fulfilled") {
        const preferred =
          subsRes.value.find((s) => s.status === "active") ??
          subsRes.value.find((s) => s.status === "paused") ??
          null;
        setActiveSubscription(preferred);
      }

      if (ordersRes.status === "fulfilled") {
        setCopyOperations(ordersRes.value);
      }

      await refreshPortfolio(
        targetNetwork,
        liveSession.walletAddress,
        nextFundingAddr,
        nextCopyAddr,
      );
    },
    [refreshPortfolio, showToast, systemBanner?.defaultSignalNetwork],
  );

  // 初次加载与 30s 定期刷新公开数据（演示模式不覆盖）
  useEffect(() => {
    if (session?.mode === "demo") {
      return;
    }
    void loadPublicData();
    const timer = globalThis.setInterval(() => {
      void loadPublicData();
    }, PUBLIC_POLL_INTERVAL_MS);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [loadPublicData, session?.mode]);

  // 登录态切换网络时自动重新拉取当前网络链上余额、持仓与业务数据（含持久化会话刷新自动恢复）
  useEffect(() => {
    if (session?.mode !== "live") {
      return;
    }
    persistSession(session);
    void refreshPortfolio(
      network,
      session.walletAddress,
      fundingAccount?.address,
      primaryCopyAccount?.address,
    );
  }, [network, session, fundingAccount?.address, primaryCopyAccount?.address, refreshPortfolio]);

  // 刷新页面从 sessionStorage 恢复真实登录态后，若 accessToken 已临近或超过过期时间则先用 refreshToken 静默续期，再拉取后端数据
  const hydratedSessionKeyRef = useRef<string | null>(null);
  const sessionTokenRef = useRef<string>("");
  sessionTokenRef.current = session?.accessToken ?? "";
  useEffect(() => {
    if (session?.mode !== "live" || !gatewayOnline) {
      return;
    }
    if (
      session.refreshToken &&
      (!session.expiresAtMs || session.expiresAtMs <= Date.now() + 60_000)
    ) {
      if (refreshingSessionRef.current) {
        return;
      }
      refreshingSessionRef.current = true;
      void refreshAuthSession(session.refreshToken)
        .then((refreshed) => {
          setSession((prev) => {
            if (!prev) return null;
            const next: WalletSession = {
              ...prev,
              accessToken: refreshed.accessToken,
              expiresAtMs: refreshed.expiresAtMs,
            };
            persistSession(next);
            return next;
          });
        })
        .catch(() => {
          persistSession(null);
          hydratedSessionKeyRef.current = null;
          setActiveWalletProvider(null);
          setSession(null);
          setProfileAccounts([]);
          setAgentMeta({});
          setPortfolio(EMPTY_PORTFOLIO);
          setActiveSubscription(null);
          setCopyOperations([]);
          setNotifications([]);
          setStreamState("disconnected");
          showToast("登录会话已过期，请重新连接钱包完成 SIWE 签名");
        })
        .finally(() => {
          refreshingSessionRef.current = false;
        });
      return;
    }
    const key = `${session.walletAddress.toLowerCase()}:${network}`;
    if (hydratedSessionKeyRef.current === key) {
      return;
    }
    hydratedSessionKeyRef.current = key;
    void loadAuthenticatedData(session, network);
  }, [
    session?.walletAddress,
    session?.mode,
    session?.expiresAtMs,
    session?.refreshToken,
    gatewayOnline,
    network,
    loadAuthenticatedData,
    session,
    showToast,
  ]);

  // 注册统一 401 处理器：优先尝试 RefreshSession，失败则提示并退登清理状态
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (session?.mode !== "live" || refreshingSessionRef.current) {
        return;
      }
      refreshingSessionRef.current = true;
      void refreshAuthSession(session.refreshToken)
        .then((refreshed) => {
          setSession((prev) => {
            if (!prev) return null;
            const next: WalletSession = {
              ...prev,
              accessToken: refreshed.accessToken,
              expiresAtMs: refreshed.expiresAtMs,
            };
            persistSession(next);
            return next;
          });
        })
        .catch(() => {
          persistSession(null);
          hydratedSessionKeyRef.current = null;
          setActiveWalletProvider(null);
          setSession(null);
          setProfileAccounts([]);
          setAgentMeta({});
          setPortfolio(EMPTY_PORTFOLIO);
          setActiveSubscription(null);
          setCopyOperations([]);
          setNotifications([]);
          setStreamState("disconnected");
          showToast("登录会话已过期，请重新连接钱包完成 SIWE 签名");
        })
        .finally(() => {
          refreshingSessionRef.current = false;
        });
    });
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [session, showToast]);

  // 仅真实网关会话下签发一次性 Ticket 并连接 /ws/stream（依赖地址/模式/网络，Token 续期不断链）
  const sessionWalletAddr = session?.walletAddress ?? "";
  const sessionMode = session?.mode ?? "";
  useEffect(() => {
    if (sessionMode !== "live" || !gatewayOnline || !sessionWalletAddr) {
      return;
    }
    const topics = ["copy.fill", "order.user", "backtest.progress", "public.intel"];
    const disconnect = connectStreamSocket({
      getTicket: async () => {
        const resp = await issueStreamTicket(sessionTokenRef.current, topics);
        return resp.ticket;
      },
      topics,
      onStateChange: setStreamState,
      onEvent: (note) => {
        setNotifications((prev) => [note, ...prev].slice(0, 40));
      },
      onBusinessEvent: () => {
        if (session) {
          void loadAuthenticatedData(session, network);
        }
      },
    });
    return disconnect;
  }, [sessionWalletAddr, sessionMode, gatewayOnline, network, loadAuthenticatedData]);

  const handleToggleSelectWhale = (address: string) => {
    setSelectedAddresses((prev) => {
      if (prev.includes(address)) {
        return prev.filter((item) => item !== address);
      }
      // 源头硬护栏：锦鲤（forward）与明灯（reverse）严禁混选入同一组
      if (prev.length > 0 && prev[0]) {
        const dirOf = (a: string) => {
          const found = rawWhales.find((w) => w.address === a);
          return found?.followDirection === "reverse" ? "reverse" : "forward";
        };
        const existingDir = dirOf(prev[0]);
        if (dirOf(address) !== existingDir) {
          showToast("锦鲤与明灯不可混在同一组，请先清空当前选择后再切换");
          return prev;
        }
      }
      return [...prev, address];
    });
  };

  const handleSelectAllWhales = (addresses: readonly string[]) => {
    setSelectedAddresses((prev) => {
      const dirOf = (a: string) => {
        const found = rawWhales.find((w) => w.address === a);
        return found?.followDirection === "reverse" ? "reverse" : "forward";
      };
      const seed = prev[0] ?? addresses[0];
      if (!seed) return prev;
      const baseDir = dirOf(seed);
      const filtered = addresses.filter((a) => dirOf(a) === baseDir);
      return Array.from(new Set([...prev, ...filtered]));
    });
  };

  const handleConnectInjectedWallet = async (wallet?: DiscoveredWallet) => {
    setWalletError(null);
    const provider = wallet?.provider ?? getActiveWalletProvider();
    if (!provider) {
      setWalletError("未检测到浏览器钱包插件（如 OKX / MetaMask / Rabby），可先进入本地演示体验。");
      return;
    }
    if (!gatewayOnline) {
      setWalletError("当前未检测到后端网关，请先启动网关或进入本地演示体验。");
      return;
    }

    setWalletBusy(true);
    try {
      setActiveWalletProvider(provider);
      const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      const address = accounts[0];
      if (!address) {
        throw new Error("未获取到钱包地址");
      }

      let chainId = ARBITRUM_CHAIN_ID;
      try {
        const chainHex = (await provider.request({ method: "eth_chainId" })) as string;
        const parsed = Number.parseInt(chainHex, 16);
        if (Number.isFinite(parsed) && parsed > 0) {
          chainId = parsed;
        }
      } catch {
        chainId = ARBITRUM_CHAIN_ID;
      }

      const challenge = await issueSiweNonce(address, chainId);
      const signature = (await provider.request({
        method: "personal_sign",
        params: [challenge.message, address],
      })) as string;
      const newSession = await verifySiweSignature(challenge.message, signature, chainId);
      persistSession(newSession);
      hydratedSessionKeyRef.current = `${newSession.walletAddress.toLowerCase()}:${network}`;
      setSession(newSession);
      setDataMode("live");
      setCopyOperations([]);
      setNotifications([]);
      await loadAuthenticatedData(newSession, network);
      setWalletModalOpen(false);
      showToast(`SIWE 登录成功（仅 1 次签名），已同步 HL ${network.toUpperCase()} 真实余额与持仓`);
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : "钱包登录失败，请重试");
    } finally {
      setWalletBusy(false);
    }
  };

  const handleEnterDemoSession = () => {
    setWalletError(null);
    setDataMode("demo");
    setRawWhales(DEMO_RAW_WHALE_POOL);
    setRadarObservedAtMs(Date.now());
    setRadarError(null);
    setSelectedAddresses(
      filterEligibleTraders(DEMO_RAW_WHALE_POOL)
        .slice(0, 2)
        .map((w) => w.address),
    );
    setCopyOperations(DEMO_COPY_OPERATIONS);
    setMacroIndices(DEMO_MACRO_INDICES);
    setIntelEvents(DEMO_INTEL_EVENTS);
    setIntelError(null);
    setNotifications(DEMO_STREAM_NOTIFICATIONS);
    setSession({
      accessToken: "",
      walletAddress: "0x8a42c19d70e5b31a4c9f6e8d12b4a709c3e5f812",
      chainId: ARBITRUM_CHAIN_ID,
      expiresAtMs: Date.now() + 3_600_000,
      mode: "demo",
    });
    setProfileAccounts([
      {
        accountId: "demo-funding",
        role: "funding",
        address: "0x8a42c19d70e5b31a4c9f6e8d12b4a709c3e5f812",
        executionNetwork: networkToProtoEnum(network),
        availableUsdc: 12480.5,
        marginUsedUsdc: 0,
        provisioned: true,
      },
    ]);
    setAgentMeta({});
    setPortfolio(EMPTY_PORTFOLIO);
    setWalletModalOpen(false);
    showToast("已进入本地演示会话（模拟数据，不会产生真实下单）");
  };

  const handleAuthorizeAgent = async () => {
    if (!session || session.mode !== "live") return;
    const provider = getActiveWalletProvider();
    if (!provider) {
      setWalletError("未检测到当前连接的钱包插件，请重新连接钱包后再签署授权。");
      return;
    }
    setWalletBusy(true);
    setWalletError(null);
    try {
      const execNet = networkToProtoEnum(network);
      const ensured = await ensureTradingAccounts(session.accessToken, execNet);
      const agentAddr = ensured.fundingAccount.agentAddress;
      if (!agentAddr) {
        throw new Error("后端未返回待授权 Agent 地址");
      }
      await submitApproveAgentViaWallet({
        provider,
        accountAddress: session.walletAddress,
        network,
        agentAddress: agentAddr,
        agentName: `echelon-${network}`,
      });
      const health = await fetchAgentHealth(
        session.accessToken,
        ensured.fundingAccount.accountId,
        execNet,
      );
      setProfileAccounts((prev) => {
        const rest = prev.filter((acc) => protoEnumToNetwork(acc.executionNetwork) !== network);
        return [...rest, { ...ensured.fundingAccount, executionNetwork: execNet }];
      });
      setAgentMeta({
        agentAddress: health.agentAddress || agentAddr,
        agentValidUntilMs: health.validUntilMs || ensured.fundingAccount.agentValidUntilMs,
        agentStatus: health.status,
        agentRenewState: health.renewState,
      });
      showToast(`无提币权交易授权已在 HL ${network.toUpperCase()} 链上生效`);
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : "签署 ApproveAgent 授权失败");
    } finally {
      setWalletBusy(false);
    }
  };

  const handleAuthorizeBuilderFee = async () => {
    if (!session || session.mode !== "live") return;
    const bf = builderFees[network];
    if (!bf.enabled || !bf.address || bf.feeTenthsBps <= 0) return;
    const provider = getActiveWalletProvider();
    if (!provider) {
      setWalletError("未检测到当前连接的钱包插件，请重新连接钱包后再签署费率授权。");
      return;
    }
    const maxFeeRate = `${(bf.feeTenthsBps / 1000).toString()}%`;
    setWalletBusy(true);
    setWalletError(null);
    try {
      await submitApproveBuilderFeeViaWallet({
        provider,
        accountAddress: session.walletAddress,
        network,
        builderAddress: bf.address,
        maxFeeRate,
      });
      await loadAuthenticatedData(session, network);
      showToast(`跟单费率授权 (${maxFeeRate}) 已在 HL ${network.toUpperCase()} 链上生效`);
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : "签署 ApproveBuilderFee 授权失败");
    } finally {
      setWalletBusy(false);
    }
  };

  const handleRotateAgent = async () => {
    if (!session || session.mode !== "live" || !fundingAccount?.accountId) return;
    setWalletBusy(true);
    setWalletError(null);
    try {
      const execNet = networkToProtoEnum(network);
      await requestAgentRenewal(session.accessToken, fundingAccount.accountId, execNet);
      const health = await fetchAgentHealth(session.accessToken, fundingAccount.accountId, execNet);
      setAgentMeta({
        agentAddress: health.agentAddress || undefined,
        agentValidUntilMs: health.validUntilMs || undefined,
        agentStatus: health.status,
        agentRenewState: health.renewState,
      });
      showToast("已生成全新 180d 待签 Agent 密钥，请点击「签署 1 次 ApproveAgent 授权」激活");
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : "轮换 Agent 失败");
    } finally {
      setWalletBusy(false);
    }
  };

  const handleDirectWithdraw = async (destinationAddress: string, amountUsdc: string) => {
    if (!session || session.mode !== "live") {
      throw new Error("请先连接真实钱包后再执行自主提币");
    }
    const provider = getActiveWalletProvider();
    if (!provider) {
      throw new Error("未检测到当前连接的钱包插件，请先连接钱包");
    }
    setWalletBusy(true);
    try {
      await submitWithdrawViaWallet({
        provider,
        accountAddress: session.walletAddress,
        network,
        destinationAddress,
        amountUsdc,
      });
      showToast(
        `已直发 ${formatUsd(Number(amountUsdc))} USDC 提币请求至 Hyperliquid ${network.toUpperCase()} 官方桥`,
      );
      await refreshPortfolio(network, session.walletAddress);
    } finally {
      setWalletBusy(false);
    }
  };

  const handleLogout = async () => {
    setWalletBusy(true);
    setWalletError(null);
    try {
      if (session?.mode === "live" && gatewayOnline) {
        await logoutSession(session.accessToken).catch((err) => {
          showToast(`注销通知网关失败：${err instanceof Error ? err.message : "已清除本地会话"}`);
        });
      }
      persistSession(null);
      hydratedSessionKeyRef.current = null;
      setActiveWalletProvider(null);
      setSession(null);
      setProfileAccounts([]);
      setAgentMeta({});
      setPortfolio(EMPTY_PORTFOLIO);
      setActiveSubscription(null);
      setCopyOperations([]);
      setNotifications([]);
      setSelectedAddresses([]);
      setRawWhales([]);
      setMacroIndices([]);
      setIntelEvents([]);
      setDataMode(gatewayOnline ? "live" : "offline");
      setStreamState("disconnected");
      setWalletModalOpen(false);
      void loadPublicData();
    } finally {
      setWalletBusy(false);
    }
  };

  const handleStartSubscription = async (
    config: Omit<ActiveCopySubscription, "subscriptionId" | "status" | "createdAtMs">,
  ) => {
    if (!session) {
      setWalletModalOpen(true);
      throw new Error("请先连接钱包完成 SIWE 登录后再启动智能跟单。");
    }
    if (session.mode === "live" && !gatewayOnline) {
      throw new Error("当前后端网关未连接，无法启动实盘跟单，请稍后重试。");
    }
    let subscriptionId = createIdempotencyKey("sub-demo");
    if (session.mode === "live" && gatewayOnline) {
      const execNet = networkToProtoEnum(network);
      // 纯非托管开跟流程：若链上尚未授权无提币权 Agent，按需唤起钱包签 1 次 ApproveAgent；已授权则 0 次签名直接开跟！
      const alreadyAuthorized =
        agentMeta.agentRenewState === "authorized" ||
        (agentMeta.agentStatus === "active" && Boolean(agentMeta.agentAddress));
      if (!alreadyAuthorized) {
        const provider = getActiveWalletProvider();
        if (!provider) {
          throw new Error("请先连接钱包并签署 1 次无提币权 ApproveAgent 授权后再开启跟单。");
        }
        const ensured = await ensureTradingAccounts(session.accessToken, execNet);
        if (!ensured.fundingAccount.agentAddress) {
          throw new Error("未获取到待授权 Agent 地址，请稍后重试。");
        }
        await submitApproveAgentViaWallet({
          provider,
          accountAddress: session.walletAddress,
          network,
          agentAddress: ensured.fundingAccount.agentAddress,
          agentName: `echelon-${network}`,
        });
        const health = await fetchAgentHealth(
          session.accessToken,
          ensured.fundingAccount.accountId,
          execNet,
        ).catch(() => null);
        setAgentMeta({
          agentAddress: health?.agentAddress || ensured.fundingAccount.agentAddress,
          agentValidUntilMs: health?.validUntilMs || ensured.fundingAccount.agentValidUntilMs,
          agentStatus: health?.status || "active",
          agentRenewState: health?.renewState || "authorized",
        });
      }
      const resp = await createCopySubscription(session.accessToken, config, {
        signalNetwork: systemBanner?.defaultSignalNetwork ?? "NETWORK_MODE_MAINNET",
        executionNetwork: execNet,
      });
      subscriptionId = resp.subscriptionId;
    }
    setActiveSubscription({
      ...config,
      subscriptionId,
      status: "active",
      createdAtMs: Date.now(),
    });
    showToast(`智能跟单已在 HL ${network.toUpperCase()} 启动`);
    if (session?.mode === "live" && gatewayOnline) {
      await loadAuthenticatedData(session, network);
    }
  };

  const handlePauseSubscription = async () => {
    if (!activeSubscription) return;
    if (session?.mode === "live" && gatewayOnline) {
      await pauseCopySubscription(session.accessToken, activeSubscription.subscriptionId);
    }
    setActiveSubscription((prev) => (prev ? { ...prev, status: "paused" } : prev));
    showToast("已暂停新开仓，已有持仓平仓快轨继续运行");
  };

  const handleStopAndCloseAll = async () => {
    if (!activeSubscription) return;
    if (session?.mode === "live" && gatewayOnline) {
      await stopCopySubscription(session.accessToken, activeSubscription.subscriptionId, true);
      setActiveSubscription((prev) => (prev ? { ...prev, status: "stopped" } : prev));
      await loadAuthenticatedData(session, network);
      showToast("已触发一键停止并平仓任务，正在同步真实订单流水");
      return;
    }
    setActiveSubscription((prev) => (prev ? { ...prev, status: "stopped" } : prev));
    showToast("演示订阅已停止（模拟模式不会生成虚假平仓决策记录）");
  };

  const handleViewDecision = async (
    decision: DecisionDetailRecord | undefined,
    decisionId?: string,
  ) => {
    const resolvedId = decision?.decisionId ?? decisionId;
    if (decision && (decision.promptText || session?.mode !== "live" || !gatewayOnline)) {
      setActiveDecision(decision);
      return;
    }
    if (!resolvedId || session?.mode !== "live" || !gatewayOnline) {
      if (decision) {
        setActiveDecision(decision);
      }
      return;
    }
    setActiveDecision(
      decision
        ? { ...decision, loading: true, error: undefined }
        : {
            decisionId: resolvedId,
            signalId: "",
            coin: "--",
            side: "BUY",
            action: "follow",
            slippageBand: "normal",
            maxOpenSlippageBps: 0,
            cacheHit: false,
            latencyMs: null,
            degradedToRuleLayer: false,
            modelName: "",
            promptText: "",
            responseJson: "{}",
            decidedAtMs: 0,
            loading: true,
          },
    );
    try {
      const detail = await fetchDecisionDetail(session.accessToken, resolvedId);
      const ansMeta = extractPromptMeta(detail.answersJson);
      const attrMeta = extractPromptMeta(detail.attributionJson);
      setActiveDecision({
        decisionId: detail.summary?.decisionId ?? resolvedId,
        signalId: detail.summary?.signalId ?? decision?.signalId ?? "",
        coin: detail.summary?.coin ?? decision?.coin ?? "--",
        side: decision?.side ?? "BUY",
        action: (detail.summary?.action ?? decision?.action ?? "follow")
          .toLowerCase()
          .includes("skip")
          ? "skip"
          : "follow",
        slippageBand: detail.summary?.slippageBand
          ? protoBandToLocal(detail.summary.slippageBand)
          : (decision?.slippageBand ?? "normal"),
        maxOpenSlippageBps: Number(
          detail.summary?.maxOpenSlippageBps ?? decision?.maxOpenSlippageBps ?? 0,
        ),
        cacheHit: Boolean(detail.summary?.cacheHit ?? decision?.cacheHit),
        latencyMs:
          detail.latencyMs ??
          ansMeta.latencyMs ??
          attrMeta.latencyMs ??
          decision?.latencyMs ??
          null,
        degradedToRuleLayer: Boolean(
          detail.summary?.degradedToRuleLayer ?? decision?.degradedToRuleLayer,
        ),
        modelName:
          detail.modelName ?? ansMeta.modelName ?? attrMeta.modelName ?? decision?.modelName ?? "",
        promptText:
          detail.promptText ??
          ansMeta.promptText ??
          attrMeta.promptText ??
          decision?.promptText ??
          "",
        responseJson: ansMeta.rawResponse ?? detail.answersJson ?? decision?.responseJson ?? "{}",
        attributionJson: detail.attributionJson || undefined,
        decidedAtMs: Number(detail.summary?.decidedAtMs ?? decision?.decidedAtMs ?? 0),
      });
    } catch (err) {
      setActiveDecision((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              error: err instanceof Error ? err.message : "查询真实决策详情失败",
            }
          : null,
      );
    }
  };

  const handleStartRemoteBacktest = async (params: BacktestStartParams): Promise<string> => {
    if (session?.mode !== "live" || !gatewayOnline) {
      throw new Error("请先连接浏览器钱包完成 SIWE 登录后再启动真实回测。");
    }
    const { startMs, endMs } = resolveBacktestTimeRange(params);
    const resp = await createBacktestJob(session.accessToken, {
      ...params,
      // 用户决策 2：历史回测统一使用主网数据，同时记录执行目标网
      network: "mainnet",
      name: `组合回测-${params.traders.length}位${Object.values(params.whaleDirections ?? {}).includes("reverse") ? "明灯" : "锦鲤"}`,
      startMs,
      endMs,
    });
    return resp.jobId;
  };

  const handleListBacktestJobs = useCallback(async () => {
    if (session?.mode !== "live" || !gatewayOnline) {
      return [];
    }
    return listBacktestJobs(session.accessToken, 30);
  }, [session, gatewayOnline]);

  const handleFetchCandles = useCallback(
    async (coin: string, interval: string, startMs: number, endMs: number) => {
      return fetchMarketCandles({ coin, interval, startMs, endMs, limit: 1000 });
    },
    [],
  );

  const handlePollRemoteBacktest = async (jobId: string, initialEquityUsd: number) => {
    if (session?.mode !== "live" || !gatewayOnline) {
      throw new Error("当前非真实网关会话");
    }
    const [job, trades] = await Promise.all([
      getBacktestJob(session.accessToken, jobId),
      listBacktestOperations(session.accessToken, jobId, initialEquityUsd),
    ]);
    return { job, trades };
  };

  const handleControlRemoteBacktest = async (
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ) => {
    if (session?.mode !== "live" || !gatewayOnline) {
      return;
    }
    await controlBacktestJob(session.accessToken, jobId, action);
  };

  const handleOpenAccountStep = (step: "provision" | "deposit" | "copy") => {
    if (step === "copy") {
      setActiveTab("copy");
      window.scrollTo({ top: 0, behavior: "smooth" });
      showToast("已切换至一键智能跟单控制台");
      return;
    }
    setWalletModalOpen(true);
  };

  return (
    <div className="min-h-screen bg-[#0b0e14] text-[#e6edf3]">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        network={network}
        onNetworkChange={handleNetworkChange}
        session={session}
        fundingAccount={fundingAccount}
        walletTotalUsdc={portfolio.walletHl?.totalUsdc ?? null}
        gatewayOnline={gatewayOnline}
        streamState={streamState}
        selectedWhaleCount={selectedAddresses.length}
        hasActiveCopy={activeSubscription?.status === "active"}
        onOpenWalletModal={() => setWalletModalOpen(true)}
        onOpenAccountStep={handleOpenAccountStep}
      />

      <AccountBalanceBar
        session={session}
        network={network}
        fundingAccount={fundingAccount}
        primaryCopyAccount={primaryCopyAccount}
        portfolio={portfolio}
        realizedPnlUsd={realizedPnlUsd}
        onRefresh={() => {
          if (session?.mode === "live") {
            void refreshPortfolio(
              network,
              session.walletAddress,
              fundingAccount?.address,
              primaryCopyAccount?.address,
            );
          }
        }}
        onOpenWalletModal={() => setWalletModalOpen(true)}
      />

      <main className="mx-auto max-w-[1480px] min-w-0 px-4 py-5 sm:px-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#1f2937] bg-[#0e131b] px-3.5 py-1.5 text-[11px] text-[#8b98a8]">
          <span>
            双网分离运行口径：
            <strong className="ml-1 font-mono text-[#10b981]">
              行情 / 锦鲤信号 / 历史回测 = MAINNET
            </strong>
            <span className="mx-2 text-[#374151]">·</span>
            <strong className="font-mono text-[#f59e0b]">
              下单执行目标 = {network.toUpperCase()}
            </strong>
          </span>
          <span className="font-mono text-[10px] text-[#6b7280]">
            {network === "mainnet"
              ? "主网实盘模式 · 请确认钱包余额与交易授权后谨慎开启"
              : "历史回测 100% 基于主网数据 · 当前执行网为测试网联调模式"}
          </span>
        </div>
        {dataMode === "demo" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#38bdf8]/35 bg-[#38bdf8]/[0.08] px-3.5 py-2 text-xs text-[#38bdf8]">
            <span>
              当前为显式本地演示体验模式（模拟账户与脱敏演示数据），不会产生任何真实链上成交。
            </span>
          </div>
        ) : gatewayChecked && !gatewayOnline ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#f59e0b]/30 bg-[#f59e0b]/[0.07] px-3.5 py-2 text-xs text-[#f59e0b]">
            <span>
              当前未检测到后端网关连接，已停止展示演示假数据。请启动网关后刷新，或在钱包弹窗中显式进入「本地演示体验」。
            </span>
          </div>
        ) : null}

        <ErrorBoundary>
        {activeTab === "radar" ? (
          <RadarPanel
            rawWhales={rawWhales}
            selectedAddresses={selectedAddresses}
            dataMode={dataMode}
            observedAtMs={radarObservedAtMs}
            loading={radarLoading}
            errorMessage={radarError}
            onRefresh={() => {
              if (session?.mode === "live" && gatewayOnline) {
                void loadAuthenticatedData(session, network);
              } else {
                void loadPublicData();
              }
            }}
            onToggleSelect={handleToggleSelectWhale}
            onSelectAll={handleSelectAllWhales}
            onClearSelection={() => setSelectedAddresses([])}
            onSendToCopy={() => setActiveTab("copy")}
            onSendToBacktest={() => setActiveTab("backtest")}
          />
        ) : null}

        {activeTab === "copy" ? (
          <CopyConsolePanel
            eligibleWhales={eligibleWhales}
            selectedAddresses={selectedAddresses}
            activeSubscription={activeSubscription}
            fundingAccount={fundingAccount}
            primaryCopyAccount={primaryCopyAccount}
            portfolio={portfolio}
            network={network}
            isLiveSession={session?.mode === "live"}
            defaultExecutionNetwork={networkToProtoEnum(network)}
            operations={copyOperations}
            onStartSubscription={handleStartSubscription}
            onPauseSubscription={handlePauseSubscription}
            onStopAndCloseAll={handleStopAndCloseAll}
            onViewDecision={(dec, id) => void handleViewDecision(dec, id)}
          />
        ) : null}

        {backtestVisited || activeTab === "backtest" ? (
          <div className={activeTab === "backtest" ? "" : "hidden"}>
            <BacktestPanel
              eligibleWhales={eligibleWhales}
              selectedAddresses={selectedAddresses}
              network={network}
              isLoggedIn={session?.mode === "live"}
              onRequireLogin={() => setWalletModalOpen(true)}
              onUpdateTraders={setSelectedAddresses}
              onStartRemoteJob={handleStartRemoteBacktest}
              onPollRemoteJob={handlePollRemoteBacktest}
              onControlRemoteJob={handleControlRemoteBacktest}
              onListRemoteJobs={handleListBacktestJobs}
              onFetchCandles={handleFetchCandles}
              onViewDecision={(dec) => void handleViewDecision(dec)}
            />
          </div>
        ) : null}

        {activeTab === "intel" ? (
          <IntelStreamPanel
            macroIndices={macroIndices}
            events={intelEvents}
            streamState={streamState}
            notifications={notifications}
            loading={intelLoading}
            errorMessage={intelError}
            onRefresh={() => void loadPublicData()}
          />
        ) : null}
        </ErrorBoundary>
      </main>

      {toastText ? (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-40 rounded-md border border-[#2dd4bf]/40 bg-[#11161f] px-4 py-2.5 text-xs text-[#e6edf3] shadow-lg"
        >
          {toastText}
        </div>
      ) : null}

      <WalletModal
        open={walletModalOpen}
        network={network}
        session={session}
        fundingAccount={fundingAccount}
        primaryCopyAccount={primaryCopyAccount}
        portfolio={portfolio}
        gatewayOnline={gatewayOnline}
        busy={walletBusy}
        errorMessage={walletError}
        onClose={() => setWalletModalOpen(false)}
        onConnectInjectedWallet={handleConnectInjectedWallet}
        onEnterDemoSession={handleEnterDemoSession}
        onAuthorizeAgent={handleAuthorizeAgent}
        builderFee={builderFees[network]}
        onAuthorizeBuilderFee={handleAuthorizeBuilderFee}
        onRotateAgent={handleRotateAgent}
        onDirectWithdraw={handleDirectWithdraw}
        onLogout={handleLogout}
      />

      <DecisionDetailDrawer decision={activeDecision} onClose={() => setActiveDecision(null)} />
    </div>
  );
}

export function TerminalHome() {
  return <TerminalWorkspace />;
}

const rootRoute = createRootRoute({
  component: () => <Outlet />,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: TerminalHome,
});

const routeTree = rootRoute.addChildren([indexRoute]);
const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
