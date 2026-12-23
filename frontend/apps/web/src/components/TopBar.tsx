import { Button, StatusBadge } from "@echelonfi/ui";
import {
  Activity,
  ArrowRight,
  BarChart3,
  CheckCircle2,
  Newspaper,
  Radar,
  ShieldCheck,
  Wallet,
  Zap,
} from "lucide-react";
import { formatUsd, shortenAddress } from "../lib/format.js";
import type {
  ExecutionNetwork,
  FundingAccountState,
  StreamConnectionState,
  TerminalTab,
  WalletSession,
} from "../types/terminal.js";

export interface TopBarProps {
  readonly activeTab: TerminalTab;
  readonly onTabChange: (tab: TerminalTab) => void;
  readonly network: ExecutionNetwork;
  readonly onNetworkChange: (network: ExecutionNetwork) => void;
  readonly session: WalletSession | null;
  readonly fundingAccount: FundingAccountState | null;
  readonly walletTotalUsdc?: number | null;
  readonly gatewayOnline: boolean;
  readonly streamState: StreamConnectionState;
  readonly selectedWhaleCount: number;
  readonly hasActiveCopy: boolean;
  readonly onOpenWalletModal: () => void;
  readonly onOpenAccountStep: (step: "provision" | "deposit" | "copy") => void;
}

const NAV_ITEMS: readonly { id: TerminalTab; label: string; icon: typeof Radar }[] = [
  { id: "radar", label: "锦鲤池雷达", icon: Radar },
  { id: "copy", label: "一键智能跟单", icon: Zap },
  { id: "backtest", label: "组合历史回测", icon: BarChart3 },
  { id: "intel", label: "市场情报与实时流", icon: Newspaper },
];

