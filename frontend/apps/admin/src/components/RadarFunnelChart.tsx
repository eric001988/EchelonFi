import { Card } from "@echelonfi/ui";
import { Filter, GitFork } from "lucide-react";
import type { RadarFunnelView } from "../lib/adminTypes.js";
import { formatNumber } from "../lib/adminUtils.js";

export interface RadarFunnelStageFilter {
  readonly backfillStatus?: string;
  readonly antiCheatStatus?: string;
}

export interface RadarFunnelChartProps {
  readonly funnel: RadarFunnelView | null;
  readonly activeRejectReason?: string;
  readonly onSelectStage?: (filter: RadarFunnelStageFilter) => void;
  readonly onSelectRejectReason?: (reason: string) => void;
}

function pctLabel(part: number, whole: number): string {
  if (whole <= 0) return "—";
  return `${((part / whole) * 100).toFixed(1)}%`;
}

export function RadarFunnelChart({
  funnel,
  activeRejectReason,
  onSelectStage,
  onSelectRejectReason,
}: RadarFunnelChartProps) {
  if (!funnel) {
    return (
      <Card
        title="L0 → L5 锦鲤筛选漏斗"
        action={<GitFork className="h-4 w-4 text-ops-teal" />}
        className="border-ops-border bg-ops-panel"
      >
        <div className="py-6 text-center text-xs text-terminal-muted">
          暂无后端漏斗统计数据，登录后将实时聚合各阶段候选人数与淘汰分布。
        </div>
      </Card>
    );
  }

  const maxBar = Math.max(funnel.totalCandidates, 1);
  const steps: readonly {
    readonly key: string;
    readonly stage: string;
    readonly title: string;
    readonly count: number;
    readonly base: number;
    readonly detail: string;
    readonly colorClass: string;
    readonly filter?: RadarFunnelStageFilter;
  }[] = [
    {
      key: "l0",
      stage: "L0",
      title: "全量候选发现池",
      count: funnel.totalCandidates,
      base: funnel.totalCandidates,
      detail: `待进入 L2 预筛：${formatNumber(funnel.discovered)}`,
      colorClass: "bg-ops-p2",
      filter: { backfillStatus: "discovered" },
    },
    {
      key: "l2_pass",
      stage: "L2",
      title: "L2 低成本预筛通过",
      count: funnel.l2Passed + funnel.backfilled,
      base: funnel.totalCandidates,
      detail: `L2 剪枝淘汰：${formatNumber(funnel.l2Pruned)}`,
      colorClass: "bg-sky-400",
      filter: { backfillStatus: "l2_passed" },
    },
    {
      key: "backfilled",
      stage: "L3",
      title: "已完成历史数据回补",
      count: funnel.backfilled,
      base: Math.max(funnel.l2Passed + funnel.backfilled, 1),
      detail: `待评估：${formatNumber(funnel.pendingEval)} · L3 反作弊淘汰：${formatNumber(funnel.l3Rejected)}`,
      colorClass: "bg-indigo-400",
      filter: { backfillStatus: "backfilled" },
    },
    {
      key: "l4",
      stage: "L4",
      title: "通过 L4 回测筛查",
      count: Math.max(
        0,
        funnel.backfilled - funnel.pendingEval - funnel.l3Rejected - funnel.l41hRejected - funnel.l415mRejected,
      ),
      base: Math.max(funnel.backfilled, 1),
      detail: `1h 淘汰：${formatNumber(funnel.l41hRejected)} · 15m 淘汰：${formatNumber(funnel.l415mRejected)}`,
      colorClass: "bg-ops-teal",
      filter: { antiCheatStatus: "passed" },
    },
    {
      key: "l5",
      stage: "L5",
      title: "正式白名单入池（锦鲤 + 明灯）",
      count: funnel.whitelistedTotal,
      base: funnel.totalCandidates,
      detail: `正向锦鲤 ${formatNumber(funnel.forwardKoi)}（留 ${formatNumber(funnel.forwardRetained)}） · 反向明灯 ${formatNumber(funnel.reverseBeacon)}（留 ${formatNumber(funnel.reverseRetained)}）`,
      colorClass: "bg-ops-ok",
    },
  ];

  return (
    <Card
      title="L0 → L5 锦鲤筛选漏斗"
      action={
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] ops-tabular text-terminal-muted">
          <span>降级 {formatNumber(funnel.demotedTotal)}</span>
          <span>·</span>
          <span>彻底淘汰 {formatNumber(funnel.eliminatedTotal)}</span>
        </div>
      }
      className="border-ops-border bg-ops-panel"
    >
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="xl:col-span-2 space-y-2.5">
          {steps.map((step) => {
            const widthPct = Math.max(step.count > 0 ? 2 : 0, (step.count / maxBar) * 100);
            const interactive = Boolean(onSelectStage && step.filter);
            return (
              <div
                key={step.key}
                className={`rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-1.5 ${
                  interactive ? "cursor-pointer hover:border-ops-teal/50 transition-colors" : ""
                }`}
                onClick={
                  interactive && step.filter && onSelectStage
                    ? () => onSelectStage(step.filter!)
                    : undefined
                }
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="rounded border border-ops-border-strong bg-ops-panel px-1.5 py-0.5 font-mono text-[10px] font-semibold text-ops-teal">
                      {step.stage}
                    </span>
                    <span className="font-medium text-terminal-text">{step.title}</span>
                  </div>
                  <div className="flex items-center gap-2 font-mono ops-tabular">
                    <span className="text-sm font-semibold text-terminal-text">
                      {formatNumber(step.count)}
                    </span>
                    <span className="text-[11px] text-terminal-muted">
                      ({pctLabel(step.count, step.base)})
                    </span>
                  </div>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-ops-panel-alt">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${step.colorClass}`}
                    style={{ width: `${Math.min(100, widthPct)}%` }}
                  />
                </div>
                <div className="font-mono text-[11px] ops-tabular text-terminal-muted">
                  {step.detail}
                </div>
              </div>
            );
          })}
        </div>

        <div className="space-y-4">
          <div className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-medium text-terminal-text">
              <Filter className="h-3.5 w-3.5 text-ops-p1" />
              <span>Top 淘汰原因（点击下钻）</span>
            </div>
            {funnel.topRejectReasons.length === 0 ? (
              <p className="py-3 text-center text-xs text-terminal-muted">暂无淘汰原因统计。</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {funnel.topRejectReasons.map((r) => {
                  const active = activeRejectReason === r.reason;
                  return (
                    <button
                      key={`${r.stage}-${r.reason}`}
                      type="button"
                      onClick={() => onSelectRejectReason?.(active ? "" : r.reason)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer ${
                        active
                          ? "border-ops-p1 bg-ops-p1/20 text-ops-p1"
                          : "border-ops-border bg-ops-panel text-terminal-muted hover:border-ops-border-strong hover:text-terminal-text"
                      }`}
                    >
                      <span className="text-[10px] opacity-75">{r.stage}</span>
                      <span className="truncate max-w-[160px]">{r.reason}</span>
                      <span className="font-semibold ops-tabular text-terminal-text">
                        {formatNumber(r.count)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2">
            <div className="text-xs font-medium text-terminal-text">L0 候选发现源头拆解</div>
            {funnel.sources.length === 0 ? (
              <p className="py-2 text-center text-xs text-terminal-muted">暂无发现源头记录。</p>
            ) : (
              <ul className="space-y-1.5 font-mono text-[11px] ops-tabular">
                {funnel.sources.map((s) => (
                  <li key={s.source} className="flex items-center justify-between gap-2">
                    <span className="text-terminal-muted truncate">{s.source || "unknown"}</span>
                    <span className="text-terminal-text font-semibold">
                      {formatNumber(s.count)}
                      <span className="ml-1.5 font-normal text-terminal-muted">
                        ({pctLabel(s.count, funnel.totalCandidates)})
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
