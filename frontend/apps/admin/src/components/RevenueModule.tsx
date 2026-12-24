import { Button, Card, StatusBadge } from "@echelonfi/ui";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Coins,
  Copy,
  Eye,
  EyeOff,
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
import { formatAbstactionMode } from "../lib/adminLabels.js";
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

function formatUsdcCompact(raw: string | undefined): string {
  const num = Number(raw);
  if (!Number.isFinite(num)) return raw ?? "0.00";
  const abs = Math.abs(num);
  if (abs > 0 && abs < 1) {
    return num.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 6 });
  }
  return num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function RevenueModule({
  overview,
  adminWallet = "",
  canMutate = true,
  onUpdateBuilderFee,
}: RevenueModuleProps) {
  const [selectedNet, setSelectedNet] = useState<"mainnet" | "testnet">("testnet");
  const [wizardOpen, setWizardOpen] = useState(false);
  const [maskAddr, setMaskAddr] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);
  const [copiedDigest, setCopiedDigest] = useState(false);

  const handleCopyAddress = (addr: string) => {
    if (!addr) return;
    void navigator.clipboard?.writeText(addr).then(() => {
      setCopiedAddr(true);
      window.setTimeout(() => setCopiedAddr(false), 1800);
    });
  };

  const handleCopyDigest = (digest: string) => {
    if (!digest) return;
    void navigator.clipboard?.writeText(digest).then(() => {
      setCopiedDigest(true);
      window.setTimeout(() => setCopiedDigest(false), 1800);
    });
  };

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
  const feePctLabel = cfg ? `${(cfg.feeTenthsBps / 1000).toFixed(3)}%` : "—";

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
            className={`rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              isMainnet
                ? "border-ops-p0/50 bg-ops-p0/15 text-ops-p0"
                : "border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
            }`}
          >
            正式主网
          </button>
          <button
            type="button"
            onClick={() => setSelectedNet("testnet")}
            className={`rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
              !isMainnet
                ? "border-ops-p1/50 bg-ops-p1/15 text-ops-p1"
                : "border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
            }`}
          >
            测试网（联调）
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[11px] ${
              isMainnet
                ? "border-ops-p0/35 bg-ops-p0/10 text-ops-p0"
                : "border-ops-p1/35 bg-ops-p1/10 text-ops-p1"
            }`}
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            {isMainnet
              ? "真实资金环境：严禁填写测试网收款地址"
              : "联调测试环境：与正式主网资金严格隔离"}
          </span>
          {overview && (
            <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
              更新：{formatTimestamp(overview.observedAtMs)}
            </span>
          )}
        </div>
      </div>

      {!summary ? (
        <Card title="平台收益与服务费对账" className="border-ops-border bg-ops-panel">
          <p className="py-8 text-center text-xs text-terminal-muted">
            暂无收益对账数据，请登录后查看实时统计。
          </p>
        </Card>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>账面服务费收入</span>
                <Coins className="h-4 w-4 text-ops-teal" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-ops-teal">
                {formatUsdcCompact(summary.totalBuilderFeeUsdc)}{" "}
                <span className="text-xs font-normal text-terminal-muted">USDC</span>
              </div>
              {summary.executionCount === 0 ? (
                <div className="text-[11px] text-ops-p1">成交回报暂无记录</div>
              ) : (
                <div className="text-[11px] ops-tabular text-terminal-muted">
                  总交易手续费：{formatUsdcCompact(summary.totalFeeUsdc)} USDC
                </div>
              )}
            </div>

            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>链上实收返佣</span>
                <ShieldCheck className="h-4 w-4 text-ops-ok" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
                {formatUsdcCompact(summary.chainBuilderRewardsUsdc)}{" "}
                <span className="text-xs font-normal text-terminal-muted">USDC</span>
              </div>
              <div className="text-[11px] ops-tabular text-terminal-muted">
                已领取 {formatUsdcCompact(summary.chainClaimedRewardsUsdc)} · 待领取{" "}
                {formatUsdcCompact(summary.chainUnclaimedRewardsUsdc)}
              </div>
              {summary.addressRewards.length > 1 && (
                <div className="text-[10px] text-ops-teal">
                  全历史并表 · 已汇总 {summary.addressRewards.length} 个收款钱包
                </div>
              )}
            </div>

            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>累计成交额 / 笔数</span>
                <Wallet className="h-4 w-4 text-ops-p2" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
                {summary.totalVolumeUsdc}
              </div>
              <div className="text-[11px] ops-tabular text-terminal-muted">
                {summary.executionCount === 0
                  ? "成交回报暂无记录（0 笔）"
                  : `已回执 ${summary.executionCount} 笔成交`}
              </div>
            </div>

            <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-terminal-muted">
                <span>活跃跟单 / 配置保证金</span>
                <KeyRound className="h-4 w-4 text-ops-p1" />
              </div>
              <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
                {summary.activeSubscriptions}{" "}
                <span className="text-xs font-normal text-terminal-muted">
                  / {summary.uniqueActiveAccounts} 户
                </span>
              </div>
              <div className="text-[11px] ops-tabular text-terminal-muted">
                配置保证金：{summary.configuredMarginUsdc} USDC
              </div>
            </div>
          </div>

          <div className="grid gap-4 xl:grid-cols-5">
            <Card
              title={`${isMainnet ? "正式主网" : "测试网"}服务费收款设置`}
              action={
                <StatusBadge
                  tone={cfg?.enabled ? "online" : "pending"}
                  label={cfg?.enabled ? "已开启" : "未开启"}
                />
              }
              className="xl:col-span-3 border-ops-border bg-ops-panel"
            >
              <div className="space-y-4">
                <dl className="grid gap-3 sm:grid-cols-2 rounded-lg border border-ops-border bg-ops-canvas p-3.5 text-xs ops-tabular">
                  <div className="sm:col-span-2">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[11px] text-terminal-muted">当前收款钱包地址</dt>
                      {cfg?.activeAddress && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setMaskAddr((v) => !v)}
                            className="inline-flex items-center gap-1 rounded border border-ops-border px-1.5 py-0.5 text-[10px] text-terminal-muted hover:text-terminal-text cursor-pointer"
                          >
                            {maskAddr ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                            {maskAddr ? "显示" : "脱敏"}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCopyAddress(cfg.activeAddress)}
                            className="inline-flex items-center gap-1 rounded border border-ops-border px-1.5 py-0.5 text-[10px] text-terminal-muted hover:text-ops-teal cursor-pointer"
                          >
                            {copiedAddr ? (
                              <>
                                <Check className="h-3 w-3 text-ops-ok" />
                                已复制
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                复制
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>
                    <dd className="mt-1 break-all font-mono text-sm font-semibold text-ops-teal">
                      {cfg?.activeAddress
                        ? maskAddr
                          ? shortenHash(cfg.activeAddress, 8, 6)
                          : cfg.activeAddress
                        : "暂未设置（主网严禁填入测试钱包地址）"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">平台服务费率</dt>
                    <dd className="mt-1 font-mono text-terminal-text font-semibold">
                      {feePctLabel}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">更换地址缓冲期</dt>
                    <dd className="mt-1 text-terminal-text">{cfg?.graceDays ?? 60} 天</dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">配置校验指纹</dt>
                    <dd className="mt-1 flex items-center gap-2 font-mono text-terminal-muted">
                      <span>{cfg?.configDigest ? shortenHash(cfg.configDigest, 12, 6) : "—"}</span>
                      {cfg?.configDigest && (
                        <button
                          type="button"
                          onClick={() => handleCopyDigest(cfg.configDigest)}
                          className="inline-flex items-center gap-1 rounded border border-ops-border px-1.5 py-0.5 text-[10px] text-terminal-muted hover:text-ops-teal cursor-pointer"
                        >
                          {copiedDigest ? (
                            <>
                              <Check className="h-3 w-3 text-ops-ok" />
                              已复制
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" />
                              复制
                            </>
                          )}
                        </button>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-terminal-muted">最近更新时间</dt>
                    <dd className="mt-1 font-mono text-terminal-muted">
                      {cfg?.activatedAtMs ? formatTimestamp(cfg.activatedAtMs) : "—"}
                    </dd>
                  </div>
                  {cfg && cfg.previousAddresses.length > 0 && (
                    <div className="sm:col-span-2">
                      <dt className="text-[11px] text-terminal-muted">缓冲期内保留的旧收款地址</dt>
                      <dd className="mt-1 space-y-1 font-mono text-[11px] text-ops-p1">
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
                    修改收款地址或费率必须通过 5 步安全确认向导，并由管理员钱包签名授权。
                  </p>
                  <Button
                    variant={isMainnet ? "danger" : "primary"}
                    disabled={!canMutate}
                    onClick={() => setWizardOpen(true)}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    {canMutate
                      ? `修改${isMainnet ? "主网" : "测试网"}收款设置`
                      : "登录后可修改"}
                  </Button>
                </div>
              </div>
            </Card>

            <Card
              title="收款账户健康与用户授权率"
              action={
                cfg?.activeAddress ? (
                  <StatusBadge
                    tone={summary.builderAccountHealthy ? "online" : "offline"}
                    label={summary.builderAccountHealthy ? "体检通过" : "需要处理"}
                  />
                ) : (
                  <StatusBadge tone="pending" label="待设地址" />
                )
              }
              className="xl:col-span-2 border-ops-border bg-ops-panel"
            >
              <div className="space-y-3 text-xs">
                <dl className="space-y-2 rounded-lg border border-ops-border bg-ops-canvas p-3 text-[11px] ops-tabular">
                  <div className="flex justify-between gap-2">
                    <dt className="text-terminal-muted">收款账户净资产</dt>
                    <dd
                      className={`font-mono font-semibold ${
                        Number(summary.builderAccountValueUsdc) >= 100
                          ? "text-ops-ok"
                          : "text-ops-p1"
                      }`}
                    >
                      {summary.builderAccountValueUsdc} USDC（要求 ≥ 100）
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-terminal-muted">账户资金模式</dt>
                    <dd className="text-right text-terminal-text">
                      {formatAbstactionMode(summary.builderAbstraction)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-terminal-muted">已领取 / 待领取返佣</dt>
                    <dd className="font-mono text-terminal-text">
                      {summary.chainClaimedRewardsUsdc} / {summary.chainUnclaimedRewardsUsdc} USDC
                    </dd>
                  </div>
                </dl>

                {summary.reconcileError && (
                  <div className="rounded border border-ops-p0/35 bg-ops-p0/10 px-3 py-2 text-[11px] text-ops-p0">
                    链上核对失败：{summary.reconcileError}
                  </div>
                )}

                <ProgressTrack
                  label="当前收款地址用户授权覆盖率"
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

                <div className="grid grid-cols-3 gap-2 text-[11px] ops-tabular text-center">
                  <div className="rounded border border-ops-border bg-ops-canvas py-2">
                    <div className="text-terminal-muted">已授权新址</div>
                    <div className="mt-0.5 font-mono font-semibold text-ops-ok">
                      {summary.approvalApprovedCurrent}
                    </div>
                  </div>
                  <div className="rounded border border-ops-border bg-ops-canvas py-2">
                    <div className="text-terminal-muted">保留旧址</div>
                    <div className="mt-0.5 font-mono font-semibold text-ops-p1">
                      {summary.approvalApprovedLegacy}
                    </div>
                  </div>
                  <div className="rounded border border-ops-border bg-ops-canvas py-2">
                    <div className="text-terminal-muted">尚未授权</div>
                    <div className="mt-0.5 font-mono font-semibold text-ops-p0">
                      {summary.approvalUnapproved}
                    </div>
                  </div>
                </div>
              </div>
            </Card>
          </div>

          {summary.addressRewards.length > 0 && (
            <Card
              title="平台收款地址链上收益明细（全历史并表）"
              action={
                <span className="text-[11px] text-terminal-muted">
                  更换地址不丢弃任何历史收益 · 共 {summary.addressRewards.length} 个钱包
                </span>
              }
              className="border-ops-border bg-ops-panel"
            >
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs ops-tabular">
                  <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                    <tr>
                      <th className="py-2 pr-3 font-medium">收款钱包地址</th>
                      <th className="py-2 pr-3 font-medium">角色状态</th>
                      <th className="py-2 pr-3 font-medium text-right">累计链上返佣</th>
                      <th className="py-2 pr-3 font-medium text-right">已领取</th>
                      <th className="py-2 pr-3 font-medium text-right">待领取</th>
                      <th className="py-2 pr-3 font-medium text-right">链上权益</th>
                      <th className="py-2 font-medium">领取指引</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ops-border/60">
                    {summary.addressRewards.map((item) => {
                      const unclaimedNum = Number(item.unclaimedRewardsUsdc);
                      const hasUnclaimed = Number.isFinite(unclaimedNum) && unclaimedNum > 0;
                      const matchesAdmin =
                        Boolean(adminWallet) &&
                        adminWallet.toLowerCase() === item.address.toLowerCase();
                      return (
                        <tr key={item.address} className="hover:bg-ops-canvas/50">
                          <td className="py-2.5 pr-3">
                            <div className="flex items-center gap-2 font-mono text-[11px] text-terminal-text">
                              <span title={item.address}>
                                {maskAddr ? shortenHash(item.address, 8, 6) : item.address}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleCopyAddress(item.address)}
                                className="inline-flex items-center gap-0.5 rounded border border-ops-border px-1.5 py-0.5 text-[10px] text-terminal-muted hover:text-ops-teal cursor-pointer"
                              >
                                <Copy className="h-2.5 w-2.5" />
                                复制
                              </button>
                            </div>
                          </td>
                          <td className="py-2.5 pr-3">
                            <StatusBadge
                              tone={item.isActive ? "online" : "pending"}
                              label={item.isActive ? "当前收款中" : "历史归档钱包"}
                            />
                          </td>
                          <td className="py-2.5 pr-3 text-right font-mono font-semibold text-ops-teal">
                            {formatUsdcCompact(item.builderRewardsUsdc)} USDC
                          </td>
                          <td className="py-2.5 pr-3 text-right font-mono text-terminal-text">
                            {formatUsdcCompact(item.claimedRewardsUsdc)} USDC
                          </td>
                          <td
                            className={`py-2.5 pr-3 text-right font-mono font-semibold ${
                              hasUnclaimed ? "text-ops-p1" : "text-terminal-muted"
                            }`}
                          >
                            {formatUsdcCompact(item.unclaimedRewardsUsdc)} USDC
                          </td>
                          <td className="py-2.5 pr-3 text-right font-mono text-terminal-muted">
                            {formatUsdcCompact(item.accountValueUsdc)} USDC
                          </td>
                          <td className="py-2.5 text-[11px]">
                            {item.reconcileError ? (
                              <span className="text-ops-p0">核对失败</span>
                            ) : !hasUnclaimed ? (
                              <span className="text-terminal-muted">暂无待领收益</span>
                            ) : matchesAdmin ? (
                              <span className="text-ops-ok">当前钱包可领取</span>
                            ) : (
                              <span className="font-medium text-ops-p1">
                                需切换至该钱包领取
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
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
      activeAddress: activeAddress.trim(),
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
        throw new Error("未检测到浏览器钱包插件，请在下方粘贴管理员钱包签名。");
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
      setError("请提供有效的 0x 开头钱包签名");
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
      setError(err instanceof Error ? err.message : "提交设置变更失败");
    } finally {
      setSubmitting(false);
    }
  };

  const stepLabels = ["1. 填写设置", "2. 差异核对", "3. 地址复核", "4. 钱包签名", "5. 完成回执"];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="收款设置安全变更向导"
    >
      <div className="w-full max-w-2xl rounded-xl border border-ops-p0/45 bg-ops-panel shadow-2xl">
        <div className="flex items-center justify-between border-b border-ops-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-ops-p0" />
            <h3 className="text-sm font-semibold text-terminal-text">
              {network === "mainnet" ? "正式主网" : "测试网"}服务费收款安全变更向导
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

        <div className="flex items-center gap-1 overflow-x-auto border-b border-ops-border bg-ops-canvas px-5 py-2.5 text-[11px]">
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
                  开启{network === "mainnet" ? "正式主网" : "测试网"}平台服务费收取
                </span>
              </label>

              <div className="space-y-1">
                <label htmlFor="bf-addr-input" className="text-terminal-muted">
                  新收款钱包地址（开启收费时必填，严禁零地址/销毁地址/主测试网混用）
                </label>
                <input
                  id="bf-addr-input"
                  type="text"
                  value={activeAddress}
                  onChange={(e) => setActiveAddress(e.target.value)}
                  placeholder="0x..."
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                />
                {!addrCheck.valid && <p className="text-[11px] text-ops-p0">{addrCheck.error}</p>}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="bf-fee-input" className="text-terminal-muted">
                    费率数值（0~100，50 代表 0.050%）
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
                  {!feeValid && <p className="text-[11px] text-ops-p0">须为 0~100 的整数</p>}
                </div>
                <div className="space-y-1">
                  <label htmlFor="bf-grace-input" className="text-terminal-muted">
                    旧收款地址缓冲保留天数（默认 60）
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
                <span>立即停用旧收款地址（尚未重新授权的老用户新开仓将受阻）</span>
              </label>

              <div className="space-y-1">
                <label htmlFor="bf-reason-input" className="text-terminal-muted">
                  变更原因（必填，至少 10 个字，记入安全审计记录）
                </label>
                <textarea
                  id="bf-reason-input"
                  rows={2}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="例如：正式主网切换至财务冷钱包并已完成 100 USDC 净资产充值"
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                />
                {!reasonValid && reason.length > 0 && (
                  <p className="text-[11px] text-ops-p1">
                    当前 {reason.trim().length} 字，至少 10 字
                  </p>
                )}
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2 text-[11px]">
                <div className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-1">
                  <div className="text-terminal-muted">修改前</div>
                  <div>收费状态：{current?.enabled ? "已开启" : "未开启"}</div>
                  <div className="break-all font-mono">
                    收款地址：{current?.activeAddress || "未设置"}
                  </div>
                  <div>
                    费率：{current ? `${(current.feeTenthsBps / 1000).toFixed(3)}%` : "0.050%"}
                  </div>
                </div>
                <div className="rounded-lg border border-ops-teal/40 bg-ops-teal/5 p-3 space-y-1">
                  <div className="text-ops-teal font-semibold">修改后</div>
                  <div>收费状态：{enabled ? "已开启" : "未开启"}</div>
                  <div className="break-all font-mono text-ops-teal">
                    收款地址：{activeAddress.trim() || "未设置"}
                  </div>
                  <div>费率：{(feeNum / 1000).toFixed(3)}%</div>
                </div>
              </div>
              <div className="rounded-lg border border-ops-p1/40 bg-ops-p1/10 p-3 text-ops-p1 leading-relaxed">
                {forceRevokePrevious
                  ? "重要提醒：已勾选立即停用旧地址，尚未授权新地址的老用户新开仓将立即受阻（平仓、减仓与止损单绝不会受影响）。"
                  : `已启用平滑过渡：旧收款地址将继续保留 ${graceNum} 天供老用户逐步重新授权（平仓、减仓与止损单绝不会受影响）。`}
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              <p className="text-terminal-muted leading-relaxed">
                为防止误填导致资金损失，请完整粘贴下方确认内容，并等待冷静倒计时结束：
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
              <div className="text-[11px] ops-tabular text-terminal-muted">
                {cooldown > 0 ? `冷静倒计时：${cooldown} 秒…` : "倒计时已结束，可进入管理员签名确认。"}
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-3">
              <div className="rounded border border-ops-border bg-ops-canvas p-3">
                <div className="mb-1 text-[11px] text-terminal-muted">待管理员钱包确认的内容</div>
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
                  当前期望钱包：{adminWallet ? shortenHash(adminWallet, 8, 6) : "登录会话钱包"}
                </span>
              </div>
              <textarea
                rows={2}
                value={signature}
                onChange={(e) => setSignature(e.target.value)}
                placeholder="0x 开头的管理员钱包签名"
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text"
              />
            </div>
          )}

          {step === 5 && receipt && (
            <div className="space-y-3 rounded-lg border border-ops-ok/40 bg-ops-ok/10 p-4 text-xs">
              <div className="flex items-center gap-2 text-ops-ok font-semibold">
                <CheckCircle2 className="h-4 w-4" />
                收款设置已更新生效并写入安全审计
              </div>
              <div className="font-mono text-[11px]">
                配置校验指纹：{receipt.configDigest || "—"}
              </div>
              <div className="font-mono text-[11px]">
                审计记录编号：{receipt.auditEventId || "—"}
              </div>
              <div>
                安全提醒通知：{receipt.alertFired ? "已推送通知" : "未发送（可能未配置通知渠道）"}
              </div>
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
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  onClick={() => (step === 1 ? onClose() : setStep((step - 1) as 1 | 2 | 3 | 4))}
                >
                  {step === 1 ? "取消" : "上一步"}
                </Button>
                {step === 2 && (
                  <Button variant="ghost" onClick={onClose}>
                    取消
                  </Button>
                )}
              </div>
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
                  下一步：钱包签名
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              )}
              {step === 4 && (
                <Button
                  variant="danger"
                  disabled={submitting || !signature.trim()}
                  onClick={() => void handleSubmit()}
                >
                  {submitting ? "提交核验中…" : "确认提交变更"}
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