export function TopBar({
  activeTab,
  onTabChange,
  network,
  onNetworkChange,
  session,
  fundingAccount,
  walletTotalUsdc = null,
  gatewayOnline,
  streamState,
  selectedWhaleCount,
  hasActiveCopy,
  onOpenWalletModal,
  onOpenAccountStep,
}: TopBarProps) {
  const stepOneDone = session?.mode === "live";
  const stepTwoDone = Boolean(
    session &&
      (fundingAccount?.agentRenewState === "authorized" ||
        (fundingAccount?.agentStatus === "active" && fundingAccount?.agentAddress)),
  );
  const stepThreeDone = hasActiveCopy;

  const displayedUsdc =
    walletTotalUsdc !== null && Number.isFinite(walletTotalUsdc)
      ? walletTotalUsdc
      : (fundingAccount?.availableUsdc ?? 0);

  const streamTone =
    streamState === "connected"
      ? "online"
      : streamState === "degraded"
        ? "degraded"
        : streamState === "connecting"
          ? "pending"
          : gatewayOnline
            ? "online"
            : "offline";

  const streamLabel =
    streamState === "connected"
      ? "实时流已连接"
      : streamState === "degraded"
        ? "实时流降级"
        : streamState === "connecting"
          ? "实时流握手中"
          : gatewayOnline
            ? "网关在线 · WS 待登录"
            : "网关离线";

  return (
    <header className="sticky top-0 z-30 border-b border-[#1f2937] bg-[#0b0e14]/95 backdrop-blur">
      <div className="mx-auto flex max-w-[1480px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => onTabChange("radar")}
            className="flex items-center gap-2.5 text-left cursor-pointer"
          >
            <span className="flex h-7 w-7 items-center justify-center rounded border border-[#2dd4bf]/40 bg-[#2dd4bf]/10 text-[#2dd4bf]">
              <Activity className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="leading-tight">
              <div className="font-mono text-sm font-semibold tracking-wide text-[#e6edf3]">
                EchelonFi
              </div>
              <div className="text-[11px] text-[#8b98a8]">量化跟单终端</div>
            </div>
          </button>

          <nav className="flex items-center gap-1 rounded-md border border-[#1f2937] bg-[#11161f] p-0.5">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onTabChange(id)}
                  className={[
                    "inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap",
                    active
                      ? "bg-[#1c2635] text-[#2dd4bf] border border-[#2dd4bf]/30"
                      : "text-[#8b98a8] hover:text-[#e6edf3] border border-transparent",
                  ].join(" ")}
                >
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{label}</span>
                  {id === "radar" && selectedWhaleCount > 0 ? (
                    <span className="rounded bg-[#2dd4bf]/15 px-1.5 font-mono text-[10px] tabular-nums text-[#2dd4bf]">
                      {selectedWhaleCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* 全局网络切换器（复刻 0.0.1 TopNav） */}
          <fieldset
            className="inline-flex items-center rounded-md border border-[#1f2937] bg-[#11161f] p-0.5 text-[11px]"
            aria-label="网络环境切换"
            data-testid="network-switcher"
          >
            <button
              type="button"
              onClick={() => onNetworkChange("testnet")}
              className={[
                "rounded px-2 py-1 font-mono transition-colors cursor-pointer",
                network === "testnet"
                  ? "bg-[#f59e0b]/20 text-[#f59e0b] font-semibold"
                  : "text-[#8b98a8] hover:text-[#e6edf3]",
              ].join(" ")}
              aria-pressed={network === "testnet"}
            >
              Testnet
            </button>
            <button
              type="button"
              onClick={() => onNetworkChange("mainnet")}
              className={[
                "rounded px-2 py-1 font-mono transition-colors cursor-pointer",
                network === "mainnet"
                  ? "bg-[#10b981]/20 text-[#10b981] font-semibold"
                  : "text-[#8b98a8] hover:text-[#e6edf3]",
              ].join(" ")}
              aria-pressed={network === "mainnet"}
            >
              Mainnet
            </button>
          </fieldset>

          <StatusBadge
            tone={network === "mainnet" ? "online" : "degraded"}
            label={network === "mainnet" ? "MAINNET" : "TESTNET"}
          />

          <StatusBadge tone={streamTone} label={streamLabel} />

          {session ? (
            <button
              type="button"
              onClick={onOpenWalletModal}
              className="inline-flex items-center gap-3 rounded-md border border-[#1f2937] bg-[#11161f] px-3 py-1.5 text-xs transition-colors hover:border-[#2f3d52] cursor-pointer"
              data-testid="topbar-wallet-summary"
            >
              <span className="flex items-center gap-1.5 font-mono text-[#e6edf3]">
                <Wallet className="h-3.5 w-3.5 text-[#2dd4bf]" aria-hidden="true" />
                <span data-testid="topbar-wallet-address">
                  {shortenAddress(session.walletAddress)}
                </span>
              </span>
              <span className="h-3.5 w-px bg-[#1f2937]" aria-hidden="true" />
              <span className="flex items-center gap-1 font-mono tabular-nums">
                <span className="text-[#8b98a8]">{`我的钱包 USDC (${network.toUpperCase()})`}</span>
                <span className="font-semibold text-[#10b981]" data-testid="topbar-usdc-balance">
                  {formatUsd(displayedUsdc)}
                </span>
              </span>
            </button>
          ) : (
            <Button
              variant="primary"
              onClick={onOpenWalletModal}
              className="text-xs px-3 py-1.5"
              data-testid="topbar-connect-wallet"
            >
              <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
              连接钱包
            </Button>
          )}
        </div>
      </div>

      {/* 极简三步引导条 */}
      <div className="border-t border-[#1f2937]/80 bg-[#0e131b]">
        <div className="mx-auto flex max-w-[1480px] flex-wrap items-center justify-between gap-2 px-4 py-1.5 text-xs sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            <StepChip
              number="1"
              label="登录(SIWE)"
              done={stepOneDone}
              onClick={() => onOpenAccountStep("provision")}
            />
            <ArrowRight className="h-3 w-3 text-[#4b5563]" aria-hidden="true" />
            <StepChip
              number="2"
              label="授权交易(无提币权)"
              done={stepTwoDone}
              onClick={() => onOpenAccountStep("deposit")}
            />
            <ArrowRight className="h-3 w-3 text-[#4b5563]" aria-hidden="true" />
            <StepChip
              number="3"
              label="一键跟单"
              done={stepThreeDone}
              onClick={() => onOpenAccountStep("copy")}
            />
          </div>

          <div className="flex items-center gap-1.5 text-[11px] text-[#8b98a8]">
            <ShieldCheck className="h-3.5 w-3.5 text-[#2dd4bf]" aria-hidden="true" />
            <span>纯非托管架构 · 资金全程留在您的钱包 · 零私钥保存</span>
          </div>
        </div>
      </div>
    </header>
  );
}

interface StepChipProps {
  readonly number: string;
  readonly label: string;
  readonly done: boolean;
  readonly onClick: () => void;
}

function StepChip({ number, label, done, onClick }: StepChipProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        "inline-flex items-center gap-1.5 rounded border px-2 py-0.5 transition-colors cursor-pointer",
        done
          ? "border-[#10b981]/35 bg-[#10b981]/10 text-[#10b981]"
          : "border-[#1f2937] bg-[#11161f] text-[#e6edf3] hover:border-[#2dd4bf]/40",
      ].join(" ")}
    >
      {done ? (
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
      ) : (
        <span className="font-mono text-[10px] tabular-nums text-[#2dd4bf]">{number}.</span>
      )}
      <span>{done ? `${label}（已完成）` : label}</span>
    </button>
  );
}
