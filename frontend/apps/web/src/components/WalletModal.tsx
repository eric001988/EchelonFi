import { Button } from "@echelonfi/ui";
import { CheckCircle2, LogOut, ShieldCheck, Sparkles, Wallet, X } from "lucide-react";
import { useState } from "react";
import { formatUsd, shortenAddress } from "../lib/format.js";
import type {
  ExecutionNetwork,
  FundingAccountState,
  HlPortfolioState,
  WalletSession,
} from "../types/terminal.js";

export interface WalletModalProps {
  readonly open: boolean;
  readonly network?: ExecutionNetwork;
  readonly session: WalletSession | null;
  readonly fundingAccount: FundingAccountState | null;
  readonly primaryCopyAccount?: FundingAccountState | null;
  readonly portfolio?: HlPortfolioState | null;
  readonly gatewayOnline: boolean;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly onClose: () => void;
  readonly onConnectInjectedWallet: () => Promise<void>;
  readonly onEnterDemoSession: () => void;
  readonly onProvisionAccount: () => Promise<void>;
  readonly onSimulateDeposit: (amountUsd: number) => void;
  readonly onLogout: () => Promise<void>;
}

export function WalletModal({
  open,
  network = "mainnet",
  session,
  fundingAccount,
  primaryCopyAccount = null,
  portfolio = null,
  gatewayOnline,
  busy,
  errorMessage,
  onClose,
  onConnectInjectedWallet,
  onEnterDemoSession,
  onProvisionAccount,
  onSimulateDeposit,
  onLogout,
}: WalletModalProps) {
  const [depositInput, setDepositInput] = useState("2500");

  if (!open) {
    return null;
  }

  const parsedDeposit = Number(depositInput);
  const canDeposit = Number.isFinite(parsedDeposit) && parsedDeposit > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="钱包连接与账户资金"
    >
      <div className="w-full max-w-md rounded-lg border border-[#1f2937] bg-[#11161f] text-[#e6edf3] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#1f2937] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-[#2dd4bf]" aria-hidden="true" />
            <h2 className="text-sm font-semibold">
              {session ? "账户与 USDC 资金管理" : "SIWE 极简登录"}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-[#8b98a8] hover:bg-[#1a2230] hover:text-[#e6edf3] cursor-pointer"
            aria-label="关闭弹窗"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          {!session ? (
            <>
              <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-3 text-xs leading-relaxed text-[#8b98a8]">
                使用以太坊钱包完成一次 SIWE 签名即可登录。后台将静默自动准备跟单子账户、资金划转与
                30 天 Agent 授权，全程无需重复繁琐确认。
              </div>

              <div className="flex items-center justify-between rounded border border-[#1f2937] bg-[#0b0e14] px-3 py-2 text-xs">
                <span className="text-[#8b98a8]">当前网关状态</span>
                <span className={gatewayOnline ? "text-[#10b981]" : "text-[#f59e0b]"}>
                  {gatewayOnline ? "已连接后端网关" : "未检测到后端网关（可体验演示模式）"}
                </span>
              </div>

              {errorMessage ? (
                <div className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#f43f5e]">
                  {errorMessage}
                </div>
              ) : null}

              <div className="space-y-2.5">
                <Button
                  variant="primary"
                  className="w-full justify-center py-2 text-sm"
                  disabled={busy}
                  onClick={() => void onConnectInjectedWallet()}
                >
                  <Wallet className="h-4 w-4" aria-hidden="true" />
                  {busy ? "正在等待钱包签名..." : "连接浏览器钱包并 SIWE 登录"}
                </Button>

                <Button
                  variant="secondary"
                  className="w-full justify-center py-2 text-sm"
                  disabled={busy}
                  onClick={onEnterDemoSession}
                >
                  <Sparkles className="h-4 w-4 text-[#38bdf8]" aria-hidden="true" />
                  进入本地演示体验（模拟账户只读）
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[#8b98a8]">连接主地址</span>
                  <span className="font-mono text-[#e6edf3]">
                    {shortenAddress(session.walletAddress)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#8b98a8]">当前网络</span>
                  <span
                    className={
                      network === "mainnet"
                        ? "font-mono text-[#10b981]"
                        : "font-mono text-[#f59e0b]"
                    }
                  >
                    Hyperliquid {network.toUpperCase()}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#8b98a8]">主钱包链上 USDC（现货+永续）</span>
                  <span className="font-mono text-sm font-semibold tabular-nums text-[#e6edf3]">
                    {formatUsd(portfolio?.walletHl?.totalUsdc ?? 0)}
                  </span>
                </div>
                {portfolio?.walletHl ? (
                  <div className="text-right font-mono text-[10px] tabular-nums text-[#8b98a8]">
                    现货 {formatUsd(portfolio.walletHl.spotUsdc)} · 永续{" "}
                    {formatUsd(portfolio.walletHl.perpAccountValue)}
                  </div>
                ) : null}
                <div className="flex items-center justify-between">
                  <span className="text-[#8b98a8]">平台资金账户余额</span>
                  <span className="font-mono text-sm font-semibold tabular-nums text-[#10b981]">
                    {formatUsd(
                      portfolio?.fundingHl !== null && portfolio?.fundingHl !== undefined
                        ? portfolio.fundingHl.totalUsdc
                        : (fundingAccount?.availableUsdc ?? 0),
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#8b98a8]">会话模式</span>
                  <span className={session.mode === "live" ? "text-[#10b981]" : "text-[#38bdf8]"}>
                    {session.mode === "live" ? "真实网关会话" : "本地演示会话"}
                  </span>
                </div>
                {primaryCopyAccount ? (
                  <div className="flex items-center justify-between">
                    <span className="text-[#8b98a8]">跟单子账户</span>
                    <span className="font-mono text-[#e6edf3]">
                      {shortenAddress(primaryCopyAccount.address)} ·{" "}
                      {formatUsd(primaryCopyAccount.availableUsdc)}
                    </span>
                  </div>
                ) : null}
                {fundingAccount?.agentValidUntilMs ? (
                  <div className="flex items-center justify-between">
                    <span className="text-[#8b98a8]">Agent 授权到期</span>
                    <span className="font-mono text-[11px] tabular-nums text-[#8b98a8]">
                      {new Date(fundingAccount.agentValidUntilMs).toLocaleDateString("zh-CN")}
                      {fundingAccount.agentStatus ? ` (${fundingAccount.agentStatus})` : ""}
                    </span>
                  </div>
                ) : null}
                {session.chainId ? (
                  <div className="flex items-center justify-between">
                    <span className="text-[#8b98a8]">钱包链 ID</span>
                    <span className="font-mono text-[#8b98a8]">{session.chainId}</span>
                  </div>
                ) : null}
              </div>

              <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-3.5 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[#e6edf3]">1. 后台静默开户</span>
                  {fundingAccount?.provisioned ? (
                    <span className="inline-flex items-center gap-1 text-[#10b981]">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      已就绪
                    </span>
                  ) : (
                    <Button
                      variant="secondary"
                      className="px-2.5 py-1 text-xs"
                      disabled={busy}
                      onClick={() => void onProvisionAccount()}
                    >
                      立即静默开通
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-1.5 text-[11px] text-[#8b98a8]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[#2dd4bf]" aria-hidden="true" />
                  <span>主资金账户、跟单子账户与交易 Agent 均由后台统一托管维护。</span>
                </div>
              </div>

              <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-3.5 space-y-2.5 text-xs">
                <div className="font-medium text-[#e6edf3]">
                  2. 充值 USDC（{session.mode === "live" ? "链上转账指引" : "演示资金注入"}）
                </div>
                {session.mode === "live" ? (
                  <p className="text-[#8b98a8] leading-relaxed">
                    请向资金账户地址转入 Arbitrum
                    USDC，到账后后台将自动刷新余额并在跟单前静默完成内部划转：
                    <span className="mt-1 block font-mono text-[#e6edf3] break-all">
                      {fundingAccount?.address || "请先完成静默开户"}
                    </span>
                  </p>
                ) : (
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="10"
                      step="100"
                      value={depositInput}
                      onChange={(e) => setDepositInput(e.target.value)}
                      className="w-full rounded border border-[#1f2937] bg-[#11161f] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                      aria-label="模拟充值金额"
                    />
                    <Button
                      variant="primary"
                      className="whitespace-nowrap px-3 py-1.5 text-xs"
                      disabled={!canDeposit}
                      onClick={() => onSimulateDeposit(parsedDeposit)}
                    >
                      模拟充值
                    </Button>
                  </div>
                )}
              </div>

              {errorMessage ? (
                <div className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#f43f5e]">
                  {errorMessage}
                </div>
              ) : null}

              <div className="flex items-center justify-between pt-1">
                <Button
                  variant="danger"
                  className="text-xs px-3 py-1.5"
                  disabled={busy}
                  onClick={() => void onLogout()}
                >
                  <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                  断开钱包
                </Button>
                <Button variant="secondary" className="text-xs px-4 py-1.5" onClick={onClose}>
                  返回工作台
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
