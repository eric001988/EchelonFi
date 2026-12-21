import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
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
  fetchIntelEvents,
  fetchMacroIndices,
  fetchMyProfile,
  fetchPublicLeaderboard,
  issueSiweNonce,
  issueStreamTicket,
  logoutSession,
  stopCopySubscription,
  verifySiweSignature,
} from "./lib/api.js";
import { createIdempotencyKey, filterEligibleTraders } from "./lib/format.js";
import {
  DEMO_COPY_OPERATIONS,
  DEMO_INTEL_EVENTS,
  DEMO_MACRO_INDICES,
  DEMO_RAW_WHALE_POOL,
  DEMO_STREAM_NOTIFICATIONS,
} from "./lib/mockData.js";
import { connectStreamSocket } from "./lib/ws.js";
import type {
  ActiveCopySubscription,
  BacktestStagePreset,
  CopyOperationRecord,
  DecisionDetailRecord,
  FundingAccountState,
  IntelEventRecord,
  MacroIndexItem,
  StreamConnectionState,
  StreamNotification,
  TerminalTab,
  WalletSession,
  WhaleCandidate,
} from "./types/terminal.js";

const queryClient = new QueryClient();
const MAX_WHALE_SELECTION = 8;

export interface TerminalWorkspaceProps {
  readonly initialTab?: TerminalTab;
  readonly initialSession?: WalletSession | null;
  readonly initialFundingAccount?: FundingAccountState | null;
  readonly initialRawWhales?: readonly WhaleCandidate[];
}

