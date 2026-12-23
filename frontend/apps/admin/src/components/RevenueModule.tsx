import { Button, Card, StatusBadge } from "@echelonfi/ui";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Coins,
  KeyRound,
  ShieldAlert,
  ShieldCheck,
  Wallet,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  buildBuilderFeeSignMessage,
  validateBuilderAddressDraft,
  type UpdateBuilderFeeConfigParams,
} from "../lib/adminApi.js";
import type {
  BuilderFeeConfigView,
  BusinessOverviewView,
  NetworkBusinessSummaryView,
} from "../lib/adminTypes.js";
import { formatTimestamp, shortenHash } from "../lib/adminUtils.js";
import { ProgressTrack } from "./ProgressTrack.js";

export interface RevenueModuleProps {
  readonly overview: BusinessOverviewView | null;
  readonly adminWallet?: string;
  readonly canMutate?: boolean;
  readonly onUpdateBuilderFee: (params: UpdateBuilderFeeConfigParams) => Promise<{
    readonly config: BuilderFeeConfigView | null;
    readonly auditEventId: string;
    readonly alertFired: boolean;
    readonly updatedAtMs: number;
  }>;
}

interface Eip1193Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

const DISABLE_CONFIRM_PHRASE = "DISABLE-BUILDER-FEE";

