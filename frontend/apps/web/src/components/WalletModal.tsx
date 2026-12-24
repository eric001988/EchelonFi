import { Button } from "@echelonfi/ui";
import {
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Wallet,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { BuilderFeeProfile } from "../lib/api.js";
import { formatUsd, isFullEthAddress, shortenAddress } from "../lib/format.js";
import {
  type DiscoveredWallet,
  discoverInjectedWallets,
  HAS_WALLETCONNECT_CONFIG,
} from "../lib/walletProviders.js";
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
  readonly onConnectInjectedWallet: (wallet?: DiscoveredWallet) => Promise<void>;
  readonly onEnterDemoSession: () => void;
  readonly onAuthorizeAgent: () => Promise<void>;
  readonly builderFee?: BuilderFeeProfile;
  readonly onAuthorizeBuilderFee?: () => Promise<void>;
  readonly onRotateAgent: () => Promise<void>;
  readonly onDirectWithdraw: (destinationAddress: string, amountUsdc: string) => Promise<void>;
  readonly onLogout: () => Promise<void>;
}

export function WalletModal({
  open,
  network = "testnet",
  session,
  fundingAccount,
  portfolio = null,
  gatewayOnline,
  busy,
  errorMessage,
  onClose,
  onConnectInjectedWallet,
  onEnterDemoSession,
  onAuthorizeAgent,
  builderFee,
  onAuthorizeBuilderFee,
  onRotateAgent,
  onDirectWithdraw,
  onLogout,
}: WalletModalProps) {
  const [wallets, setWallets] = useState<readonly DiscoveredWallet[]>([]);
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [withdrawDest, setWithdrawDest] = useState("");
  const [withdrawNotice, setWithdrawNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || session) {
      return;
    }
    let cancelled = false;
    void discoverInjectedWallets(180).then((found) => {
      if (!cancelled) {
        setWallets(found);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, session]);

  useEffect(() => {
    if (session?.walletAddress && !withdrawDest) {
      setWithdrawDest(session.walletAddress);
    }
  }, [session?.walletAddress, withdrawDest]);

  useEffect(() => {
    if (!open) {
      setLocalError(null);
      setWithdrawNotice(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  useEffect(() => {
    setLocalError(null);
    setWithdrawNotice(null);
  }, [network]);

  if (!open) {
    return null;
  }

  const hlBaseUrl =
    network === "mainnet" ? "https://app.hyperliquid.xyz" : "https://app.hyperliquid-testnet.xyz";
  const walletTotal =
    portfolio?.walletHl?.totalUsdc ??
    (session?.mode === "demo" ? (fundingAccount?.availableUsdc ?? 0) : 0);
  const agentAuthorized =
    fundingAccount?.agentRenewState === "authorized" ||
    (fundingAccount?.agentStatus === "active" && Boolean(fundingAccount?.agentAddress));
  const mergedError = localError ?? errorMessage;

  const handleWithdrawSubmit = async () => {
    setLocalError(null);
    setWithdrawNotice(null);
    const num = Number(withdrawAmount.trim());
    if (!Number.isFinite(num) || num <= 0) {
      setLocalError("请输入大于 0 的提币金额 (USDC)");
      return;
    }
    const dest = withdrawDest.trim();
    if (!isFullEthAddress(dest)) {
      setLocalError("接收地址必须是有效的 42 位 0x 以太坊地址");
      return;
    }
    try {
      await onDirectWithdraw(dest, withdrawAmount.trim());
      setWithdrawNotice("提币指令已直发 Hyperliquid 官方桥，约 3~5 分钟到账您的 Arbitrum 钱包。");
      setWithdrawAmount("");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "直连提币失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="纯非托管钱包连接与资金管理"
    >
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-lg border border-[#1f2937] bg-[#11161f] text-[#e6edf3] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#1f2937] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-[#2dd4bf]" aria-hidden="true" />
            <h2 className="text-sm font-semibold">
              {session ? "我的钱包 · 授权与提币" : "连接钱包（纯非托管）"}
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
              <div className="rounded border border-[#10b981]/30 bg-[#10b981]/[0.07] p-3 text-xs leading-relaxed text-[#c9f0e2]">
                <strong>零私钥保存 · 零资金托管：</strong>登录仅需 1 次 SIWE 签名（JWT
                持久化免重复签名）。资金全程留在您自己的 Hyperliquid 钱包中，无需向平台充值或划转。
              </div>

              <div className="flex items-center justify-between rounded border border-[#1f2937] bg-[#0b0e14] px-3 py-2 text-xs">
                <span className="text-[#8b98a8]">当前网关状态</span>
                <span className={gatewayOnline ? "text-[#10b981]" : "text-[#f59e0b]"}>
                  {gatewayOnline ? "已连接后端网关" : "未检测到后端网关（可体验演示模式）"}
                </span>
              </div>

              {mergedError ? (
                <div className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#f43f5e]">
                  {mergedError}
                </div>
              ) : null}

              <div className="space-y-2">
                {wallets.length > 0 ? (
                  <>
                    <div className="text-[11px] text-[#8b98a8]">
                      已检测到浏览器钱包插件（EIP-6963，支持 OKX / MetaMask / Rabby 等）：
                    </div>
                    {wallets.map((w) => (
                      <Button
                        key={w.id}
                        variant="primary"
                        className="w-full justify-between px-3 py-2 text-sm"
                        disabled={busy}
                        onClick={() => void onConnectInjectedWallet(w)}
                      >
                        <span className="inline-flex items-center gap-2">
                          {w.icon ? (
                            <img src={w.icon} alt="" className="h-4 w-4 rounded-sm" />
                          ) : (
                            <Wallet className="h-4 w-4" aria-hidden="true" />
                          )}
                          <span>{busy ? "等待钱包签名..." : w.name}</span>
                        </span>
                        <span className="text-[11px] opacity-80">SIWE 登录</span>
                      </Button>
                    ))}
                  </>
                ) : (
                  <Button
                    variant="primary"
                    className="w-full justify-center py-2 text-sm"
                    disabled={busy}
                    onClick={() => void onConnectInjectedWallet()}
                  >
                    <Wallet className="h-4 w-4" aria-hidden="true" />
                    {busy ? "正在等待钱包签名..." : "连接浏览器钱包并 SIWE 登录"}
                  </Button>
                )}

                <div className="rounded border border-[#1f2937] bg-[#0b0e14] px-3 py-2.5 text-[11px] text-[#8b98a8]">
                  <div className="font-medium text-[#e6edf3]">
                    币安 Web3 钱包 / 手机 App 扫码（WalletConnect 预留）
                  </div>
                  <div className="mt-1 leading-relaxed">
                    {HAS_WALLETCONNECT_CONFIG
                      ? "已启用移动端扫码连接支持，可直接使用手机钱包扫码登录。"
                      : "扫码连接即将开放，当前请优先使用浏览器钱包插件（MetaMask / OKX / Binance Web3）直接连接。"}
                  </div>
                </div>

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
              {/* 钱包与余额 */}
              <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[#8b98a8]">我的主钱包地址</span>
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
                  <span className="text-[#8b98a8]">链上总 USDC（现货 + 永续）</span>
                  <span className="font-mono text-sm font-semibold tabular-nums text-[#10b981]">
                    {formatUsd(walletTotal)}
                  </span>
                </div>
                {portfolio?.walletHl ? (
                  <div className="text-right font-mono text-[10px] tabular-nums text-[#8b98a8]">
                    现货 {formatUsd(portfolio.walletHl.spotUsdc)} · 永续{" "}
                    {formatUsd(portfolio.walletHl.perpAccountValue)} · 可提{" "}
                    {formatUsd(portfolio.walletHl.withdrawable)}
                  </div>
                ) : null}
                <div className="flex items-center justify-between">
                  <span className="text-[#8b98a8]">会话模式</span>
                  <span className={session.mode === "live" ? "text-[#10b981]" : "text-[#38bdf8]"}>
                    {session.mode === "live" ? "纯非托管真实会话" : "本地演示会话"}
                  </span>
                </div>
              </div>

              {session.mode === "live" && walletTotal <= 0 ? (
                <div className="rounded border border-[#f59e0b]/40 bg-[#f59e0b]/10 p-3 text-xs leading-relaxed text-[#f59e0b]">
                  <div className="font-semibold">新地址激活提示</div>
                  <p className="mt-1">
                    Hyperliquid 协议要求钱包先存入至少 <strong>5 USDC</strong>{" "}
                    激活账户后，才能签署交易授权（无需注册账号）。
                  </p>
                  <a
                    href={`${hlBaseUrl}/trade`}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-1.5 inline-flex items-center gap-1 underline hover:text-[#fde68a]"
                  >
                    前往 Hyperliquid 官方存币
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                </div>
              ) : null}

              {/* 无提币权 180d 交易 Agent 授权 */}
              <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-3.5 space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[#e6edf3]">无提币权交易授权（Agent）</span>
                  {agentAuthorized ? (
                    <span className="inline-flex items-center gap-1 text-[#10b981]">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      链上已生效
                    </span>
                  ) : (
                    <span className="text-[#f59e0b]">待钱包签名</span>
                  )}
                </div>

                {fundingAccount?.agentAddress ? (
                  <div className="space-y-1 font-mono text-[11px] text-[#8b98a8]">
                    <div>Agent 地址：{shortenAddress(fundingAccount.agentAddress)}</div>
                    {fundingAccount.agentValidUntilMs ? (
                      <div>
                        到期时间：
                        {new Date(fundingAccount.agentValidUntilMs).toLocaleDateString("zh-CN")}
                        （最长 180 天）
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="flex items-center gap-1.5 text-[11px] text-[#8b98a8]">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#2dd4bf]" aria-hidden="true" />
                  <span>
                    Hyperliquid 协议底层硬禁止 API Agent 提币或转账，您随时可在官网一键撤销。
                  </span>
                </div>

                {session.mode === "live" ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant={agentAuthorized ? "secondary" : "primary"}
                      className="flex-1 justify-center px-3 py-1.5 text-xs"
                      disabled={busy}
                      onClick={() => void onAuthorizeAgent()}
                    >
                      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      {busy
                        ? "等待签名..."
                        : agentAuthorized
                          ? "重新签署授权"
                          : "签署 1 次 ApproveAgent 授权"}
                    </Button>
                    {fundingAccount?.provisioned ? (
                      <Button
                        variant="secondary"
                        className="px-2.5 py-1.5 text-xs"
                        disabled={busy}
                        onClick={() => void onRotateAgent()}
                        title="生成全新待签交易 Agent 密钥"
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        轮换
                      </Button>
                    ) : null}
                  </div>
                ) : null}

                {session.mode === "live" && builderFee?.enabled && builderFee.address ? (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-terminal-border/80 bg-terminal-canvas/60 px-2.5 py-2 text-[11px]">
                    <div className="min-w-0">
                      <div className="font-medium text-terminal-text">
                        跟单服务费率授权（{(builderFee.feeTenthsBps / 1000).toString()}%）
                      </div>
                      <div className="truncate font-mono text-[10px] text-terminal-muted">
                        收款地址：{builderFee.address.slice(0, 8)}...{builderFee.address.slice(-6)}
                        {builderFee.approved ? " · 已授权" : " · 未授权（不影响平仓与止损）"}
                      </div>
                    </div>
                    {!builderFee.approved && onAuthorizeBuilderFee ? (
                      <Button
                        variant="secondary"
                        className="shrink-0 px-2.5 py-1 text-[11px]"
                        disabled={busy}
                        onClick={() => void onAuthorizeBuilderFee()}
                      >
                        签署费率授权
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* 纯非托管直连提币（不经由平台后端） */}
              {session.mode === "live" ? (
                <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-3.5 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-[#e6edf3]">自主提币（直连 Hyperliquid）</span>
                    <a
                      href={hlBaseUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] text-[#2dd4bf] hover:underline"
                    >
                      官网管理
                      <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                    </a>
                  </div>

                  <div className="space-y-2">
                    <input
                      type="text"
                      value={withdrawDest}
                      onChange={(e) => setWithdrawDest(e.target.value)}
                      placeholder="接收 USDC 的 Arbitrum 地址 (0x...)"
                      className="w-full rounded border border-[#1f2937] bg-[#11161f] px-2.5 py-1.5 font-mono text-[11px] text-[#e6edf3] focus:border-[#2dd4bf] focus:outline-none"
                    />
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min="1"
                        step="any"
                        value={withdrawAmount}
                        onChange={(e) => setWithdrawAmount(e.target.value)}
                        placeholder="提币金额 (USDC)"
                        className="flex-1 rounded border border-[#1f2937] bg-[#11161f] px-2.5 py-1.5 font-mono text-xs text-[#e6edf3] focus:border-[#2dd4bf] focus:outline-none"
                      />
                      <Button
                        variant="secondary"
                        className="px-3 py-1.5 text-xs"
                        disabled={busy}
                        onClick={() => void handleWithdrawSubmit()}
                      >
                        钱包亲签提币
                      </Button>
                    </div>
                  </div>
                  <div className="text-[11px] leading-relaxed text-[#8b98a8]">
                    签名直接发往 Hyperliquid 官方桥（不经过本平台），官方收取 1 USDC 桥费，约 3~5
                    分钟回到您的 Arbitrum 钱包。
                  </div>
                  {withdrawNotice ? (
                    <div className="rounded border border-[#10b981]/30 bg-[#10b981]/10 px-2.5 py-1.5 text-[11px] text-[#10b981]">
                      {withdrawNotice}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {mergedError ? (
                <div className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#f43f5e]">
                  {mergedError}
                </div>
              ) : null}

              <Button
                variant="ghost"
                className="w-full justify-center py-2 text-xs text-[#f43f5e] hover:bg-[#f43f5e]/10"
                disabled={busy}
                onClick={() => void onLogout()}
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                退出登录
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
