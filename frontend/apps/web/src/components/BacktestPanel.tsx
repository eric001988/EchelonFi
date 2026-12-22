import { Button, Card, EquityCompareChart, StatusBadge } from "@echelonfi/ui";
import {
  AlertCircle,
  Ban,
  Eye,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Trash2,
  TrendingUp,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatDateTimeShort,
  formatPct,
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  riskPreferenceLabel,
  shortenAddress,
  slippageBandLabel,
} from "../lib/format.js";
import type {
  BacktestComparisonSummary,
  BacktestJobView,
  BacktestRunStatus,
  BacktestStagePreset,
  BacktestStartParams,
  BacktestTradeRecord,
  CopySizingMode,
  DecisionDetailRecord,
  ExecutionNetwork,
  RiskPreference,
  SlippageLimitOption,
  TradeMarkerPoint,
  WhaleCandidate,
} from "../types/terminal.js";
import { KlineChart } from "./KlineChart.js";

export interface BacktestPanelProps {
  readonly eligibleWhales: readonly WhaleCandidate[];
  readonly selectedAddresses: readonly string[];
  readonly maxTraders?: number;
  readonly network?: ExecutionNetwork;
  readonly isLoggedIn?: boolean;
  readonly onRequireLogin?: () => void;
  readonly onUpdateTraders: (addresses: readonly string[]) => void;
  readonly onStartRemoteJob?: (params: BacktestStartParams) => Promise<string>;
  readonly onPollRemoteJob?: (
    jobId: string,
    initialEquityUsd: number,
  ) => Promise<{ job: BacktestJobView; trades: readonly BacktestTradeRecord[] }>;
  readonly onControlRemoteJob?: (
    jobId: string,
    action: "pause" | "resume" | "cancel",
  ) => Promise<void>;
  readonly onViewDecision: (decision: DecisionDetailRecord) => void;
}

const STAGE_OPTIONS: readonly { id: BacktestStagePreset; label: string }[] = [
  { id: "7d", label: "最近 7 天" },
  { id: "1m", label: "最近 1 个月" },
  { id: "3m", label: "最近 3 个月" },
  { id: "6m", label: "最近 6 个月" },
  { id: "custom", label: "自定义" },
];

function computeSummary(
  trades: readonly BacktestTradeRecord[],
  initialEquity: number,
): BacktestComparisonSummary {
  let blindEquity = initialEquity;
  let modelEquity = initialEquity;
  let blindPeak = initialEquity;
  let modelPeak = initialEquity;
  let blindMaxDd = 0;
  let modelMaxDd = 0;
  let blindWins = 0;
  let modelWins = 0;
  let modelExecuted = 0;

  for (const t of trades) {
    blindEquity = t.equityBlindUsd;
    modelEquity = t.equityModelUsd;
    if (blindEquity > blindPeak) blindPeak = blindEquity;
    if (modelEquity > modelPeak) modelPeak = modelEquity;
    const ddBlind = blindPeak > 0 ? ((blindPeak - blindEquity) / blindPeak) * 100 : 0;
    const ddModel = modelPeak > 0 ? ((modelPeak - modelEquity) / modelPeak) * 100 : 0;
    if (ddBlind > blindMaxDd) blindMaxDd = ddBlind;
    if (ddModel > modelMaxDd) modelMaxDd = ddModel;
    if (t.pnlWithoutModelUsd > 0) blindWins += 1;
    if (t.action === "follow") {
      modelExecuted += 1;
      if (t.pnlWithModelUsd > 0) modelWins += 1;
    }
  }

  const blindReturnPct =
    initialEquity > 0 ? ((blindEquity - initialEquity) / initialEquity) * 100 : 0;
  const modelReturnPct =
    initialEquity > 0 ? ((modelEquity - initialEquity) / initialEquity) * 100 : 0;

  return {
    blindFollow: {
      finalEquityUsd: blindEquity,
      returnPct: blindReturnPct,
      maxDrawdownPct: blindMaxDd,
      winRatePct: trades.length > 0 ? (blindWins / trades.length) * 100 : 0,
      tradeCount: trades.length,
    },
    withDecisionModel: {
      finalEquityUsd: modelEquity,
      returnPct: modelReturnPct,
      maxDrawdownPct: modelMaxDd,
      winRatePct: modelExecuted > 0 ? (modelWins / modelExecuted) * 100 : 0,
      tradeCount: modelExecuted,
    },
    alphaPct: modelReturnPct - blindReturnPct,
  };
}

