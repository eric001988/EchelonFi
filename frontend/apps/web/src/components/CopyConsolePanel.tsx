import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { Eye, Pause, Play, ShieldAlert, Square, Zap } from "lucide-react";
import { useMemo, useState } from "react";
import {
  formatSignedUsd,
  formatTimeShort,
  formatUsd,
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
  RiskPreference,
  SlippageLimitOption,
  WhaleCandidate,
} from "../types/terminal.js";

export interface CopyConsolePanelProps {
  readonly eligibleWhales: readonly WhaleCandidate[];
  readonly selectedAddresses: readonly string[];
  readonly activeSubscription: ActiveCopySubscription | null;
  readonly operations: readonly CopyOperationRecord[];
  readonly initialTargetAddress?: string;
  readonly initialSizingMode?: CopySizingMode;
  readonly onStartSubscription: (
    config: Omit<ActiveCopySubscription, "subscriptionId" | "status" | "createdAtMs">,
  ) => Promise<void>;
  readonly onPauseSubscription: () => void;
  readonly onStopAndCloseAll: () => Promise<void>;
  readonly onViewDecision: (decision: DecisionDetailRecord) => void;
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
  const [fixedMarginUsdc, setFixedMarginUsdc] = useState("150");
  const [proportionalRatio, setProportionalRatio] = useState("1.0");
  const [decisionEnabled, setDecisionEnabled] = useState(true);
  const [riskPreference, setRiskPreference] = useState<RiskPreference>("balanced");
  const [maxOpenSlippageBps, setMaxOpenSlippageBps] = useState<SlippageLimitOption>(50);
  const [maxLeverage, setMaxLeverage] = useState("5");
  const [stopLossPct, setStopLossPct] = useState("3.5");
  const [submitting, setSubmitting] = useState(false);

  const quickSwitchPool = useMemo(() => {
    const selectedSet = new Set(selectedAddresses);
    const prioritized = eligibleWhales.filter((w) => selectedSet.has(w.address));
    const rest = eligibleWhales.filter((w) => !selectedSet.has(w.address));
    return [...prioritized, ...rest];
  }, [eligibleWhales, selectedAddresses]);

  const effectiveTarget = quickSwitchPool.some((w) => w.address === targetAddress)
    ? targetAddress
    : (quickSwitchPool[0]?.address ?? "");

  const currentTrader = quickSwitchPool.find((w) => w.address === effectiveTarget);

  const handleStart = async () => {
    if (!effectiveTarget) {
      return;
    }
    setSubmitting(true);
    try {
      await onStartSubscription({
        targetTraderAddress: effectiveTarget,
        sizingMode,
        ...(sizingMode === "fixed_margin"
          ? { fixedMarginUsdc: Math.max(10, Number(fixedMarginUsdc) || 100) }
          : { proportionalRatio: Math.max(0.1, Number(proportionalRatio) || 1) }),
        decisionEnabled,
        riskPreference,
        maxOpenSlippageBps,
        maxLeverage: Math.min(50, Math.max(1, Number(maxLeverage) || 5)),
        stopLossPct: Math.min(50, Math.max(0.5, Number(stopLossPct) || 3.5)),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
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
              {quickSwitchPool.map((w) => (
                <option key={w.address} value={w.address}>
                  {shortenAddress(w.address)} · {styleLabel(w.style)} · 评分{" "}
                  {w.copyabilityScore.toFixed(1)}
                  {selectedAddresses.includes(w.address) ? " [已选]" : ""}
                </option>
              ))}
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
              <div className="flex items-center justify-between rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono text-[11px] tabular-nums text-[#8b98a8]">
                <span>近7天 {currentTrader.trades7d} 笔</span>
                <span>胜率 {(currentTrader.winRate * 100).toFixed(1)}%</span>
                <span className="text-[#10b981]">
                  +{(currentTrader.returnRatio * 100).toFixed(1)}%
                </span>
              </div>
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
                onChange={(e) => setFixedMarginUsdc(e.target.value)}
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
                onChange={(e) => setProportionalRatio(e.target.value)}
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

          {/* 风险偏好 */}
          <div className="space-y-1.5">
            <span className="block text-[#8b98a8]">风险偏好</span>
            <div className="grid grid-cols-3 gap-1.5">
              {(["conservative", "balanced", "aggressive"] as const).map((pref) => (
                <button
                  key={pref}
                  type="button"
                  onClick={() => setRiskPreference(pref)}
                  className={[
                    "rounded border py-1.5 text-center transition-colors cursor-pointer",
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

          {/* 追价容忍上限 */}
          <div className="space-y-1.5">
            <span className="block text-[#8b98a8]">追价容忍上限</span>
            <div className="grid grid-cols-3 gap-1.5">
              {SLIPPAGE_OPTIONS.map((opt) => (
                <button
                  key={opt.bps}
                  type="button"
                  onClick={() => setMaxOpenSlippageBps(opt.bps)}
                  className={[
                    "rounded border px-2 py-1.5 text-center transition-colors cursor-pointer",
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

          {/* 杠杆与止损 */}
          <div className="grid grid-cols-2 gap-2.5">
            <label className="space-y-1">
              <span className="block text-[#8b98a8]">最大杠杆 (x)</span>
              <input
                type="number"
                min="1"
                max="50"
                value={maxLeverage}
                onChange={(e) => setMaxLeverage(e.target.value)}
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
                onChange={(e) => setStopLossPct(e.target.value)}
                className="w-full rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-1.5 font-mono tabular-nums text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
              />
            </label>
          </div>

          {/* 动作按钮 */}
          <div className="space-y-2 pt-1">
            {activeSubscription?.status === "active" ? (
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="secondary"
                  className="justify-center py-2 text-xs"
                  onClick={onPauseSubscription}
                >
                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                  暂停开仓
                </Button>
                <Button
                  variant="danger"
                  className="justify-center py-2 text-xs"
                  onClick={() => void onStopAndCloseAll()}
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
                    恢复智能跟单
                  </>
                ) : (
                  <>
                    <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                    {submitting ? "正在启动跟单..." : "一键启动智能跟单"}
                  </>
                )}
              </Button>
            )}

            <div className="flex items-start gap-1.5 rounded border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 text-[11px] text-[#8b98a8]">
              <ShieldAlert
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#f59e0b]"
                aria-hidden="true"
              />
              <span>暂停仅阻断新开仓，已有持仓的平仓与减风险快轨始终保持在线。</span>
            </div>
          </div>
        </div>
      </Card>

      {/* 右侧实时操作记录列表 */}
      <Card
        title="实时跟单操作记录"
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
                <th className="py-2.5 px-2">锦鲤</th>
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
              {operations.map((op) => (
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
                    <div className="font-mono text-[11px] text-[#e6edf3]">
                      {op.status === "skipped" ? (
                        <span className="text-[#f59e0b]">模型跳过 (reject)</span>
                      ) : (
                        slippageBandLabel(op.decision.slippageBand)
                      )}
                    </div>
                    <div className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
                      {op.decision.cacheHit ? "HIT" : "MISS"} · {op.decision.latencyMs}ms
                    </div>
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
                      onClick={() => onViewDecision(op.decision)}
                    >
                      <Eye className="h-3 w-3" aria-hidden="true" />
                      查看详情
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
