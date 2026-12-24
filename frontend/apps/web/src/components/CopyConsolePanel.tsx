import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { AlertCircle, Eye, Pause, Play, ShieldAlert, Square, Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  formatPct,
  formatProfitFactor,
  formatSignedPct,
  formatSignedUsd,
  formatTimeShort,
  formatUsd,
  isFullEthAddress,
  riskPreferenceLabel,
  shortenAddress,
  slippageBandLabel,
  styleLabel,
} from "../lib/format.js";
import type {
  ActiveCopySubscription,
  CopyOperationRecord,
  CopySizingMode,
  DecisionDetailRecord,
  ExecutionNetwork,
  FundingAccountState,
  HlPortfolioState,
  HlPositionSnapshot,
  RiskPreference,
  SlippageLimitOption,
  WhaleCandidate,
} from "../types/terminal.js";

export interface CopyConsolePanelProps {
  readonly eligibleWhales: readonly WhaleCandidate[];
  readonly selectedAddresses: readonly string[];
  readonly activeSubscription: ActiveCopySubscription | null;
  readonly fundingAccount?: FundingAccountState | null;
  readonly primaryCopyAccount?: FundingAccountState | null;
  readonly portfolio?: HlPortfolioState | null;
  readonly network?: ExecutionNetwork;
  readonly isLiveSession?: boolean;
  readonly defaultExecutionNetwork?: string;
  readonly operations: readonly CopyOperationRecord[];
  readonly initialTargetAddress?: string;
  readonly initialSizingMode?: CopySizingMode;
  readonly onStartSubscription: (
    config: Omit<ActiveCopySubscription, "subscriptionId" | "status" | "createdAtMs">,
  ) => Promise<void>;
  readonly onPauseSubscription: () => Promise<void> | void;
  readonly onStopAndCloseAll: () => Promise<void>;
  readonly onViewDecision: (
    decision: DecisionDetailRecord | undefined,
    decisionId?: string,
  ) => void;
}

const SLIPPAGE_OPTIONS: readonly { bps: SlippageLimitOption; label: string; hint: string }[] = [
  { bps: 50, label: "<0.5%", hint: "50 bps · 稳健" },
  { bps: 100, label: "<1.0%", hint: "100 bps · 均衡" },
  { bps: 150, label: "<1.5%", hint: "150 bps · 进取" },
];