export function BacktestPanel({
  eligibleWhales,
  selectedAddresses,
  maxTraders = 8,
  network = "mainnet",
  isLoggedIn = false,
  onRequireLogin,
  onUpdateTraders,
  onStartRemoteJob,
  onPollRemoteJob,
  onControlRemoteJob,
  onViewDecision,
}: BacktestPanelProps) {
  const [stage, setStage] = useState<BacktestStagePreset>("1m");
  const [customStart, setCustomStart] = useState("2026-10-01");
  const [customEnd, setCustomEnd] = useState("2026-12-21");
  const [initialEquityInput, setInitialEquityInput] = useState("10000");
  const [sizingMode, setSizingMode] = useState<CopySizingMode>("fixed_margin");
  const [fixedMarginInput, setFixedMarginInput] = useState("500");
  const [proportionalRatioInput, setProportionalRatioInput] = useState("1.0");
  const [leverageInput, setLeverageInput] = useState("5");
  const [stopLossInput, setStopLossInput] = useState("6");
  const [riskPreference, setRiskPreference] = useState<RiskPreference>("balanced");
  const [slippageBps, setSlippageBps] = useState<SlippageLimitOption>(50);
  const [decisionEnabled, setDecisionEnabled] = useState(true);
  const [discardDecisionModel, setDiscardDecisionModel] = useState(false);
  const [addCandidate, setAddCandidate] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // 严格禁止进入页面自动开跑！初始状态固定为 idle。
  const [runStatus, setRunStatus] = useState<BacktestRunStatus>("idle");
  const [remoteJobId, setRemoteJobId] = useState<string | null>(null);
  const [remoteProgressPct, setRemoteProgressPct] = useState(0);
  const [appliedRangeLabel, setAppliedRangeLabel] = useState<string>("");
  const [trades, setTrades] = useState<readonly BacktestTradeRecord[]>([]);
  const timerRef = useRef<ReturnType<typeof globalThis.setInterval> | null>(null);

  const activeTraders = useMemo(() => {
    if (selectedAddresses.length > 0) {
      return selectedAddresses.slice(0, maxTraders);
    }
    return eligibleWhales.slice(0, 2).map((w) => w.address);
  }, [selectedAddresses, eligibleWhales, maxTraders]);

  const initialEquity = Math.max(100, Number(initialEquityInput) || 10000);
  const summary = useMemo(() => computeSummary(trades, initialEquity), [trades, initialEquity]);

  const baselinePoints = useMemo(
    () => trades.map((t) => ({ time: t.timestampSec, value: t.equityBlindUsd })),
    [trades],
  );
  const modelPoints = useMemo(
    () => trades.map((t) => ({ time: t.timestampSec, value: t.equityModelUsd })),
    [trades],
  );

  const progressPct = runStatus === "completed" ? 100 : Math.round(remoteProgressPct);

  const markers = useMemo<readonly TradeMarkerPoint[]>(
    () =>
      trades.map((t) => ({
        time: t.timestampSec,
        side: t.side,
        label:
          t.action === "skip" && decisionEnabled && !discardDecisionModel
            ? "跳过"
            : t.side === "BUY"
              ? "买"
              : "卖",
        skipped: t.action === "skip" && decisionEnabled && !discardDecisionModel,
      })),
    [trades, decisionEnabled, discardDecisionModel],
  );

  const stopTimer = () => {
    if (timerRef.current !== null) {
      globalThis.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        globalThis.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const beginRemotePolling = (jobId: string, equity: number) => {
    if (!onPollRemoteJob) {
      return;
    }
    stopTimer();
    const pollOnce = async () => {
      try {
        const res = await onPollRemoteJob(jobId, equity);
        setRemoteProgressPct(res.job.progressPct);
        setTrades(res.trades);
        setRunStatus(res.job.status);
        if (res.job.errorMessage) {
          setErrorMessage(res.job.errorMessage);
        }
        if (
          res.job.status === "completed" ||
          res.job.status === "cancelled" ||
          res.job.status === "failed"
        ) {
          stopTimer();
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "轮询回测进度失败");
        stopTimer();
      }
    };
    void pollOnce();
    timerRef.current = globalThis.setInterval(() => {
      void pollOnce();
    }, 2000);
  };

  const handleStartBacktest = async () => {
    setErrorMessage(null);
    if (!isLoggedIn || !onStartRemoteJob) {
      setErrorMessage("历史回测需基于后端真实历史数据运行，请先连接钱包完成 SIWE 登录。");
      return;
    }
    if (activeTraders.length === 0) {
      setErrorMessage("请至少添加 1 位完整地址的锦鲤后发起回测。");
      return;
    }

    setTrades([]);
    setRemoteProgressPct(0);
    setRunStatus("running");
    setAppliedRangeLabel(
      stage === "custom"
        ? `${customStart} ~ ${customEnd}`
        : (STAGE_OPTIONS.find((opt) => opt.id === stage)?.label ?? stage),
    );

    try {
      const jobId = await onStartRemoteJob({
        traders: activeTraders,
        network,
        stage,
        customStart: stage === "custom" ? customStart : undefined,
        customEnd: stage === "custom" ? customEnd : undefined,
        datasetSplit: "validation",
        initialEquityUsd: initialEquity,
        decisionEnabled,
        sizingMode,
        fixedMarginUsdc:
          sizingMode === "fixed_margin"
            ? Math.max(10, Number(fixedMarginInput) || Math.round(initialEquity * 0.05))
            : undefined,
        proportionalRatio:
          sizingMode === "proportional"
            ? Math.max(0.1, Number(proportionalRatioInput) || 1)
            : undefined,
        leverage: Math.min(50, Math.max(1, Number(leverageInput) || 5)),
        riskPreference,
        slippageBps,
        stopLossPct: Math.min(99, Math.max(0.5, Number(stopLossInput) || 6)),
      });
      setRemoteJobId(jobId);
      beginRemotePolling(jobId, initialEquity);
    } catch (err) {
      setRunStatus("failed");
      setErrorMessage(err instanceof Error ? err.message : "启动远端回测任务失败");
    }
  };

  const handlePause = async () => {
    setErrorMessage(null);
    stopTimer();
    try {
      if (remoteJobId && onControlRemoteJob) {
        await onControlRemoteJob(remoteJobId, "pause");
      }
      setRunStatus("paused");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "暂停回测失败");
    }
  };

  const handleResume = async () => {
    setErrorMessage(null);
    try {
      if (remoteJobId && onControlRemoteJob) {
        await onControlRemoteJob(remoteJobId, "resume");
        setRunStatus("running");
        beginRemotePolling(remoteJobId, initialEquity);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "恢复回测失败");
    }
  };

  const handleCancel = async () => {
    setErrorMessage(null);
    stopTimer();
    try {
      if (remoteJobId && onControlRemoteJob) {
        await onControlRemoteJob(remoteJobId, "cancel");
      }
      setRunStatus("cancelled");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "取消回测失败");
    }
  };

  const handleAddTrader = () => {
    if (
      !addCandidate ||
      activeTraders.includes(addCandidate) ||
      activeTraders.length >= maxTraders
    ) {
      return;
    }
    onUpdateTraders([...activeTraders, addCandidate]);
    setAddCandidate("");
  };

  const handleRemoveTrader = (addr: string) => {
    onUpdateTraders(activeTraders.filter((item) => item !== addr));
  };

  const availableToAdd = eligibleWhales.filter((w) => !activeTraders.includes(w.address));

  const statusBadgeTone =
    runStatus === "running" || runStatus === "completed"
      ? "online"
      : runStatus === "paused"
        ? "degraded"
        : runStatus === "cancelled" || runStatus === "failed"
          ? "offline"
          : "pending";

  const statusBadgeLabel =
    runStatus === "running"
      ? "回测运行中"
      : runStatus === "paused"
        ? "已暂停"
        : runStatus === "cancelled"
          ? "已取消"
          : runStatus === "failed"
            ? "执行失败"
            : runStatus === "completed"
              ? "已完成"
              : "待手动启动";

  const effectiveUseModel = decisionEnabled && !discardDecisionModel;

  return (
    <div className="space-y-4">
      {/* 配置与运行控制 */}
      <Card
        title="多锦鲤组合历史回测配置"
        className="!bg-[#11161f] !border-[#1f2937]"
        action={
          <div className="flex items-center gap-2">
            <StatusBadge tone={statusBadgeTone} label={statusBadgeLabel} />
            <span className="font-mono text-[11px] tabular-nums text-[#8b98a8]">
              进度 {progressPct}%
            </span>
          </div>
        }
      >
        <div className="space-y-4 text-xs">
          {/* 锦鲤组合管理 */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[#8b98a8]">
                回测锦鲤组合（{activeTraders.length}/{maxTraders} 位 · 网络 HL{" "}
                {network.toUpperCase()}）
              </span>
              <div className="flex items-center gap-2">
                <select
                  value={addCandidate}
                  onChange={(e) => setAddCandidate(e.target.value)}
                  disabled={activeTraders.length >= maxTraders}
                  className="rounded border border-[#1f2937] bg-[#0b0e14] px-2 py-1 font-mono text-xs text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                >
                  <option value="">添加锦鲤...</option>
                  {availableToAdd.map((w) => (
                    <option key={w.address} value={w.address}>
                      {shortenAddress(w.address)} ({w.tier} ·{" "}
                      {w.copyabilityScore !== null ? w.copyabilityScore.toFixed(1) : "--"})
                    </option>
                  ))}
                </select>
                <Button
                  variant="secondary"
                  className="px-2.5 py-1 text-xs"
                  disabled={!addCandidate || activeTraders.length >= maxTraders}
                  onClick={handleAddTrader}
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  添加
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {activeTraders.map((addr) => (
                <span
                  key={addr}
                  className="inline-flex items-center gap-1.5 rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1 font-mono text-[11px] text-[#e6edf3]"
                >
                  {shortenAddress(addr)}
                  <button
                    type="button"
                    onClick={() => handleRemoveTrader(addr)}
                    aria-label={`移除锦鲤 ${shortenAddress(addr)}`}
                    className="text-[#8b98a8] hover:text-[#f43f5e] cursor-pointer"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>

          {/* 第一行参数：时间窗 / 模拟本金 / 仓位模式 / 金额或比例 */}
          <div className="grid gap-3 md:grid-cols-12 md:items-end">
            <div className="md:col-span-5 space-y-1.5">
              <span className="block text-[#8b98a8]">历史阶段</span>
              <div className="flex flex-wrap gap-1.5">
                {STAGE_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setStage(opt.id)}
                    className={[
                      "rounded border px-2 py-1.5 transition-colors cursor-pointer",
                      stage === opt.id
                        ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                        : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                    ].join(" ")}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="md:col-span-2 space-y-1.5">
              <span className="block text-[#8b98a8]">模拟本金 (USDC)</span>
              <input
                type="number"
                min="100"
                step="1000"
                value={initialEquityInput}
                onChange={(e) => setInitialEquityInput(e.target.value)}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
              />
            </label>

            <div className="md:col-span-3 space-y-1.5">
              <span className="block text-[#8b98a8]">仓位模式</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setSizingMode("proportional")}
                  className={[
                    "rounded border py-1.5 text-center transition-colors cursor-pointer",
                    sizingMode === "proportional"
                      ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                      : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                  ].join(" ")}
                >
                  按比例跟随
                </button>
                <button
                  type="button"
                  onClick={() => setSizingMode("fixed_margin")}
                  className={[
                    "rounded border py-1.5 text-center transition-colors cursor-pointer",
                    sizingMode === "fixed_margin"
                      ? "border-[#2dd4bf]/50 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                      : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                  ].join(" ")}
                >
                  固定保证金
                </button>
              </div>
            </div>

            {sizingMode === "fixed_margin" ? (
              <label className="md:col-span-2 space-y-1.5">
                <span className="block text-[#8b98a8]">单笔保证金 (USDC)</span>
                <input
                  type="number"
                  min="10"
                  step="50"
                  value={fixedMarginInput}
                  onChange={(e) => setFixedMarginInput(e.target.value)}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </label>
            ) : (
              <label className="md:col-span-2 space-y-1.5">
                <span className="block text-[#8b98a8]">跟随比例系数</span>
                <input
                  type="number"
                  min="0.1"
                  max="5"
                  step="0.1"
                  value={proportionalRatioInput}
                  onChange={(e) => setProportionalRatioInput(e.target.value)}
                  className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
                />
              </label>
            )}
          </div>

          {/* 第二行参数：杠杆 / 止损 / 风险偏好 / 滑点档 / 模型开关 / 启动 */}
          <div className="grid gap-3 md:grid-cols-12 md:items-end">
            <label className="md:col-span-1 space-y-1.5">
              <span className="block text-[#8b98a8]">杠杆 (x)</span>
              <input
                type="number"
                min="1"
                max="50"
                value={leverageInput}
                onChange={(e) => setLeverageInput(e.target.value)}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
              />
            </label>

            <label className="md:col-span-1 space-y-1.5">
              <span className="block text-[#8b98a8]">止损 (%)</span>
              <input
                type="number"
                min="0.5"
                max="50"
                step="0.5"
                value={stopLossInput}
                onChange={(e) => setStopLossInput(e.target.value)}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
              />
            </label>

            <label className="md:col-span-2 space-y-1.5">
              <span className="block text-[#8b98a8]">风险偏好</span>
              <select
                value={riskPreference}
                onChange={(e) => setRiskPreference(e.target.value as RiskPreference)}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2 py-1.5 text-xs text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
              >
                {(["conservative", "balanced", "aggressive"] as const).map((pref) => (
                  <option key={pref} value={pref}>
                    {riskPreferenceLabel(pref)}
                  </option>
                ))}
              </select>
            </label>

            <label className="md:col-span-2 space-y-1.5">
              <span className="block text-[#8b98a8]">滑点档位</span>
              <select
                value={slippageBps}
                onChange={(e) => setSlippageBps(Number(e.target.value) as SlippageLimitOption)}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2 py-1.5 font-mono text-xs text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
              >
                <option value={50}>标准 50 bps</option>
                <option value={100}>较宽 100 bps</option>
                <option value={150}>扩展 150 bps</option>
              </select>
            </label>

            <div className="md:col-span-3 flex items-center justify-between rounded border border-[#1f2937] bg-[#0b0e14] px-3 py-1.5">
              <span className="text-[#e6edf3]">快速决策模型</span>
              <button
                type="button"
                role="switch"
                aria-checked={decisionEnabled}
                aria-label="回测启用快速决策模型"
                onClick={() => {
                  setDecisionEnabled((prev) => !prev);
                  setDiscardDecisionModel(false);
                }}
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

            <div className="md:col-span-3 flex flex-wrap items-center justify-end gap-2">
              {runStatus === "running" ? (
                <>
                  <Button
                    variant="secondary"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void handlePause()}
                  >
                    <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    暂停回测
                  </Button>
                  <Button
                    variant="danger"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void handleCancel()}
                  >
                    <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                    取消回测
                  </Button>
                </>
              ) : runStatus === "paused" ? (
                <>
                  <Button
                    variant="primary"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void handleResume()}
                  >
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    恢复回测
                  </Button>
                  <Button
                    variant="danger"
                    className="px-3 py-1.5 text-xs"
                    onClick={() => void handleCancel()}
                  >
                    <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                    取消回测
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  className="px-4 py-1.5 text-xs font-semibold"
                  onClick={() => void handleStartBacktest()}
                  data-testid="start-backtest-btn"
                >
                  {runStatus === "completed" ||
                  runStatus === "cancelled" ||
                  runStatus === "failed" ? (
                    <>
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      开始组合回测
                    </>
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      开始组合回测
                    </>
                  )}
                </Button>
              )}
            </div>
          </div>

          {stage === "custom" ? (
            <div className="flex flex-wrap items-center gap-3 rounded border border-[#1f2937] bg-[#0b0e14] px-3 py-2">
              <label className="flex items-center gap-2 text-[#8b98a8]">
                <span>起始日期</span>
                <input
                  type="date"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                  className="rounded border border-[#1f2937] bg-[#11161f] px-2 py-1 font-mono text-xs text-[#e6edf3]"
                />
              </label>
              <label className="flex items-center gap-2 text-[#8b98a8]">
                <span>结束日期</span>
                <input
                  type="date"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  className="rounded border border-[#1f2937] bg-[#11161f] px-2 py-1 font-mono text-xs text-[#e6edf3]"
                />
              </label>
            </div>
          ) : null}

          {!isLoggedIn ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#38bdf8]/35 bg-[#38bdf8]/10 px-3 py-2 text-xs text-[#38bdf8]">
              <span>
                历史回测已禁用任何假数据回放。请先连接钱包完成 SIWE
                登录后，基于后端真实历史成交数据执行回测。
              </span>
              {onRequireLogin ? (
                <Button
                  variant="secondary"
                  className="px-2.5 py-1 text-[11px]"
                  onClick={onRequireLogin}
                >
                  立即连接钱包
                </Button>
              ) : null}
            </div>
          ) : null}

          {errorMessage ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#f43f5e]"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          ) : null}

          {/* 实时进度条 */}
          <div className="space-y-1">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#0b0e14]">
              <div
                className="h-full bg-[#2dd4bf] transition-all duration-300"
                style={{ width: `${progressPct}%` }}
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="回测执行进度"
              />
            </div>
            {remoteJobId || appliedRangeLabel ? (
              <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-[#8b98a8]">
                {appliedRangeLabel ? <span>区间：{appliedRangeLabel}</span> : null}
                <span>实际交易笔数：{trades.length}</span>
                {remoteJobId ? <span>任务 ID：{remoteJobId}</span> : null}
              </div>
            ) : null}
          </div>
        </div>
      </Card>

      {/* 进行中即实时展示汇总对比卡片 */}
      <div className="grid gap-3 md:grid-cols-3">
        <Card title="无模型盲跟" className="!bg-[#11161f] !border-[#1f2937]">
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <span className="text-xs text-[#8b98a8]">最终收益率</span>
              <span
                className={[
                  "font-mono text-xl font-semibold tabular-nums",
                  summary.blindFollow.returnPct >= 0 ? "text-[#10b981]" : "text-[#f43f5e]",
                ].join(" ")}
              >
                {formatSignedPct(summary.blindFollow.returnPct)}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-[#1f2937] pt-2 text-xs">
              <div>
                <div className="text-[#8b98a8]">期末权益</div>
                <div className="font-mono tabular-nums text-[#e6edf3]">
                  {formatUsd(summary.blindFollow.finalEquityUsd)}
                </div>
              </div>
              <div>
                <div className="text-[#8b98a8]">最大回撤</div>
                <div className="font-mono tabular-nums text-[#f59e0b]">
                  -{formatPct(summary.blindFollow.maxDrawdownPct)}
                </div>
              </div>
            </div>
          </div>
        </Card>

        <Card
          title="带快速决策模型"
          className="!bg-[#11161f] !border-[#1f2937]"
          action={
            <button
              type="button"
              onClick={() => setDiscardDecisionModel((prev) => !prev)}
              className={[
                "rounded border px-2 py-0.5 text-[11px] transition-colors cursor-pointer",
                discardDecisionModel
                  ? "border-[#f59e0b]/40 bg-[#f59e0b]/15 text-[#f59e0b]"
                  : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
              ].join(" ")}
              data-testid="discard-model-toggle"
            >
              {discardDecisionModel ? "已弃用决策模型" : "弃用决策模型"}
            </button>
          }
        >
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <span className="text-xs text-[#8b98a8]">最终收益率</span>
              <span
                className={[
                  "font-mono text-xl font-semibold tabular-nums",
                  (effectiveUseModel
                    ? summary.withDecisionModel.returnPct
                    : summary.blindFollow.returnPct) >= 0
                    ? "text-[#10b981]"
                    : "text-[#f43f5e]",
                ].join(" ")}
              >
                {formatSignedPct(
                  effectiveUseModel
                    ? summary.withDecisionModel.returnPct
                    : summary.blindFollow.returnPct,
                )}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-[#1f2937] pt-2 text-xs">
              <div>
                <div className="text-[#8b98a8]">期末权益</div>
                <div className="font-mono tabular-nums text-[#e6edf3]">
                  {formatUsd(
                    effectiveUseModel
                      ? summary.withDecisionModel.finalEquityUsd
                      : summary.blindFollow.finalEquityUsd,
                  )}
                </div>
              </div>
              <div>
                <div className="text-[#8b98a8]">最大回撤</div>
                <div className="font-mono tabular-nums text-[#f59e0b]">
                  -
                  {formatPct(
                    effectiveUseModel
                      ? summary.withDecisionModel.maxDrawdownPct
                      : summary.blindFollow.maxDrawdownPct,
                  )}
                </div>
              </div>
            </div>
          </div>
        </Card>

        <Card title="Alpha 收益差" className="!bg-[#11161f] !border-[#1f2937]">
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <span className="inline-flex items-center gap-1 text-xs text-[#8b98a8]">
                <TrendingUp className="h-3.5 w-3.5 text-[#2dd4bf]" aria-hidden="true" />
                模型相对盲跟
              </span>
              <span
                className={[
                  "font-mono text-xl font-semibold tabular-nums",
                  (effectiveUseModel ? summary.alphaPct : 0) >= 0
                    ? "text-[#2dd4bf]"
                    : "text-[#f43f5e]",
                ].join(" ")}
              >
                {formatSignedPct(effectiveUseModel ? summary.alphaPct : 0)}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 border-t border-[#1f2937] pt-2 text-xs">
              <div>
                <div className="text-[#8b98a8]">盲跟成交笔数</div>
                <div className="font-mono tabular-nums text-[#e6edf3]">
                  {summary.blindFollow.tradeCount}
                </div>
              </div>
              <div>
                <div className="text-[#8b98a8]">模型放行笔数</div>
                <div className="font-mono tabular-nums text-[#2dd4bf]">
                  {effectiveUseModel
                    ? summary.withDecisionModel.tradeCount
                    : summary.blindFollow.tradeCount}
                </div>
              </div>
            </div>
          </div>
        </Card>
      </div>

      {/* 双线权益曲线对比（复用 @echelonfi/ui EquityCompareChart） */}
      <EquityCompareChart
        baseline={baselinePoints}
        modelAssisted={effectiveUseModel ? modelPoints : baselinePoints}
        height={240}
      />

      {/* 布局顺序严格遵照要求：交易记录表置于上方 */}
      <section data-testid="backtest-trades-section">
        <Card
          title="回测交易记录表（真实后端回放）"
          className="!bg-[#11161f] !border-[#1f2937]"
          action={
            <span className="font-mono text-[11px] tabular-nums text-[#8b98a8]">
              已加载 {trades.length} 笔
            </span>
          }
        >
          <div className="max-h-80 overflow-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-xs">
              <thead className="sticky top-0 bg-[#11161f]">
                <tr className="border-b border-[#1f2937] text-[11px] font-medium text-[#8b98a8]">
                  <th className="py-2 px-2">#</th>
                  <th className="py-2 px-2">时间</th>
                  <th className="py-2 px-2">锦鲤</th>
                  <th className="py-2 px-2">标的 / 方向</th>
                  <th className="py-2 px-2 text-right">价格</th>
                  <th className="py-2 px-2">模型决策</th>
                  <th className="py-2 px-2 text-right">盲跟盈亏</th>
                  <th className="py-2 px-2 text-right">模型盈亏</th>
                  <th className="py-2 px-2 text-right">详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/70">
                {trades.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-[#8b98a8]">
                      尚未启动回测。请确认锦鲤组合与历史阶段后，点击「开始组合回测」。
                    </td>
                  </tr>
                ) : (
                  trades.map((trade) => (
                    <tr key={trade.tradeId} className="hover:bg-[#171e2b]">
                      <td className="py-2 px-2 font-mono tabular-nums text-[#8b98a8]">
                        {trade.seq}
                      </td>
                      <td className="py-2 px-2 font-mono tabular-nums text-[#8b98a8]">
                        {formatDateTimeShort(trade.executedAtMs)}
                      </td>
                      <td className="py-2 px-2 font-mono text-[#e6edf3]">
                        {shortenAddress(trade.traderAddress)}
                      </td>
                      <td className="py-2 px-2">
                        <span className="font-mono font-medium text-[#e6edf3]">{trade.coin}</span>
                        <span
                          className={[
                            "ml-1.5 rounded px-1.5 py-0.5 text-[10px]",
                            trade.side === "BUY"
                              ? "bg-[#10b981]/15 text-[#10b981]"
                              : "bg-[#f43f5e]/15 text-[#f43f5e]",
                          ].join(" ")}
                        >
                          {trade.side === "BUY" ? "买入" : "卖出"}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-[#e6edf3]">
                        {formatUsd(trade.price)}
                      </td>
                      <td className="py-2 px-2 font-mono text-[11px]">
                        {trade.action === "skip" && effectiveUseModel ? (
                          <span className="text-[#f59e0b]">跳过规避</span>
                        ) : (
                          <span className="text-[#e6edf3]">
                            {slippageBandLabel(trade.decision.slippageBand)}
                          </span>
                        )}
                      </td>
                      <td
                        className={[
                          "py-2 px-2 text-right font-mono tabular-nums",
                          trade.pnlWithoutModelUsd >= 0 ? "text-[#10b981]" : "text-[#f43f5e]",
                        ].join(" ")}
                      >
                        {formatSignedUsd(trade.pnlWithoutModelUsd)}
                      </td>
                      <td
                        className={[
                          "py-2 px-2 text-right font-mono tabular-nums font-medium",
                          (effectiveUseModel ? trade.pnlWithModelUsd : trade.pnlWithoutModelUsd) >=
                          0
                            ? "text-[#10b981]"
                            : "text-[#f43f5e]",
                        ].join(" ")}
                      >
                        {trade.action === "skip" && effectiveUseModel
                          ? "$0.00 (避险)"
                          : formatSignedUsd(
                              effectiveUseModel ? trade.pnlWithModelUsd : trade.pnlWithoutModelUsd,
                            )}
                      </td>
                      <td className="py-2 px-2 text-right">
                        <Button
                          variant="secondary"
                          className="px-2 py-1 text-[11px]"
                          onClick={() => onViewDecision(trade.decision)}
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
      </section>

      {/* 布局顺序严格遵照要求：K 线看板与买卖点标记置于下方 */}
      <section data-testid="backtest-kline-section">
        <Card
          title="K 线看板与买卖点标记"
          className="!bg-[#11161f] !border-[#1f2937]"
          action={
            <div className="flex items-center gap-3 text-[11px] text-[#8b98a8]">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#10b981]" aria-hidden="true" />
                买入标记
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#f43f5e]" aria-hidden="true" />
                卖出标记
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#f59e0b]" aria-hidden="true" />
                模型跳过
              </span>
            </div>
          }
        >
          <KlineChart candles={[]} markers={markers} height={340} />
          <p className="mt-2 text-[11px] text-[#8b98a8]">
            说明：当前后端暂未提供历史 K 线序列接口，回测页展示真实双线权益曲线、交易记录与决策
            Prompt 详情，绝不生成模拟 K 线或假成交。
          </p>
        </Card>
      </section>
    </div>
  );
}
