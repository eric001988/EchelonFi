import { Card } from "@echelonfi/ui";
import { Filter, GitFork } from "lucide-react";
import {
  formatDiscoverySource,
  formatRadarReason,
  formatStageLabel,
} from "../lib/adminLabels.js";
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
        title="锦鲤筛选漏斗"
        action={<GitFork className="h-4 w-4 text-ops-teal" />}
        className="border-ops-border bg-ops-panel"
      >
        <div className="py-6 text-center text-xs text-terminal-muted">
          暂无漏斗统计数据，登录后将实时展示各阶段候选人数与淘汰分布。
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
      stage: "发现",
      title: "全量候选发现池",
      count: funnel.totalCandidates,
      base: funnel.totalCandidates,
      detail: `待进入初筛：${formatNumber(funnel.discovered)} 人`,
      colorClass: "bg-ops-p2",
      filter: { backfillStatus: "discovered" },
    },
    {
      key: "l2_pass",
      stage: "初筛",
      title: "低成本初筛通过",
      count: funnel.l2Passed + funnel.backfilled,
      base: funnel.totalCandidates,
      detail: `初筛已淘汰：${formatNumber(funnel.l2Pruned)} 人`,
      colorClass: "bg-sky-400",
      filter: { backfillStatus: "l2_passed" },
    },
    {
      key: "backfilled",
      stage: "回补",
      title: "已完成历史数据回补",
      count: funnel.backfilled,
      base: Math.max(funnel.l2Passed + funnel.backfilled, 1),
      detail: `待评估：${formatNumber(funnel.pendingEval)} 人 · 反作弊淘汰：${formatNumber(funnel.l3Rejected)} 人`,
      colorClass: "bg-indigo-400",
      filter: { backfillStatus: "backfilled" },
    },
    {
      key: "l4",
      stage: "回测",
      title: "通过模拟盲跟筛查",
      count: Math.max(
        0,
        funnel.backfilled - funnel.pendingEval - funnel.l3Rejected - funnel.l41hRejected - funnel.l415mRejected,
      ),
      base: Math.max(funnel.backfilled, 1),
      detail: `小时级回测淘汰：${formatNumber(funnel.l41hRejected)} 人 · 分钟级复核淘汰：${formatNumber(funnel.l415mRejected)} 人`,
      colorClass: "bg-ops-teal",
      filter: { antiCheatStatus: "passed" },
    },
    {
      key: "l5",
      stage: "入选",
      title: "正式入选名单（锦鲤 + 明灯）",
      count: funnel.whitelistedTotal,
      base: funnel.totalCandidates,
      detail: `正向锦鲤 ${formatNumber(funnel.forwardKoi)} 人（留池 ${formatNumber(funnel.forwardRetained)}） · 反向明灯 ${formatNumber(funnel.reverseBeacon)} 人（留池 ${formatNumber(funnel.reverseRetained)}）`,
      colorClass: "bg-ops-ok",
    },
  ];

  return (
    <Card
      title="锦鲤筛选漏斗"
      action={
        <div className="flex flex-wrap items-center gap-2 text-[11px] ops-tabular text-terminal-muted">
          <span>降级观察 {formatNumber(funnel.demotedTotal)} 人</span>
          <span>·</span>
          <span>已淘汰 {formatNumber(funnel.eliminatedTotal)} 人</span>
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
                    <span className="rounded border border-ops-border-strong bg-ops-panel px-1.5 py-0.5 text-[10px] font-semibold text-ops-teal">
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
                <div className="text-[11px] ops-tabular text-terminal-muted">{step.detail}</div>
              </div>
            );
          })}
        </div>

        <div className="space-y-4">
          <div className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-medium text-terminal-text">
              <Filter className="h-3.5 w-3.5 text-ops-p1" />
              <span>主要淘汰原因（点击筛选名单）</span>
            </div>
            {funnel.topRejectReasons.length === 0 ? (
              <p className="py-3 text-center text-xs text-terminal-muted">暂无淘汰原因统计。</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {funnel.topRejectReasons.map((r) => {
                  const active = activeRejectReason === r.reason;
                  return (
                    <button
                      key={`${r.stage}-${r.reason}`}
                      type="button"
                      onClick={() => onSelectRejectReason?.(active ? "" : r.reason)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[11px] transition-colors cursor-pointer ${
                        active
                          ? "border-ops-p1 bg-ops-p1/20 text-ops-p1"
                          : "border-ops-border bg-ops-panel text-terminal-muted hover:border-ops-border-strong hover:text-terminal-text"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0 rounded bg-ops-canvas px-1.5 py-0.5 text-[10px] text-ops-teal">
                          {formatStageLabel(r.stage)}
                        </span>
                        <span className="text-terminal-text">{formatRadarReason(r.reason)}</span>
                      </span>
                      <span className="shrink-0 font-mono font-semibold ops-tabular text-terminal-text">
                        {formatNumber(r.count)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2">
            <div className="text-xs font-medium text-terminal-text">候选交易者来源分布</div>
            {funnel.sources.length === 0 ? (
              <p className="py-2 text-center text-xs text-terminal-muted">暂无来源记录。</p>
            ) : (
              <ul className="space-y-1.5 text-[11px] ops-tabular">
                {funnel.sources.map((s) => (
                  <li key={s.source} className="flex items-center justify-between gap-2">
                    <span className="text-terminal-muted">{formatDiscoverySource(s.source)}</span>
                    <span className="font-mono text-terminal-text font-semibold">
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
