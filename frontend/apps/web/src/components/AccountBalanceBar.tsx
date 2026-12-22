import { Button } from "@echelonfi/ui";
import { AlertCircle, RefreshCw } from "lucide-react";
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
  readonly primaryCopyAccount: FundingAccountState | null;
  readonly portfolio: HlPortfolioState;
  readonly realizedPnlUsd: number;
  readonly onRefresh: () => void;
  readonly onOpenWalletModal: () => void;
}

export function AccountBalanceBar({
  session,
  network,
  fundingAccount,
  primaryCopyAccount,
  portfolio,
  realizedPnlUsd,
  onRefresh,
  onOpenWalletModal,
}: AccountBalanceBarProps) {
  if (!session) {
    return null;
  }

  const walletTotal = portfolio.walletHl?.totalUsdc ?? 0;
  const fundingTotal =
    portfolio.fundingHl !== null
      ? portfolio.fundingHl.totalUsdc
      : (fundingAccount?.availableUsdc ?? 0);
  const copyTotal =
    portfolio.copyHl !== null
      ? portfolio.copyHl.totalUsdc
      : (primaryCopyAccount?.availableUsdc ?? 0) + (primaryCopyAccount?.marginUsedUsdc ?? 0);
  const unrealizedPnl =
    (portfolio.walletHl?.unrealizedPnl ?? 0) +
    (portfolio.fundingHl?.unrealizedPnl ?? 0) +
    (portfolio.copyHl?.unrealizedPnl ?? 0);

  const needFundingHint =
    session.mode === "live" &&
    walletTotal > 0 &&
    (!fundingAccount?.provisioned || (fundingTotal === 0 && copyTotal === 0));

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
              主钱包 ({shortenAddress(session.walletAddress)})
            </span>
            <span className="font-mono text-sm font-semibold tabular-nums text-[#e6edf3]">
              {formatUsd(walletTotal)} <span className="text-[10px] text-[#8b98a8]">USDC</span>
            </span>
            <span className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
              现货 {formatUsd(portfolio.walletHl?.spotUsdc ?? 0)} · 永续{" "}
              {formatUsd(portfolio.walletHl?.perpAccountValue ?? 0)}
            </span>
          </div>

          <span className="hidden h-7 w-px bg-[#1f2937] sm:inline-block" aria-hidden="true" />

          <div className="flex flex-col">
            <span className="text-[10px] text-[#8b98a8]">
              平台资金账户 (
              {fundingAccount?.address ? shortenAddress(fundingAccount.address) : "未开通"})
            </span>
            <span className="font-mono text-sm font-semibold tabular-nums text-[#10b981]">
              {formatUsd(fundingTotal)} <span className="text-[10px] text-[#8b98a8]">USDC</span>
            </span>
            <span className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
              现货 {formatUsd(portfolio.fundingHl?.spotUsdc ?? 0)} · 永续{" "}
              {formatUsd(portfolio.fundingHl?.perpAccountValue ?? 0)}
            </span>
          </div>

          <span className="hidden h-7 w-px bg-[#1f2937] sm:inline-block" aria-hidden="true" />

          <div className="flex flex-col">
            <span className="text-[10px] text-[#8b98a8]">
              跟单账户总权益 (
              {primaryCopyAccount?.address
                ? shortenAddress(primaryCopyAccount.address)
                : "按需开通"}
              )
            </span>
            <span className="font-mono text-sm font-semibold tabular-nums text-[#e6edf3]">
              {formatUsd(copyTotal)} <span className="text-[10px] text-[#8b98a8]">USDC</span>
            </span>
            <span className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
              HL {network.toUpperCase()}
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
              已实现 {formatSignedUsd(realizedPnlUsd)}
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
              链上余额查询部分失败
            </span>
          ) : null}

          {needFundingHint ? (
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-[11px] border-[#f59e0b]/40 text-[#f59e0b]"
              onClick={onOpenWalletModal}
            >
              {fundingAccount?.provisioned ? "资金账户余额为 0 · 去充值" : "去开通资金账户"}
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
            {portfolio.loading ? "刷新中..." : "刷新资金"}
          </Button>
        </div>
      </div>
    </section>
  );
}
