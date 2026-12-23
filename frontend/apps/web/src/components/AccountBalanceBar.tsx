import { Button } from "@echelonfi/ui";
import { AlertCircle, RefreshCw, ShieldCheck } from "lucide-react";
import { formatSignedUsd, formatUsd, shortenAddress } from "../lib/format.js";
import type {
  ExecutionNetwork,
  FundingAccountState,
  HlPortfolioState,
  WalletSession,
} from "../types/terminal.js";

export interface AccountBalanceBarProps {
  readonly session: WalletSession | null;
  readonly network: ExecutionNetwork;
  readonly fundingAccount: FundingAccountState | null;
  readonly primaryCopyAccount?: FundingAccountState | null;
  readonly portfolio: HlPortfolioState;
  readonly realizedPnlUsd: number;
  readonly onRefresh: () => void;
  readonly onOpenWalletModal: () => void;
}

export function AccountBalanceBar({
  session,
  network,
  fundingAccount,
  portfolio,
  realizedPnlUsd,
  onRefresh,
  onOpenWalletModal,
}: AccountBalanceBarProps) {
  if (!session) {
    return null;
  }

  const walletState = portfolio.walletHl;
  const walletTotal =
    walletState !== null
      ? walletState.totalUsdc
      : session.mode === "demo"
        ? (fundingAccount?.availableUsdc ?? 0)
        : 0;
  const unrealizedPnl = walletState?.unrealizedPnl ?? 0;
  const agentStatus = fundingAccount?.agentStatus ?? "";
  const agentAuthorized =
    fundingAccount?.agentRenewState === "authorized" ||
    (agentStatus === "active" && Boolean(fundingAccount?.agentAddress));
  const needDepositActivate = session.mode === "live" && !portfolio.loading && walletTotal <= 0;
  const needAgentApprove = session.mode === "live" && walletTotal > 0 && !agentAuthorized;

  return (
    <section
      aria-label="全站账户资金与收益概览"
      className="border-b border-[#1f2937] bg-[#0d121a]"
      data-testid="account-balance-bar"
    >
      <div className="mx-auto flex max-w-[1480px] flex-wrap items-center justify-between gap-3 px-4 py-2 sm:px-6">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
          <div className="flex flex-col">
            <span className="text-[10px] text-[#8b98a8]">
              我的主钱包 USDC ({shortenAddress(session.walletAddress)})
            </span>
            <span className="font-mono text-sm font-semibold tabular-nums text-[#10b981]">
              {formatUsd(walletTotal)} <span className="text-[10px] text-[#8b98a8]">USDC</span>
            </span>
            <span className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
              {session.mode === "demo"
                ? `本地演示模拟余额 · HL ${network.toUpperCase()}`
                : `现货 ${formatUsd(walletState?.spotUsdc ?? 0)} · 永续 ${formatUsd(walletState?.perpAccountValue ?? 0)} · HL ${network.toUpperCase()}`}
            </span>
          </div>

          <span className="hidden h-7 w-px bg-[#1f2937] sm:inline-block" aria-hidden="true" />

          <div className="flex flex-col">
            <span className="text-[10px] text-[#8b98a8]">实时未实现盈亏</span>
            <span
              className={[
                "font-mono text-sm font-semibold tabular-nums",
                unrealizedPnl > 0
                  ? "text-[#10b981]"
                  : unrealizedPnl < 0
                    ? "text-[#f43f5e]"
                    : "text-[#e6edf3]",
              ].join(" ")}
            >
              {formatSignedUsd(unrealizedPnl)}
            </span>
            <span className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
              累计已实现 {formatSignedUsd(realizedPnlUsd)}
            </span>
          </div>

          <span className="hidden h-7 w-px bg-[#1f2937] sm:inline-block" aria-hidden="true" />

          <div className="flex flex-col">
            <span className="text-[10px] text-[#8b98a8]">无提币权交易授权</span>
            <span
              className={[
                "inline-flex items-center gap-1 font-mono text-xs font-semibold",
                agentAuthorized ? "text-[#10b981]" : "text-[#f59e0b]",
              ].join(" ")}
              data-testid="balance-bar-agent-status"
            >
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              {agentAuthorized ? "已授权 (180天)" : "待授权"}
            </span>
            <span className="font-mono text-[10px] text-[#8b98a8]">
              资金全程留在您的钱包 · 零托管
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {portfolio.error ? (
            <span
              className="inline-flex items-center gap-1 rounded border border-[#f59e0b]/40 bg-[#f59e0b]/10 px-2 py-1 text-[11px] text-[#f59e0b]"
              title={portfolio.error}
            >
              <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
              链上余额查询异常
            </span>
          ) : null}

          {needDepositActivate ? (
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-[11px] border-[#f59e0b]/40 text-[#f59e0b]"
              onClick={onOpenWalletModal}
            >
              HL 余额为 0 · 查看激活指引
            </Button>
          ) : needAgentApprove ? (
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-[11px] border-[#2dd4bf]/40 text-[#2dd4bf]"
              onClick={onOpenWalletModal}
            >
              签一次交易授权开启跟单
            </Button>
          ) : null}

          <Button
            variant="secondary"
            className="px-2.5 py-1 text-[11px]"
            disabled={portfolio.loading}
            onClick={onRefresh}
          >
            <RefreshCw
              className={`h-3 w-3 ${portfolio.loading ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            刷新
          </Button>
        </div>
      </div>
    </section>
  );
}