export function RevenueModule({
  overview,
  adminWallet = "",
  canMutate = true,
  onUpdateBuilderFee,
}: RevenueModuleProps) {
  const [selectedNet, setSelectedNet] = useState<"mainnet" | "testnet">("mainnet");
  const [wizardOpen, setWizardOpen] = useState(false);

  const summary: NetworkBusinessSummaryView | null = overview
    ? selectedNet === "mainnet"
      ? overview.mainnet
      : overview.testnet
    : null;
  const otherSummary: NetworkBusinessSummaryView | null = overview
    ? selectedNet === "mainnet"
      ? overview.testnet
      : overview.mainnet
    : null;

  const cfg = summary?.builderFeeConfig ?? null;
  const otherAddr = otherSummary?.builderFeeConfig?.activeAddress ?? "";
  const feePctLabel = cfg ? `${(cfg.feeTenthsBps / 1000).toFixed(3)}% (${cfg.feeTenthsBps})` : "—";

  const totalApprovals =
    (summary?.approvalApprovedCurrent ?? 0) +
    (summary?.approvalApprovedLegacy ?? 0) +
    (summary?.approvalUnapproved ?? 0);

  const isMainnet = selectedNet === "mainnet";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ops-border bg-ops-panel px-4 py-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSelectedNet("mainnet")}
            className={`rounded-md border px-3 py-1.5 font-mono text-xs font-semibold transition-colors cursor-pointer ${
              isMainnet
                ? "border-ops-p0/50 bg-ops-p0/15 text-ops-p0"
                : "border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
            }`}
          >
            MAINNET · 正式主网
          </button>
          <button
            type="button"
            onClick={() => setSelectedNet("testnet")}
            className={`rounded-md border px-3 py-1.5 font-mono text-xs font-semibold transition-colors cursor-pointer ${
              !isMainnet
                ? "border-ops-p1/50 bg-ops-p1/15 text-ops-p1"
                : "border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
            }`}
          >
            TESTNET · 联调测试网
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 font-mono text-[11px] ${
              isMainnet
                ? "border-ops-p0/35 bg-ops-p0/10 text-ops-p0"
                : "border-ops-p1/35 bg-ops-p1/10 text-ops-p1"
            }`}
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            {isMainnet
              ? "高危资金环境：严禁混入测试网收款地址"
              : "测试网隔离环境：可自由使用联调钱包"}
          </span>
          {overview && (
            <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
              更新：{formatTimestamp(overview.observedAtMs)}
            </span>
          )}
        </div>
      </div>

      {!summary ? (
        <Card title="盈利与 Builder Fee 对账" className="border-ops-border bg-ops-panel">
          <p className="py-8 text-center text-xs text-terminal-muted">
            暂无盈利对账数据，请登录后拉取主网与测试网实时统计。
          </p>
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>账面 Builder Fee</span>
                <Coins className="h-4 w-4 text-ops-teal" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-ops-teal">
                {summary.totalBuilderFeeUsdc}{" "}
                <span className="text-xs font-normal text-terminal-muted">USDC</span>
              </div>
              {summary.executionCount === 0 ? (
                <div className="font-mono text-[11px] text-ops-p1">成交回报暂无记录</div>
              ) : (
                <div className="font-mono text-[11px] ops-tabular text-terminal-muted">
                  总手续费：{summary.totalFeeUsdc} USDC
                </div>
              )}
            </div>

            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>链上实收（Referral）</span>
                <ShieldCheck className="h-4 w-4 text-ops-ok" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
                {summary.chainBuilderRewardsUsdc}{" "}
                <span className="text-xs font-normal text-terminal-muted">USDC</span>
              </div>
              <div className="font-mono text-[11px] ops-tabular text-terminal-muted">
                已领 {summary.chainClaimedRewardsUsdc} · 待领 {summary.chainUnclaimedRewardsUsdc}
              </div>
            </div>

            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>累计成交量 / 笔数</span>
                <Wallet className="h-4 w-4 text-ops-p2" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
                {summary.totalVolumeUsdc}
              </div>
              <div className="font-mono text-[11px] ops-tabular text-terminal-muted">
                {summary.executionCount === 0
                  ? "成交回报暂无记录（0 笔）"
                  : `已回执 ${summary.executionCount} 笔成交`}
              </div>
            </div>

            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>活跃订阅 / 保证金</span>
                <KeyRound className="h-4 w-4 text-ops-p1" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
                {summary.activeSubscriptions}{" "}
                <span className="text-xs font-normal text-terminal-muted">
                  / {summary.uniqueActiveAccounts} 户
                </span>
              </div>
              <div className="font-mono text-[11px] ops-tabular text-terminal-muted">
                配置保证金：{summary.configuredMarginUsdc} USDC
              </div>
            </div>
          </div>

          <div className="grid gap-4 xl:grid-cols-5">
            <Card
              title={`${isMainnet ? "主网" : "测试网"} Builder Fee 当前收款配置`}
              action={
                <StatusBadge
                  tone={cfg?.enabled ? "online" : "pending"}
                  label={cfg?.enabled ? "已启用" : "未启用"}
                />
              }
              className="xl:col-span-3 border-ops-border bg-ops-panel"
            >
              <div className="space-y-4">
                <dl className="grid gap-3 sm:grid-cols-2 rounded-lg border border-ops-border bg-ops-canvas p-3.5 font-mono text-xs ops-tabular">
                  <div className="sm:col-span-2">
                    <dt className="text-[11px] text-terminal-muted">当前收款地址 (active_address)</dt>
                    <dd className="mt-1 break-all text-sm font-semibold text-ops-teal">
                      {cfg?.activeAddress || "未配置（主网严禁混用测试地址）"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">费率 (fee_tenths_bps)</dt>
                    <dd className="mt-1 text-terminal-text font-semibold">{feePctLabel}</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">换址灰度宽限期</dt>
                    <dd className="mt-1 text-terminal-text">{cfg?.graceDays ?? 60} 天</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">配置摘要 (config_digest)</dt>
                    <dd className="mt-1 text-terminal-muted">
                      {cfg?.configDigest ? shortenHash(cfg.configDigest, 12, 6) : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">最近更新</dt>
                    <dd className="mt-1 text-terminal-muted">
                      {cfg?.activatedAtMs ? formatTimestamp(cfg.activatedAtMs) : "—"}
                    </dd>
                  </div>
                  {cfg && cfg.previousAddresses.length > 0 && (
                    <div className="sm:col-span-2">
                      <dt className="text-[11px] text-terminal-muted">灰度保留旧地址</dt>
                      <dd className="mt-1 space-y-1 text-[11px] text-ops-p1">
                        {cfg.previousAddresses.map((addr) => (
                          <div key={addr} className="break-all">
                            {addr}
                          </div>
                        ))}
                      </dd>
                    </div>
                  )}
                </dl>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-xs text-terminal-muted">
                    所有 Builder Fee 变更均强制走 5 步高危向导并要求管理员主钱包{" "}
                    <span className="font-mono text-terminal-text">personal_sign</span> 亲签。
                  </p>
                  <Button
                    variant={isMainnet ? "danger" : "primary"}
                    disabled={!canMutate}
                    onClick={() => setWizardOpen(true)}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    {canMutate
                      ? `修改${isMainnet ? "主网" : "测试网"}收款配置`
                      : "登录后可修改"}
                  </Button>
                </div>
              </div>
            </Card>

            <Card
              title="链上账户健康与用户授权覆盖"
              action={
                cfg?.activeAddress ? (
                  <StatusBadge
                    tone={summary.builderAccountHealthy ? "online" : "offline"}
                    label={summary.builderAccountHealthy ? "体检通过" : "体检异常"}
                  />
                ) : (
                  <StatusBadge tone="pending" label="待配置地址" />
                )
              }
              className="xl:col-span-2 border-ops-border bg-ops-panel"
            >
              <div className="space-y-3 text-xs">
                <dl className="space-y-2 rounded-lg border border-ops-border bg-ops-canvas p-3 font-mono text-[11px] ops-tabular">
                  <div className="flex justify-between gap-2">
                    <dt className="text-terminal-muted">Builder 永续权益</dt>
                    <dd
                      className={`font-semibold ${
                        Number(summary.builderAccountValueUsdc) >= 100
                          ? "text-ops-ok"
                          : "text-ops-p1"
                      }`}
                    >
                      {summary.builderAccountValueUsdc} USDC（要求 ≥ 100）
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-terminal-muted">账户抽象模式</dt>
                    <dd className="text-terminal-text">
                      {summary.builderAbstraction || "—"}（要求 default）
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-terminal-muted">已领 / 待领奖励</dt>
                    <dd className="text-terminal-text">
                      {summary.chainClaimedRewardsUsdc} / {summary.chainUnclaimedRewardsUsdc} USDC
                    </dd>
                  </div>
                </dl>

                {summary.reconcileError && (
                  <div className="rounded border border-ops-p0/35 bg-ops-p0/10 px-3 py-2 font-mono text-[11px] text-ops-p0">
                    对账异常：{summary.reconcileError}
                  </div>
                )}

                <ProgressTrack
                  label="当前收款地址授权覆盖率"
                  completed={summary.approvalApprovedCurrent}
                  denominator={totalApprovals}
                  hasDenominator={totalApprovals > 0}
                  unit="户"
                  status={
                    totalApprovals === 0
                      ? "idle"
                      : summary.approvalApprovedCurrent === totalApprovals
                        ? "completed"
                        : "running"
                  }
                  compact
                />

                <div className="grid grid-cols-3 gap-2 font-mono text-[11px] ops-tabular text-center">
                  <div className="rounded border border-ops-border bg-ops-canvas py-2">
                    <div className="text-terminal-muted">已授新址</div>
                    <div className="mt-0.5 font-semibold text-ops-ok">
                      {summary.approvalApprovedCurrent}
                    </div>
                  </div>
                  <div className="rounded border border-ops-border bg-ops-canvas py-2">
                    <div className="text-terminal-muted">灰度旧址</div>
                    <div className="mt-0.5 font-semibold text-ops-p1">
                      {summary.approvalApprovedLegacy}
                    </div>
                  </div>
                  <div className="rounded border border-ops-border bg-ops-canvas py-2">
                    <div className="text-terminal-muted">未授权</div>
                    <div className="mt-0.5 font-semibold text-ops-p0">
                      {summary.approvalUnapproved}
                    </div>
                  </div>
                </div>
              </div>
            </Card>
          </div>
        </>
      )}

      {wizardOpen && summary && (
        <BuilderFeeWizardModal
          network={selectedNet}
          current={cfg}
          otherNetworkAddress={otherAddr}
          adminWallet={adminWallet}
          onClose={() => setWizardOpen(false)}
          onSubmit={onUpdateBuilderFee}
        />
      )}
    </div>
  );
}

interface BuilderFeeWizardModalProps {
  readonly network: "mainnet" | "testnet";
  readonly current: BuilderFeeConfigView | null;
  readonly otherNetworkAddress: string;
  readonly adminWallet: string;
  readonly onClose: () => void;
  readonly onSubmit: RevenueModuleProps["onUpdateBuilderFee"];
}

function BuilderFeeWizardModal({
  network,
  current,
  otherNetworkAddress,
  adminWallet,
  onClose,
  onSubmit,
}: BuilderFeeWizardModalProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(1);
  const [enabled, setEnabled] = useState(current?.enabled ?? false);
  const [activeAddress, setActiveAddress] = useState(current?.activeAddress ?? "");
  const [feeTenthsBps, setFeeTenthsBps] = useState(String(current?.feeTenthsBps ?? 50));
  const [graceDays, setGraceDays] = useState(String(current?.graceDays ?? 60));
  const [forceRevokePrevious, setForceRevokePrevious] = useState(false);
  const [reason, setReason] = useState("");
  const [typedConfirm, setTypedConfirm] = useState("");
  const [cooldown, setCooldown] = useState(3);
  const [signMessage, setSignMessage] = useState("");
  const [signature, setSignature] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    readonly configDigest: string;
    readonly auditEventId: string;
    readonly alertFired: boolean;
  } | null>(null);

  useEffect(() => {
    if (step !== 3) return;
    setCooldown(3);
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [step]);

  const addrCheck =
    enabled || activeAddress.trim() !== ""
      ? validateBuilderAddressDraft(activeAddress, otherNetworkAddress)
      : { valid: true as const, normalized: "" };
  const feeNum = Number(feeTenthsBps);
  const graceNum = Number(graceDays);
  const feeValid = Number.isInteger(feeNum) && feeNum >= 0 && feeNum <= 100;
  const graceValid = Number.isInteger(graceNum) && graceNum >= 0 && graceNum <= 365;
  const reasonValid = reason.trim().length >= 10;
  const step1Valid = addrCheck.valid && feeValid && graceValid && reasonValid;

  const expectedPhrase = enabled ? activeAddress.trim() : DISABLE_CONFIRM_PHRASE;
  const step3Valid =
    cooldown === 0 &&
    typedConfirm.trim().toLowerCase() === expectedPhrase.toLowerCase() &&
    expectedPhrase !== "";

  const goToStep4 = () => {
    const msg = buildBuilderFeeSignMessage({
      network,
      enabled,
      activeAddress: enabled ? activeAddress.trim() : activeAddress.trim(),
      feeTenthsBps: feeNum,
      graceDays: graceNum,
      forceRevokePrevious,
      expectedConfigDigest: current?.configDigest ?? "",
    });
    setSignMessage(msg);
    setSignature("");
    setError(null);
    setStep(4);
  };

  const handleWalletSign = async () => {
    setError(null);
    try {
      const eth = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
      if (!eth) {
        throw new Error("未检测到 window.ethereum 插件，请在下方手工粘贴管理员钱包签名。");
      }
      const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
      const addr = adminWallet || accounts[0] || "";
      if (!addr) throw new Error("无法获取管理员钱包地址");
      const sig = (await eth.request({
        method: "personal_sign",
        params: [signMessage, addr],
      })) as string;
      setSignature(sig);
    } catch (err) {
      setError(err instanceof Error ? err.message : "钱包签名失败");
    }
  };

  const handleSubmit = async () => {
    setError(null);
    if (!/^0x[0-9a-fA-F]+$/.test(signature.trim())) {
      setError("请提供合法的 0x 开头 personal_sign 签名");
      return;
    }
    setSubmitting(true);
    try {
      const resp = await onSubmit({
        executionNetwork: network === "mainnet" ? "NETWORK_MODE_MAINNET" : "NETWORK_MODE_TESTNET",
        enabled,
        activeAddress: activeAddress.trim(),
        feeTenthsBps: feeNum,
        graceDays: graceNum,
        forceRevokePrevious,
        expectedConfigDigest: current?.configDigest ?? "",
        reason: reason.trim(),
        adminSignMessage: signMessage,
        adminSignature: signature.trim(),
      });
      setReceipt({
        configDigest: resp.config?.configDigest ?? "",
        auditEventId: resp.auditEventId,
        alertFired: resp.alertFired,
      });
      setStep(5);
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交配置变更失败");
    } finally {
      setSubmitting(false);
    }
  };

  const stepLabels = ["1. 录入参数", "2. 差异核对", "3. 地址复核", "4. 亲签确认", "5. 执行回执"];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Builder Fee 高危改址向导"
    >
      <div className="w-full max-w-2xl rounded-xl border border-ops-p0/45 bg-ops-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-ops-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-ops-p0" />
            <h3 className="text-sm font-semibold text-terminal-text">
              {network === "mainnet" ? "主网" : "测试网"} Builder Fee 高危改址向导
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭向导"
            className="rounded p-1 text-terminal-muted hover:bg-ops-panel-alt hover:text-terminal-text cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-1 overflow-x-auto border-b border-ops-border bg-ops-canvas px-5 py-2.5 font-mono text-[11px]">
          {stepLabels.map((label, idx) => {
            const num = idx + 1;
            const active = step === num;
            const done = step > num;
            return (
              <span
                key={label}
                className={`shrink-0 rounded px-2 py-0.5 ${
                  active
                    ? "bg-ops-p0/20 text-ops-p0 font-semibold"
                    : done
                      ? "bg-ops-ok/15 text-ops-ok"
                      : "text-terminal-muted"
                }`}
              >
                {label}
              </span>
            );
          })}
        </div>

        <div className="space-y-4 px-5 py-4 text-xs">
          {step === 1 && (
            <div className="space-y-3">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="accent-teal-400"
                />
                <span className="font-medium text-terminal-text">
                  启用 {network.toUpperCase()} Builder Fee 收费
                </span>
              </label>

              <div className="space-y-1">
                <label htmlFor="bf-addr-input" className="text-terminal-muted">
                  新收款地址（启用时必填，严禁零/销毁/跨网复用）
                </label>
                <input
                  id="bf-addr-input"
                  type="text"
                  value={activeAddress}
                  onChange={(e) => setActiveAddress(e.target.value)}
                  placeholder="0x..."
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                />
                {!addrCheck.valid && (
                  <p className="text-[11px] text-ops-p0">{addrCheck.error}</p>
                )}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="bf-fee-input" className="text-terminal-muted">
                    费率 fee_tenths_bps（0~100，50 = 0.05%）
                  </label>
                  <input
                    id="bf-fee-input"
                    type="number"
                    min={0}
                    max={100}
                    value={feeTenthsBps}
                    onChange={(e) => setFeeTenthsBps(e.target.value)}
                    className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs ops-tabular text-terminal-text"
                  />
                  {!feeValid && (
                    <p className="text-[11px] text-ops-p0">须为 0~100 的整数</p>
                  )}
                </div>
                <div className="space-y-1">
                  <label htmlFor="bf-grace-input" className="text-terminal-muted">
                    旧地址灰度保留天数（默认 60）
                  </label>
                  <input
                    id="bf-grace-input"
                    type="number"
                    min={0}
                    max={365}
                    value={graceDays}
                    onChange={(e) => setGraceDays(e.target.value)}
                    className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs ops-tabular text-terminal-text"
                  />
                </div>
              </div>

              <label className="flex items-center gap-2 cursor-pointer text-ops-p1">
                <input
                  type="checkbox"
                  checked={forceRevokePrevious}
                  onChange={(e) => setForceRevokePrevious(e.target.checked)}
                  className="accent-rose-500"
                />
                <span>force_revoke_previous：立即清退旧地址（未重签老用户新开仓将被阻断）</span>
              </label>

              <div className="space-y-1">
                <label htmlFor="bf-reason-input" className="text-terminal-muted">
                  变更原因（必填，至少 10 个字符，记入不可篡改审计日志）
                </label>
                <textarea
                  id="bf-reason-input"
                  rows={2}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="例如：正式主网切换至财务冷钱包并完成 100 USDC 权益充值"
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                />
                {!reasonValid && reason.length > 0 && (
                  <p className="text-[11px] text-ops-p1">当前 {reason.trim().length} 字，至少 10 字</p>
                )}
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2 font-mono text-[11px]">
                <div className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-1">
                  <div className="text-terminal-muted">变更前</div>
                  <div>启用：{current?.enabled ? "true" : "false"}</div>
                  <div className="break-all">地址：{current?.activeAddress || "空"}</div>
                  <div>费率：{current?.feeTenthsBps ?? 50}</div>
                </div>
                <div className="rounded-lg border border-ops-teal/40 bg-ops-teal/5 p-3 space-y-1">
                  <div className="text-ops-teal font-semibold">变更后</div>
                  <div>启用：{enabled ? "true" : "false"}</div>
                  <div className="break-all text-ops-teal">{activeAddress.trim() || "空"}</div>
                  <div>
                    费率：{feeNum}（{(feeNum / 1000).toFixed(3)}%）
                  </div>
                </div>
              </div>
              <div className="rounded-lg border border-ops-p1/40 bg-ops-p1/10 p-3 text-ops-p1 leading-relaxed">
                {forceRevokePrevious
                  ? "高危警示：已勾选立即清退旧地址，尚未对新地址重新 ApproveBuilderFee 的老用户新开仓将立即受阻（reduceOnly 平仓/止损绝不阻断）。"
                  : `已开启双地址灰度：旧地址将保留 ${graceNum} 天供老用户平稳迁移重签（reduceOnly 平仓/止损绝不阻断）。`}
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              <p className="text-terminal-muted leading-relaxed">
                为防止粘贴错误导致手续费损失，请手动完整输入下方确认短语并等待冷静倒计时结束：
              </p>
              <div className="rounded border border-ops-border bg-ops-canvas px-3 py-2 font-mono text-xs break-all text-ops-p0">
                {expectedPhrase}
              </div>
              <input
                type="text"
                value={typedConfirm}
                onChange={(e) => setTypedConfirm(e.target.value)}
                placeholder="完整粘贴上方地址或确认短语"
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-p0 focus:outline-none"
              />
              <div className="font-mono text-[11px] ops-tabular text-terminal-muted">
                {cooldown > 0 ? `冷静倒计时：${cooldown}s…` : "冷静期已过，可进入钱包亲签步骤。"}
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-3">
              <div className="rounded border border-ops-border bg-ops-canvas p-3">
                <div className="mb-1 font-mono text-[11px] text-terminal-muted">待签原文</div>
                <pre className="whitespace-pre-wrap break-all font-mono text-[11px] text-terminal-text">
                  {signMessage}
                </pre>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" onClick={() => void handleWalletSign()}>
                  <Wallet className="h-3.5 w-3.5" />
                  唤起管理员钱包签名
                </Button>
                <span className="text-[11px] text-terminal-muted">
                  期望钱包：{adminWallet ? shortenHash(adminWallet, 8, 6) : "当前会话钱包"}
                </span>
              </div>
              <textarea
                rows={2}
                value={signature}
                onChange={(e) => setSignature(e.target.value)}
                placeholder="0x 开头的 65 字节 personal_sign 签名"
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text"
              />
            </div>
          )}

          {step === 5 && receipt && (
            <div className="space-y-3 rounded-lg border border-ops-ok/40 bg-ops-ok/10 p-4 font-mono text-xs">
              <div className="flex items-center gap-2 text-ops-ok font-semibold">
                <CheckCircle2 className="h-4 w-4" />
                配置变更已落库并完成审计投递
              </div>
              <div>config_digest：{receipt.configDigest || "—"}</div>
              <div>audit_event_id：{receipt.auditEventId || "—"}</div>
              <div>P0 安全告警：{receipt.alertFired ? "已触发推送" : "未触发（可能未配 Webhook）"}</div>
            </div>
          )}

          {error && (
            <div className="rounded border border-ops-p0/45 bg-ops-p0/10 px-3 py-2 text-ops-p0">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-ops-border px-5 py-3">
          {step < 5 ? (
            <>
              <Button
                variant="secondary"
                onClick={() => (step === 1 ? onClose() : setStep((step - 1) as 1 | 2 | 3 | 4))}
              >
                {step === 1 ? "取消" : "上一步"}
              </Button>
              {step === 1 && (
                <Button variant="danger" disabled={!step1Valid} onClick={() => setStep(2)}>
                  下一步：核对差异
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              {step === 2 && (
                <Button variant="danger" onClick={() => setStep(3)}>
                  下一步：粘贴地址复核
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              {step === 3 && (
                <Button variant="danger" disabled={!step3Valid} onClick={goToStep4}>
                  下一步：钱包亲签
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              {step === 4 && (
                <Button
                  variant="danger"
                  disabled={submitting || !signature.trim()}
                  onClick={() => void handleSubmit()}
                >
                  {submitting ? "提交并校验中…" : "正式提交高危变更"}
                </Button>
              )}
            </>
          ) : (
            <Button variant="primary" className="ml-auto" onClick={onClose}>
              完成并关闭
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