export function CopyConsolePanel({
  eligibleWhales,
  selectedAddresses,
  activeSubscription,
  fundingAccount = null,
  portfolio = null,
  network = "testnet",
  isLiveSession = false,
  defaultExecutionNetwork,
  operations,
  initialTargetAddress,
  initialSizingMode = "proportional",
  onStartSubscription,
  onPauseSubscription,
  onStopAndCloseAll,
  onViewDecision,
}: CopyConsolePanelProps) {
  const defaultTarget =
    initialTargetAddress ?? selectedAddresses[0] ?? eligibleWhales[0]?.address ?? "";

  const [targetAddress, setTargetAddress] = useState(defaultTarget);
  const [sizingMode, setSizingMode] = useState<CopySizingMode>(initialSizingMode);
  const [allocationUsd, setAllocationUsd] = useState(() =>
    fundingAccount && fundingAccount.availableUsdc >= 100
      ? String(Math.floor(fundingAccount.availableUsdc))
      : "1000",
  );
  const [fixedMarginUsdc, setFixedMarginUsdc] = useState("150");
  const [proportionalRatio, setProportionalRatio] = useState("1.0");
  const [decisionEnabled, setDecisionEnabled] = useState(true);
  const [riskPreference, setRiskPreference] = useState<RiskPreference>("balanced");
  const [maxOpenSlippageBps, setMaxOpenSlippageBps] = useState<SlippageLimitOption>(50);
  const [maxLeverage, setMaxLeverage] = useState("5");
  const [stopLossPct, setStopLossPct] = useState("3.5");
  const [takeProfitPct, setTakeProfitPct] = useState("15");
  const [dailyMaxLossPct, setDailyMaxLossPct] = useState("10");
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (isLiveSession) {
      setActionError(null);
    }
  }, [isLiveSession]);

  const lockedGroupDirection = useMemo<"forward" | "reverse" | null>(() => {
    for (const addr of selectedAddresses) {
      const hit = eligibleWhales.find((w) => w.address === addr);
      if (hit) {
        return hit.followDirection === "reverse" ? "reverse" : "forward";
      }
    }
    return null;
  }, [eligibleWhales, selectedAddresses]);

  const quickSwitchPool = useMemo(() => {
    const selectedSet = new Set(selectedAddresses);
    // 严格防混组：已选锦鲤或明灯后，下拉框仅允许切换同类地址，彻底杜绝混组与摘要冲突。
    const sameGroup = lockedGroupDirection
      ? eligibleWhales.filter((w) =>
          lockedGroupDirection === "reverse"
            ? w.followDirection === "reverse"
            : w.followDirection !== "reverse",
        )
      : eligibleWhales;
    const prioritized = sameGroup.filter((w) => selectedSet.has(w.address));
    const rest = sameGroup.filter((w) => !selectedSet.has(w.address));
    return [...prioritized, ...rest];
  }, [eligibleWhales, selectedAddresses, lockedGroupDirection]);

  const effectiveTarget = quickSwitchPool.some((w) => w.address === targetAddress)
    ? targetAddress
    : (quickSwitchPool[0]?.address ?? "");

  const currentTrader = quickSwitchPool.find((w) => w.address === effectiveTarget);
  const targetIsFullAddress = isFullEthAddress(effectiveTarget);

  const realizedPnlTotal = useMemo(
    () =>
      operations.reduce(
        (acc, op) => acc + (Number.isFinite(op.realizedPnlUsd) ? op.realizedPnlUsd : 0),
        0,
      ),
    [operations],
  );

  const combinedPositions = useMemo<
    readonly (HlPositionSnapshot & { ownerLabel: string })[]
  >(() => {
    const list: (HlPositionSnapshot & { ownerLabel: string })[] = [];
    for (const pos of portfolio?.walletHl?.positions ?? []) {
      list.push({ ...pos, ownerLabel: "我的主钱包" });
    }
    return list;
  }, [portfolio]);

  const totalAccountEquity =
    portfolio?.walletHl !== null && portfolio?.walletHl !== undefined
      ? portfolio.walletHl.totalUsdc
      : (fundingAccount?.availableUsdc ?? 0);

  const totalUnrealizedPnl = portfolio?.walletHl?.unrealizedPnl ?? 0;
  const totalMarginUsed = portfolio?.walletHl?.totalMarginUsed ?? 0;

  const handleStart = async () => {
    setActionError(null);
    if (!effectiveTarget) {
      setActionError("请先在锦鲤雷达选择至少 1 位合格目标。");
      return;
    }
    if (isLiveSession && !targetIsFullAddress) {
      setActionError("当前选中为脱敏地址，无法实盘下单，请等待登录后从完整列表中切换目标。");
      return;
    }
    const parsedAllocation = Number(allocationUsd);
    if (!Number.isFinite(parsedAllocation) || parsedAllocation <= 0) {
      setActionError("请填写大于 0 的跟单分配额度 (USDC)。");
      return;
    }
    if (sizingMode === "fixed_margin") {
      const fm = Number(fixedMarginUsdc);
      if (!Number.isFinite(fm) || fm < 10) {
        setActionError("单笔开仓保证金至少为 10 USDC。");
        return;
      }
    } else {
      const pr = Number(proportionalRatio);
      if (!Number.isFinite(pr) || pr < 0.05 || pr > 10) {
        setActionError("资金缩放倍数须在 0.05 ~ 10 之间。");
        return;
      }
    }
    const lev = Number(maxLeverage);
    if (!Number.isFinite(lev) || lev < 1 || lev > 50) {
      setActionError("最大杠杆须在 1 ~ 50 倍之间。");
      return;
    }
    const sl = Number(stopLossPct);
    if (!Number.isFinite(sl) || sl < 0.5 || sl > 50) {
      setActionError("止损比例须在 0.5% ~ 50% 之间。");
      return;
    }
    const tpRaw = takeProfitPct.trim();
    if (tpRaw !== "") {
      const tp = Number(tpRaw);
      if (!Number.isFinite(tp) || tp < 1 || tp > 500) {
        setActionError("止盈比例须留空或填写在 1% ~ 500% 之间。");
        return;
      }
    }
    const dml = Number(dailyMaxLossPct);
    if (!Number.isFinite(dml) || dml < 1 || dml > 100) {
      setActionError("单日熔断比例须在 1% ~ 100% 之间。");
      return;
    }
    const availableBalance =
      portfolio?.walletHl !== null && portfolio?.walletHl !== undefined
        ? portfolio.walletHl.totalUsdc
        : (fundingAccount?.availableUsdc ?? 0);
    if (isLiveSession && availableBalance <= 0) {
      setActionError(
        `当前 HL ${network.toUpperCase()} 主钱包余额为 0，请先存入至少 5 USDC 激活您的 Hyperliquid 账户后再开启跟单。`,
      );
      return;
    }
    if (isLiveSession && parsedAllocation > availableBalance) {
      setActionError(
        `分配额度 (${formatUsd(parsedAllocation)}) 超过主钱包可用余额 (${formatUsd(availableBalance)})。`,
      );
      return;
    }

    setSubmitting(true);
    try {
      await onStartSubscription({
        targetTraderAddress: effectiveTarget,
        followDirection: currentTrader?.followDirection === "reverse" ? "reverse" : "forward",
        allocationUsd: parsedAllocation,
        executionNetwork: defaultExecutionNetwork,
        sizingMode,
        ...(sizingMode === "fixed_margin"
          ? { fixedMarginUsdc: Math.max(10, Number(fixedMarginUsdc) || 100) }
          : { proportionalRatio: Math.max(0.1, Number(proportionalRatio) || 1) }),
        decisionEnabled,
        riskPreference,
        maxOpenSlippageBps,
        maxLeverage: Math.min(50, Math.max(1, Number(maxLeverage) || 5)),
        stopLossPct: Math.min(50, Math.max(0.5, Number(stopLossPct) || 3.5)),
        takeProfitPct: Math.min(500, Math.max(0, Number(takeProfitPct) || 15)),
        dailyMaxLossPct: Math.min(100, Math.max(1, Number(dailyMaxLossPct) || 10)),
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "启动智能跟单失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  };

  const handlePause = async () => {
    setActionError(null);
    setSubmitting(true);
    try {
      await onPauseSubscription();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "暂停跟单失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async () => {
    setActionError(null);
    setSubmitting(true);
    try {
      await onStopAndCloseAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "停止并平仓失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* 平台收益与实时持仓总览（复刻 0.0.1 CopyPage） */}
      <section className="space-y-3" data-testid="copy-pnl-overview">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-lg border border-[#1f2937] bg-[#11161f] p-3.5">
            <div className="text-[11px] text-[#8b98a8]">
              账户总资产权益 ({network.toUpperCase()})
            </div>
            <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-[#e6edf3]">
              {formatUsd(totalAccountEquity)}
            </div>
            <div className="mt-1 font-mono text-[10px] text-[#8b98a8]">
              纯非托管主账户直连 · 同币反向自动防撞拦截
            </div>
          </div>

          <div className="rounded-lg border border-[#1f2937] bg-[#11161f] p-3.5">
            <div className="text-[11px] text-[#8b98a8]">累计已实现盈亏</div>
            <div
              className={[
                "mt-1 font-mono text-xl font-semibold tabular-nums",
                realizedPnlTotal > 0
                  ? "text-[#10b981]"
                  : realizedPnlTotal < 0
                    ? "text-[#f43f5e]"
                    : "text-[#e6edf3]",
              ].join(" ")}
            >
              {formatSignedUsd(realizedPnlTotal)}
            </div>
            <div className="mt-1 font-mono text-[10px] text-[#8b98a8]">
              基于 {operations.length} 条历史操作汇总
            </div>
          </div>

          <div className="rounded-lg border border-[#1f2937] bg-[#11161f] p-3.5">
            <div className="text-[11px] text-[#8b98a8]">实时未实现盈亏</div>
            <div
              className={[
                "mt-1 font-mono text-xl font-semibold tabular-nums",
                totalUnrealizedPnl > 0
                  ? "text-[#10b981]"
                  : totalUnrealizedPnl < 0
                    ? "text-[#f43f5e]"
                    : "text-[#e6edf3]",
              ].join(" ")}
            >
              {formatSignedUsd(totalUnrealizedPnl)}
            </div>
            <div className="mt-1 font-mono text-[10px] text-[#8b98a8]">
              当前 {combinedPositions.length} 个永续持仓
            </div>
          </div>

          <div className="rounded-lg border border-[#1f2937] bg-[#11161f] p-3.5">
            <div className="text-[11px] text-[#8b98a8]">运行中订阅 / 已用保证金</div>
            <div className="mt-1 font-mono text-xl font-semibold tabular-nums text-[#2dd4bf]">
              {activeSubscription?.status === "active" ? "1 活跃" : "0 活跃"}
            </div>
            <div className="mt-1 font-mono text-[10px] tabular-nums text-[#8b98a8]">
              占用保证金 {formatUsd(totalMarginUsed)}
            </div>
          </div>
        </div>

        <Card
          title={`Hyperliquid ${network.toUpperCase()} 实时持仓明细`}
          className="!bg-[#11161f] !border-[#1f2937]"
          action={
            <span className="font-mono text-[11px] tabular-nums text-[#8b98a8]">
              共 {combinedPositions.length} 个持仓
            </span>
          }
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[#1f2937] text-[11px] font-medium text-[#8b98a8]">
                  <th className="py-2 px-2">归属账户</th>
                  <th className="py-2 px-2">币种</th>
                  <th className="py-2 px-2">方向</th>
                  <th className="py-2 px-2 text-right">持仓数量</th>
                  <th className="py-2 px-2 text-right">开仓均价</th>
                  <th className="py-2 px-2 text-right">名义价值</th>
                  <th className="py-2 px-2 text-right">未实现盈亏</th>
                  <th className="py-2 px-2 text-right">预估强平价</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/70">
                {combinedPositions.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-6 text-center text-[#8b98a8]">
                      当前网络（{network.toUpperCase()}）暂无活跃永续持仓。
                    </td>
                  </tr>
                ) : (
                  combinedPositions.map((pos) => (
                    <tr key={`${pos.ownerLabel}-${pos.coin}`} className="hover:bg-[#171e2b]">
                      <td className="py-2 px-2 text-[#8b98a8]">{pos.ownerLabel}</td>
                      <td className="py-2 px-2 font-mono font-semibold text-[#e6edf3]">
                        {pos.coin}
                      </td>
                      <td className="py-2 px-2">
                        <span
                          className={[
                            "rounded px-1.5 py-0.5 text-[10px] font-medium",
                            pos.side === "LONG"
                              ? "bg-[#10b981]/15 text-[#10b981]"
                              : "bg-[#f43f5e]/15 text-[#f43f5e]",
                          ].join(" ")}
                        >
                          {pos.side === "LONG" ? "多头" : "空头"}
                          {pos.leverage ? ` ${pos.leverage}x` : ""}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-[#e6edf3]">
                        {pos.size}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-[#e6edf3]">
                        {formatUsd(pos.entryPx)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-[#8b98a8]">
                        {formatUsd(pos.positionValue)}
                      </td>
                      <td
                        className={[
                          "py-2 px-2 text-right font-mono tabular-nums font-medium",
                          pos.unrealizedPnl > 0
                            ? "text-[#10b981]"
                            : pos.unrealizedPnl < 0
                              ? "text-[#f43f5e]"
                              : "text-[#8b98a8]",
                        ].join(" ")}
                      >
                        {formatSignedUsd(pos.unrealizedPnl)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-[#f59e0b]">
                        {pos.liquidationPx !== null ? formatUsd(pos.liquidationPx) : "--"}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </section>

      <div className="grid gap-4 lg:grid-cols-12">
        {/* 左侧参数控制台 */}
        <Card
          title="一键智能跟单控制台"
          className="lg:col-span-4 !bg-[#11161f] !border-[#1f2937]"
          action={
            <StatusBadge
              tone={
                activeSubscription?.status === "active"
                  ? "online"
                  : activeSubscription?.status === "paused"
                    ? "degraded"
                    : "pending"
              }
              label={
                activeSubscription?.status === "active"
                  ? "运行中"
                  : activeSubscription?.status === "paused"
                    ? "已暂停开仓"
                    : "待启动"
              }
            />
          }
        >
          <div className="space-y-4 text-xs">
            {/* 开始前快速切换跟随目标 */}
            <div className="space-y-1.5">
              <label htmlFor="copy-target-select" className="block text-[#8b98a8]">
                跟随目标锦鲤（开始前可秒切）
              </label>
              <select
                id="copy-target-select"
                value={effectiveTarget}
                onChange={(e) => setTargetAddress(e.target.value)}
                disabled={activeSubscription?.status === "active"}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 font-mono text-xs text-[#e6edf3] outline-none focus:border-[#2dd4bf] disabled:opacity-60"
              >
                {quickSwitchPool.length === 0 ? (
                  <option value="">暂无可选合格锦鲤</option>
                ) : (
                  quickSwitchPool.map((w) => (
                    <option key={w.address} value={w.address}>
                      {shortenAddress(w.address)} ·{" "}
                      {w.followDirection === "reverse" ? "明灯" : "锦鲤"} ·{" "}
                      {styleLabel(w.style)}
                      {selectedAddresses.includes(w.address) ? " [已选]" : ""}
                    </option>
                  ))
                )}
              </select>
              {selectedAddresses.length > 1 ? (
                <div className="flex flex-wrap gap-1 pt-1">
                  {selectedAddresses.map((addr) => (
                    <button
                      key={addr}
                      type="button"
                      disabled={activeSubscription?.status === "active"}
                      onClick={() => setTargetAddress(addr)}
                      className={[
                        "rounded border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer disabled:opacity-50",
                        effectiveTarget === addr
                          ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/15 text-[#2dd4bf]"
                          : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                      ].join(" ")}
                    >
                      {shortenAddress(addr)}
                    </button>
                  ))}
                </div>
              ) : null}
              {currentTrader ? (
                <div className="grid grid-cols-5 gap-1 rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono text-[10px] tabular-nums text-[#8b98a8]">
                  <span
                    className={
                      currentTrader.followDirection === "reverse"
                        ? "text-[#d8b4fe]"
                        : "text-[#34d399]"
                    }
                  >
                    {currentTrader.followDirection === "reverse" ? "明灯" : "锦鲤"}
                  </span>
                  <span>{styleLabel(currentTrader.style)}</span>
                  <span>胜率 {formatPct(currentTrader.winRate, true, 1)}</span>
                  <span>有限盈亏比 {formatProfitFactor(currentTrader.profitFactor)}</span>
                  <span
                    className={
                      currentTrader.returnRatio === null
                        ? "text-right text-[#8b98a8]"
                        : currentTrader.returnRatio >= 0
                          ? "text-right text-[#10b981]"
                          : "text-right text-[#f43f5e]"
                    }
                  >
                    {formatSignedPct(currentTrader.returnRatio, true, 1)}
                  </span>
                </div>
              ) : null}
              {isLiveSession && effectiveTarget && !targetIsFullAddress ? (
                <div className="text-[11px] text-[#f59e0b]">
                  提示：当前为脱敏地址，实盘下单需使用完整 40 位 hex 地址。
                </div>
              ) : null}
            </div>

            {/* 分配额度 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[#8b98a8]">
                <label htmlFor="copy-allocation-input">分配跟单额度 (USDC)</label>
                {fundingAccount ? (
                  <span className="font-mono text-[10px] tabular-nums">
                    可用{" "}
                    {formatUsd(
                      portfolio?.fundingHl !== null && portfolio?.fundingHl !== undefined
                        ? portfolio.fundingHl.totalUsdc
                        : fundingAccount.availableUsdc,
                    )}
                  </span>
                ) : null}
              </div>
              <input
                id="copy-allocation-input"
                type="number"
                min="10"
                step="50"
                value={allocationUsd}
                onChange={(e) => {
                  setAllocationUsd(e.target.value);
                  setActionError(null);
                }}
                disabled={activeSubscription?.status === "active"}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 font-mono text-xs tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf] disabled:opacity-60"
              />
              {isLiveSession &&
              Number.isFinite(Number(allocationUsd)) &&
              Number(allocationUsd) > totalAccountEquity ? (
                <p className="text-[11px] text-[#f59e0b]">
                  提醒：当前输入额度大于账户可用余额（{formatUsd(totalAccountEquity)}），建议调低额度或先补充余额。
                </p>
              ) : null}
            </div>

            {/* 仓位模式 */}
            <div className="space-y-1.5">
              <span className="block text-[#8b98a8]">仓位模式</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-testid="sizing-mode-proportional"
                  onClick={() => setSizingMode("proportional")}
                  className={[
                    "rounded border px-3 py-2 text-center font-medium transition-colors cursor-pointer",
                    sizingMode === "proportional"
                      ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                      : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                  ].join(" ")}
                >
                  按比例跟随
                </button>
                <button
                  type="button"
                  data-testid="sizing-mode-fixed"
                  onClick={() => setSizingMode("fixed_margin")}
                  className={[
                    "rounded border px-3 py-2 text-center font-medium transition-colors cursor-pointer",
                    sizingMode === "fixed_margin"
                      ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                      : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                  ].join(" ")}
                >
                  固定保证金
                </button>
              </div>
            </div>

            {/* 条件渲染：仅固定保证金模式显示「单笔开仓保证金」输入框 */}
            {sizingMode === "fixed_margin" ? (
              <div className="space-y-1.5" data-testid="fixed-margin-field">
                <label htmlFor="fixed-margin-input" className="block text-[#8b98a8]">
                  单笔开仓保证金 (USDC)
                </label>
                <input
                  id="fixed-margin-input"
                  type="number"
                  min="10"
                  step="10"
                  value={fixedMarginUsdc}
                  onChange={(e) => {
                    setFixedMarginUsdc(e.target.value);
                    setActionError(null);
                  }}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 font-mono text-xs tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </div>
            ) : (
              <div className="space-y-1.5" data-testid="proportional-ratio-field">
                <label htmlFor="proportional-ratio-input" className="block text-[#8b98a8]">
                  资金缩放倍数（自动按账户净值比例同步）
                </label>
                <input
                  id="proportional-ratio-input"
                  type="number"
                  min="0.1"
                  max="5"
                  step="0.1"
                  value={proportionalRatio}
                  onChange={(e) => {
                    setProportionalRatio(e.target.value);
                    setActionError(null);
                  }}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 font-mono text-xs tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </div>
            )}

            {/* 启用快速决策模型开关 */}
            <div className="flex items-center justify-between rounded border border-[#1f2937] bg-[#0b0e14] px-3 py-2.5">
              <div>
                <div className="font-medium text-[#e6edf3]">启用快速决策模型</div>
                <div className="mt-0.5 text-[11px] text-[#8b98a8]">
                  开仓前评估动量与盘口深度，动态定档滑点
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={decisionEnabled}
                aria-label="启用快速决策模型"
                onClick={() => setDecisionEnabled((prev) => !prev)}
                className={[
                  "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer",
                  decisionEnabled
                    ? "border-[#2dd4bf] bg-[#2dd4bf]/25"
                    : "border-[#2f3d52] bg-[#161e2b]",
                ].join(" ")}
              >
                <span
                  className={[
                    "inline-block h-3.5 w-3.5 transform rounded-full transition-transform",
                    decisionEnabled ? "translate-x-4 bg-[#2dd4bf]" : "translate-x-0.5 bg-[#8b98a8]",
                  ].join(" ")}
                />
              </button>
            </div>

            {/* 风险偏好（关闭快速决策模型时灰化禁用） */}
            <div className={decisionEnabled ? "space-y-1.5" : "space-y-1.5 opacity-45"}>
              <span className="block text-[#8b98a8]">
                风险偏好{decisionEnabled ? "" : "（开启快速决策模型后生效）"}
              </span>
              <div className="grid grid-cols-3 gap-1.5">
                {(["conservative", "balanced", "aggressive"] as const).map((pref) => (
                  <button
                    key={pref}
                    type="button"
                    disabled={!decisionEnabled}
                    onClick={() => setRiskPreference(pref)}
                    className={[
                      "rounded border py-1.5 text-center transition-colors cursor-pointer disabled:cursor-not-allowed disabled:hover:text-[#8b98a8]",
                      riskPreference === pref
                        ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                        : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                    ].join(" ")}
                  >
                    {riskPreferenceLabel(pref)}
                  </button>
                ))}
              </div>
            </div>

            {/* 追价容忍上限（关闭快速决策模型时灰化禁用） */}
            <div className={decisionEnabled ? "space-y-1.5" : "space-y-1.5 opacity-45"}>
              <span className="block text-[#8b98a8]">追价容忍上限</span>
              <div className="grid grid-cols-3 gap-1.5">
                {SLIPPAGE_OPTIONS.map((opt) => (
                  <button
                    key={opt.bps}
                    type="button"
                    disabled={!decisionEnabled}
                    onClick={() => setMaxOpenSlippageBps(opt.bps)}
                    className={[
                      "rounded border px-2 py-1.5 text-center transition-colors cursor-pointer disabled:cursor-not-allowed disabled:hover:text-[#8b98a8]",
                      maxOpenSlippageBps === opt.bps
                        ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                        : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                    ].join(" ")}
                  >
                    <div className="font-mono font-medium tabular-nums">{opt.label}</div>
                    <div className="text-[10px] opacity-80">{opt.hint}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* 杠杆、止损、止盈与单日熔断 */}
            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1">
                <span className="block text-[#8b98a8]">最大杠杆 (x)</span>
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={maxLeverage}
                  onChange={(e) => {
                    setMaxLeverage(e.target.value);
                    setActionError(null);
                  }}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[#8b98a8]">止损比例 (%)</span>
                <input
                  type="number"
                  min="0.5"
                  max="50"
                  step="0.5"
                  value={stopLossPct}
                  onChange={(e) => {
                    setStopLossPct(e.target.value);
                    setActionError(null);
                  }}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[#8b98a8]">止盈比例 (%)</span>
                <input
                  type="number"
                  min="1"
                  max="500"
                  step="1"
                  value={takeProfitPct}
                  onChange={(e) => {
                    setTakeProfitPct(e.target.value);
                    setActionError(null);
                  }}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </label>
              <label className="space-y-1">
                <span className="block text-[#8b98a8]">单日熔断 (%)</span>
                <input
                  type="number"
                  min="1"
                  max="100"
                  step="1"
                  value={dailyMaxLossPct}
                  onChange={(e) => {
                    setDailyMaxLossPct(e.target.value);
                    setActionError(null);
                  }}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </label>
            </div>

            {actionError ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-2.5 py-2 text-[11px] text-[#f43f5e]"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{actionError}</span>
              </div>
            ) : null}

            {currentTrader?.followDirection === "reverse" ? (
              <div className="rounded border border-[#a855f7]/35 bg-[#a855f7]/10 px-2.5 py-1.5 text-[11px] text-[#d8b4fe]">
                当前目标为明灯：跟单时将自动<strong>反向操作</strong>，不可与锦鲤混组。
              </div>
            ) : null}

            {activeSubscription?.status === "active" &&
            currentTrader &&
            (activeSubscription.followDirection ?? "forward") !==
              (currentTrader.followDirection === "reverse" ? "reverse" : "forward") ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-2.5 py-2 text-[11px] text-[#f43f5e]"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>当前已有异向活跃订阅，锦鲤与明灯不可混组；请先停止现有订阅后再切换。</span>
              </div>
            ) : null}

            {/* 动作按钮 */}
            <div className="space-y-2 pt-1">
              {activeSubscription?.status === "active" ? (
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    variant="secondary"
                    className="justify-center py-2 text-xs"
                    disabled={submitting}
                    onClick={() => void handlePause()}
                  >
                    <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    暂停开仓
                  </Button>
                  <Button
                    variant="danger"
                    className="justify-center py-2 text-xs"
                    disabled={submitting}
                    onClick={() => void handleStop()}
                  >
                    <Square className="h-3.5 w-3.5" aria-hidden="true" />
                    一键停止平仓
                  </Button>
                </div>
              ) : (
                <Button
                  variant="primary"
                  className="w-full justify-center py-2.5 text-xs font-semibold"
                  disabled={submitting || !effectiveTarget}
                  onClick={() => void handleStart()}
                >
                  {activeSubscription?.status === "paused" ? (
                    <>
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      {submitting ? "正在发起新订阅..." : "按当前参数重启跟单"}
                    </>
                  ) : (
                    <>
                      <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                      {submitting
                        ? "正在启动跟单..."
                        : currentTrader?.followDirection === "reverse"
                          ? "启动明灯跟单（自动反向）"
                          : "一键启动锦鲤跟单"}
                    </>
                  )}
                </Button>
              )}

              <div className="flex items-start gap-1.5 rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 text-[11px] text-[#8b98a8]">
                <ShieldAlert
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#f59e0b]"
                  aria-hidden="true"
                />
                <span>
                  暂停仅阻断新开仓，已有持仓的平仓与减风险快轨始终保持在线。当前执行网络：HL{" "}
                  {network.toUpperCase()}。
                </span>
              </div>
            </div>
          </div>
        </Card>

        {/* 右侧实时操作记录列表 */}
        <Card
          title="历史跟单操作与盈亏记录"
          className="lg:col-span-8 !bg-[#11161f] !border-[#1f2937]"
          action={
            <span className="font-mono text-[11px] tabular-nums text-[#8b98a8]">
              共 {operations.length} 条记录
            </span>
          }
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[740px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[#1f2937] text-[11px] font-medium text-[#8b98a8]">
                  <th className="py-2.5 px-2">时间</th>
                  <th className="py-2.5 px-2">账户 / 锦鲤</th>
                  <th className="py-2.5 px-2">标的 / 方向</th>
                  <th className="py-2.5 px-2 text-right">成交价</th>
                  <th className="py-2.5 px-2 text-right">名义额</th>
                  <th className="py-2.5 px-2">模型档位 / 耗时</th>
                  <th className="py-2.5 px-2 text-right">滑点</th>
                  <th className="py-2.5 px-2 text-right">已实现盈亏</th>
                  <th className="py-2.5 px-2 text-right">决策</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/70">
                {operations.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-12 text-center text-[#8b98a8]">
                      暂无跟单操作记录。启动智能跟单并产生信号成交后将实时展示于此。
                    </td>
                  </tr>
                ) : (
                  operations.map((op) => (
                    <tr key={op.id} className="hover:bg-[#171e2b]">
                      <td className="py-2.5 px-2 font-mono tabular-nums text-[#8b98a8]">
                        {formatTimeShort(op.executedAtMs)}
                      </td>
                      <td className="py-2.5 px-2 font-mono text-[#e6edf3]">
                        {shortenAddress(op.traderAddress)}
                      </td>
                      <td className="py-2.5 px-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono font-semibold text-[#e6edf3]">{op.coin}</span>
                          <span
                            className={[
                              "rounded px-1.5 py-0.5 text-[10px] font-medium",
                              op.side === "BUY"
                                ? "bg-[#10b981]/15 text-[#10b981]"
                                : "bg-[#f43f5e]/15 text-[#f43f5e]",
                            ].join(" ")}
                          >
                            {op.side === "BUY" ? "买入" : "卖出"} · {op.leg}
                          </span>
                        </div>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#e6edf3]">
                        {formatUsd(op.price)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#8b98a8]">
                        {formatUsd(op.notionalUsd, 0)}
                      </td>
                      <td className="py-2.5 px-2">
                        {op.decision ? (
                          <>
                            <div className="font-mono text-[11px] text-[#e6edf3]">
                              {op.status === "skipped" ? (
                                <span className="text-[#f59e0b]">模型跳过 (reject)</span>
                              ) : (
                                slippageBandLabel(op.decision.slippageBand)
                              )}
                            </div>
                            <div className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
                              {op.decision.cacheHit ? "HIT" : "MISS"} ·{" "}
                              {op.decision.latencyMs !== null ? `${op.decision.latencyMs}ms` : "--"}
                            </div>
                          </>
                        ) : (
                          <span className="text-[#8b98a8]">
                            {op.decisionId ? "可查详情" : "--"}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#8b98a8]">
                        {op.status === "skipped" ? "--" : `${op.slippageBps} bps`}
                      </td>
                      <td
                        className={[
                          "py-2.5 px-2 text-right font-mono tabular-nums font-medium",
                          op.realizedPnlUsd > 0
                            ? "text-[#10b981]"
                            : op.realizedPnlUsd < 0
                              ? "text-[#f43f5e]"
                              : "text-[#8b98a8]",
                        ].join(" ")}
                      >
                        {op.status === "skipped" ? "已规避" : formatSignedUsd(op.realizedPnlUsd)}
                      </td>
                      <td className="py-2.5 px-2 text-right">
                        <Button
                          variant="secondary"
                          className="px-2 py-1 text-[11px]"
                          disabled={!op.decision && !op.decisionId}
                          onClick={() => onViewDecision(op.decision, op.decisionId)}
                        >
                          <Eye className="h-3 w-3" aria-hidden="true" />
                          查看详情
                        </Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </div>
  );
}