export function TerminalWorkspace({
  initialTab = "radar",
  initialSession = null,
  initialFundingAccount = null,
  initialRawWhales = DEMO_RAW_WHALE_POOL,
}: TerminalWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<TerminalTab>(initialTab);
  const [gatewayOnline, setGatewayOnline] = useState(false);
  const [session, setSession] = useState<WalletSession | null>(initialSession);
  const [fundingAccount, setFundingAccount] = useState<FundingAccountState | null>(
    initialFundingAccount,
  );
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);

  const [rawWhales, setRawWhales] = useState<readonly WhaleCandidate[]>(initialRawWhales);
  const [selectedAddresses, setSelectedAddresses] = useState<readonly string[]>(() =>
    filterEligibleTraders(initialRawWhales)
      .slice(0, 2)
      .map((w) => w.address),
  );

  const [activeSubscription, setActiveSubscription] = useState<ActiveCopySubscription | null>(null);
  const [copyOperations, setCopyOperations] =
    useState<readonly CopyOperationRecord[]>(DEMO_COPY_OPERATIONS);
  const [macroIndices, setMacroIndices] = useState<readonly MacroIndexItem[]>(DEMO_MACRO_INDICES);
  const [intelEvents, setIntelEvents] = useState<readonly IntelEventRecord[]>(DEMO_INTEL_EVENTS);
  const [streamState, setStreamState] = useState<StreamConnectionState>("disconnected");
  const [notifications, setNotifications] =
    useState<readonly StreamNotification[]>(DEMO_STREAM_NOTIFICATIONS);
  const [activeDecision, setActiveDecision] = useState<DecisionDetailRecord | null>(null);
  const [toastText, setToastText] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastText(msg);
    globalThis.setTimeout(() => {
      setToastText((current) => (current === msg ? null : current));
    }, 3200);
  }, []);

  const eligibleWhales = useMemo(() => filterEligibleTraders(rawWhales), [rawWhales]);

  // 探测网关健康并加载公开数据（离线时自动使用脱敏演示数据并显著标识）
  useEffect(() => {
    let active = true;
    const bootstrap = async () => {
      const healthy = await checkGatewayHealth();
      if (!active) return;
      setGatewayOnline(healthy);
      if (!healthy) {
        return;
      }
      const [lb, macros, evs] = await Promise.allSettled([
        fetchPublicLeaderboard(),
        fetchMacroIndices(),
        fetchIntelEvents(),
      ]);
      if (!active) return;
      if (lb.status === "fulfilled" && lb.value.length > 0) {
        setRawWhales(lb.value);
      }
      if (macros.status === "fulfilled" && macros.value.length > 0) {
        setMacroIndices(macros.value);
      }
      if (evs.status === "fulfilled" && evs.value.length > 0) {
        setIntelEvents(evs.value);
      }
    };
    void bootstrap();
    return () => {
      active = false;
    };
  }, []);

  // 仅真实网关会话下签发一次性 Ticket 并通过 AuthFrame 连接 /ws/stream
  useEffect(() => {
    if (session?.mode !== "live" || !gatewayOnline) {
      return;
    }
    let disconnect: (() => void) | undefined;
    let cancelled = false;

    const connect = async () => {
      try {
        const ticketResp = await issueStreamTicket(session.accessToken, [
          "copy.fill",
          "decision.eval",
          "account.events",
        ]);
        if (cancelled) return;
        disconnect = connectStreamSocket({
          ticket: ticketResp.ticket,
          topics: ticketResp.acceptedTopics,
          onStateChange: setStreamState,
          onEvent: (note) => {
            setNotifications((prev) => [note, ...prev].slice(0, 40));
          },
        });
      } catch {
        if (!cancelled) {
          setStreamState("degraded");
        }
      }
    };

    void connect();
    return () => {
      cancelled = true;
      disconnect?.();
    };
  }, [session, gatewayOnline]);

  const handleToggleSelectWhale = (address: string) => {
    setSelectedAddresses((prev) => {
      if (prev.includes(address)) {
        return prev.filter((item) => item !== address);
      }
      if (prev.length >= MAX_WHALE_SELECTION) {
        return prev;
      }
      return [...prev, address];
    });
  };

  const handleConnectInjectedWallet = async () => {
    setWalletError(null);
    const provider = window.ethereum;
    if (!provider) {
      setWalletError("未检测到浏览器钱包插件（如 MetaMask），可先进入本地演示体验。");
      return;
    }
    if (!gatewayOnline) {
      setWalletError("当前未检测到后端网关，请先启动网关或进入本地演示体验。");
      return;
    }

    setWalletBusy(true);
    try {
      const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      const address = accounts[0];
      if (!address) {
        throw new Error("未获取到钱包地址");
      }
      const challenge = await issueSiweNonce(address);
      const signature = (await provider.request({
        method: "personal_sign",
        params: [challenge.message, address],
      })) as string;
      const newSession = await verifySiweSignature(challenge.message, signature);
      setSession(newSession);

      const profile = await fetchMyProfile(newSession.accessToken).catch(() => null);
      if (profile) {
        setFundingAccount(profile.fundingAccount);
      }
      setWalletModalOpen(false);
      showToast("SIWE 登录成功，正在后台同步资金账户状态");
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : "钱包登录失败，请重试");
    } finally {
      setWalletBusy(false);
    }
  };

  const handleEnterDemoSession = () => {
    setWalletError(null);
    setSession({
      accessToken: "",
      walletAddress: "0x8a42c19d70e5b31a4c9f6e8d12b4a709c3e5f812",
      expiresAtMs: Date.now() + 3_600_000,
      mode: "demo",
    });
    setFundingAccount({
      accountId: "demo-funding",
      role: "funding",
      address: "0x8a42c19d70e5b31a4c9f6e8d12b4a709c3e5f812",
      availableUsdc: 12480.5,
      marginUsedUsdc: 0,
      provisioned: true,
    });
    setWalletModalOpen(false);
    showToast("已进入本地演示会话（模拟账户数据，不会产生真实下单）");
  };

  const handleProvisionAccount = async () => {
    if (!session) return;
    setWalletBusy(true);
    setWalletError(null);
    try {
      if (session.mode === "live" && gatewayOnline) {
        const account = await ensureTradingAccounts(session.accessToken);
        setFundingAccount(account);
      } else {
        setFundingAccount((prev) => ({
          accountId: prev?.accountId ?? "demo-funding",
          role: "funding",
          address: prev?.address ?? session.walletAddress,
          availableUsdc: prev?.availableUsdc ?? 0,
          marginUsedUsdc: prev?.marginUsedUsdc ?? 0,
          provisioned: true,
        }));
      }
      showToast("托管子账户与授权已静默就绪");
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : "开通账户失败");
    } finally {
      setWalletBusy(false);
    }
  };

  const handleSimulateDeposit = (amountUsd: number) => {
    setFundingAccount((prev) => ({
      accountId: prev?.accountId ?? "demo-funding",
      role: "funding",
      address: prev?.address ?? session?.walletAddress ?? "",
      availableUsdc: (prev?.availableUsdc ?? 0) + amountUsd,
      marginUsedUsdc: prev?.marginUsedUsdc ?? 0,
      provisioned: true,
    }));
    showToast(`演示资金已增加 $${amountUsd.toFixed(2)} USDC`);
  };

  const handleLogout = async () => {
    setWalletBusy(true);
    try {
      if (session?.mode === "live" && gatewayOnline) {
        await logoutSession(session.accessToken).catch(() => undefined);
      }
      setSession(null);
      setFundingAccount(null);
      setActiveSubscription(null);
      setStreamState("disconnected");
      setWalletModalOpen(false);
    } finally {
      setWalletBusy(false);
    }
  };

  const handleStartSubscription = async (
    config: Omit<ActiveCopySubscription, "subscriptionId" | "status" | "createdAtMs">,
  ) => {
    let subscriptionId = createIdempotencyKey("sub-demo");
    if (session?.mode === "live" && gatewayOnline) {
      const resp = await createCopySubscription(session.accessToken, config);
      subscriptionId = resp.subscriptionId;
    }
    setActiveSubscription({
      ...config,
      subscriptionId,
      status: "active",
      createdAtMs: Date.now(),
    });
    showToast("智能跟单已启动，后台正在静默管理子账户划转与风控");
  };

  const handlePauseSubscription = () => {
    setActiveSubscription((prev) => (prev ? { ...prev, status: "paused" } : prev));
    showToast("已暂停新开仓，已有持仓平仓快轨继续运行");
  };

  const handleStopAndCloseAll = async () => {
    if (!activeSubscription) return;
    if (session?.mode === "live" && gatewayOnline) {
      await stopCopySubscription(session.accessToken, activeSubscription.subscriptionId, true);
    }
    setActiveSubscription((prev) => (prev ? { ...prev, status: "stopped" } : prev));
    setCopyOperations((prev) => {
      const fallbackDecision = prev[0]?.decision ?? DEMO_COPY_OPERATIONS[0]?.decision;
      if (!fallbackDecision) {
        return prev;
      }
      return [
        {
          id: `op-stop-${Date.now()}`,
          subscriptionId: activeSubscription.subscriptionId,
          traderAddress: activeSubscription.targetTraderAddress,
          coin: "ALL",
          side: "SELL",
          leg: "CLOSE",
          price: 0,
          size: 0,
          notionalUsd: 0,
          realizedPnlUsd: 0,
          slippageBps: 0,
          status: "filled",
          executedAtMs: Date.now(),
          decision: fallbackDecision,
        },
        ...prev,
      ];
    });
    showToast("已触发一键停止并平仓任务");
  };

  const handleStartRemoteBacktest = async (params: {
    traders: readonly string[];
    stage: BacktestStagePreset;
    initialEquityUsd: number;
    decisionEnabled: boolean;
  }): Promise<string | null> => {
    if (session?.mode !== "live" || !gatewayOnline) {
      return null;
    }
    const endMs = Date.now();
    const lookbackDays =
      params.stage === "7d" ? 7 : params.stage === "1m" ? 30 : params.stage === "3m" ? 90 : 180;
    const startMs = endMs - lookbackDays * 86_400_000;
    try {
      const resp = await createBacktestJob(session.accessToken, {
        name: `组合回测-${params.traders.length}位锦鲤`,
        traders: params.traders,
        startMs,
        endMs,
        initialEquityUsd: params.initialEquityUsd,
        decisionEnabled: params.decisionEnabled,
      });
      return resp.jobId;
    } catch {
      return null;
    }
  };

  const handleControlRemoteBacktest = async (
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ) => {
    if (session?.mode !== "live" || !gatewayOnline) {
      return;
    }
    await controlBacktestJob(session.accessToken, jobId, action).catch(() => undefined);
  };

  const handleOpenAccountStep = (step: "provision" | "deposit" | "copy") => {
    if (step === "copy") {
      setActiveTab("copy");
      return;
    }
    setWalletModalOpen(true);
  };

  return (
    <div className="min-h-screen bg-[#0b0e14] text-[#e6edf3]">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        session={session}
        fundingAccount={fundingAccount}
        gatewayOnline={gatewayOnline}
        streamState={streamState}
        selectedWhaleCount={selectedAddresses.length}
        hasActiveCopy={activeSubscription?.status === "active"}
        onOpenWalletModal={() => setWalletModalOpen(true)}
        onOpenAccountStep={handleOpenAccountStep}
      />

      <main className="mx-auto max-w-[1480px] px-4 py-5 sm:px-6 space-y-4">
        {!gatewayOnline ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#f59e0b]/30 bg-[#f59e0b]/[0.07] px-3.5 py-2 text-xs text-[#f59e0b]">
            <span>
              当前未检测到本地网关（127.0.0.1:4200），已切换至脱敏演示数据模式，所有跟单与回测操作不会产生真实链上成交。
            </span>
          </div>
        ) : null}

        {activeTab === "radar" ? (
          <RadarPanel
            rawWhales={rawWhales}
            selectedAddresses={selectedAddresses}
            maxSelection={MAX_WHALE_SELECTION}
            onToggleSelect={handleToggleSelectWhale}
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
            operations={copyOperations}
            onStartSubscription={handleStartSubscription}
            onPauseSubscription={handlePauseSubscription}
            onStopAndCloseAll={handleStopAndCloseAll}
            onViewDecision={setActiveDecision}
          />
        ) : null}

        {activeTab === "backtest" ? (
          <BacktestPanel
            eligibleWhales={eligibleWhales}
            selectedAddresses={selectedAddresses}
            maxTraders={MAX_WHALE_SELECTION}
            onUpdateTraders={setSelectedAddresses}
            onStartRemoteJob={handleStartRemoteBacktest}
            onControlRemoteJob={handleControlRemoteBacktest}
            onViewDecision={setActiveDecision}
          />
        ) : null}

        {activeTab === "intel" ? (
          <IntelStreamPanel
            macroIndices={macroIndices}
            events={intelEvents}
            streamState={streamState}
            notifications={notifications}
          />
        ) : null}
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
        session={session}
        fundingAccount={fundingAccount}
        gatewayOnline={gatewayOnline}
        busy={walletBusy}
        errorMessage={walletError}
        onClose={() => setWalletModalOpen(false)}
        onConnectInjectedWallet={handleConnectInjectedWallet}
        onEnterDemoSession={handleEnterDemoSession}
        onProvisionAccount={handleProvisionAccount}
        onSimulateDeposit={handleSimulateDeposit}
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
