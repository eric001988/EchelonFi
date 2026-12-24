import { Button, Card, StatusBadge } from "@echelonfi/ui";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Cpu,
  Database,
  History,
  Search,
  ShieldCheck,
} from "lucide-react";
import { Fragment, useState } from "react";
import {
  formatBacktestStatus,
  formatCopyMode,
  formatDatasetSplit,
  formatNetworkLabel,
  formatRiskPreference,
} from "../lib/adminLabels.js";
import type { AdminBacktestJobView, BacktestAssetsPageView } from "../lib/adminTypes.js";
import { formatNumber, formatTimestamp, shortenHash } from "../lib/adminUtils.js";
import { ProgressTrack } from "./ProgressTrack.js";

export interface BacktestFilterState {
  readonly statusFilter: string;
  readonly networkFilter: string;
  readonly query: string;
  readonly cursor: string;
}

export interface BacktestModuleProps {
  readonly page: BacktestAssetsPageView | null;
  readonly filter: BacktestFilterState;
  readonly onFilterChange: (next: BacktestFilterState) => void;
}

interface ParsedBacktestConfig {
  readonly leverage: string;
  readonly useModel: boolean;
  readonly sizingMode: string;
  readonly fixedMarginUsdc: string;
  readonly stopLossPct: string;
  readonly initialEquityUsdc: string;
  readonly candleInterval: string;
  readonly executionLatencyMs: number;
  readonly maxSlippageBps: number;
  readonly riskPreference: string;
  readonly followDirection: string;
  readonly whaleCount: number;
}

interface ParsedStrategyMetrics {
  readonly totalReturnPct: string;
  readonly maxDrawdownPct: string;
  readonly tradeCount: number;
  readonly winCount: number;
  readonly finalEquityUsdc: string;
}

interface ParsedBacktestSummary {
  readonly blind: ParsedStrategyMetrics | null;
  readonly model: ParsedStrategyMetrics | null;
  readonly alphaReturnPct: string;
  readonly modelCalls: number;
  readonly cacheHits: number;
  readonly degradedCalls: number;
}

function parseConfigSnapshot(raw: string): ParsedBacktestConfig {
  try {
    const obj = JSON.parse(raw || "{}") as Record<string, unknown>;
    const whales = Array.isArray(obj.whale_addresses) ? obj.whale_addresses : [];
    return {
      leverage: String(obj.leverage ?? "—"),
      useModel: Boolean(obj.use_model),
      sizingMode: String(obj.sizing_mode ?? "fixed_margin"),
      fixedMarginUsdc: String(obj.fixed_margin_usdc ?? "—"),
      stopLossPct: String(obj.stop_loss_pct ?? ""),
      initialEquityUsdc: String(obj.initial_equity_usdc ?? "—"),
      candleInterval: String(obj.candle_interval ?? "—"),
      executionLatencyMs: Number(obj.execution_latency_ms ?? 0),
      maxSlippageBps: Number(obj.user_max_slippage_bps ?? 0),
      riskPreference: String(obj.risk_preference ?? "balanced"),
      followDirection: String(obj.follow_direction ?? "forward"),
      whaleCount: whales.length,
    };
  } catch {
    return {
      leverage: "—",
      useModel: false,
      sizingMode: "fixed_margin",
      fixedMarginUsdc: "—",
      stopLossPct: "",
      initialEquityUsdc: "—",
      candleInterval: "—",
      executionLatencyMs: 0,
      maxSlippageBps: 0,
      riskPreference: "balanced",
      followDirection: "forward",
      whaleCount: 0,
    };
  }
}

function parseMetricsBranch(obj: unknown): ParsedStrategyMetrics | null {
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, unknown>;
  return {
    totalReturnPct: String(r.total_return_pct ?? "0"),
    maxDrawdownPct: String(r.max_drawdown_pct ?? "0"),
    tradeCount: Number(r.trade_count ?? 0),
    winCount: Number(r.win_count ?? 0),
    finalEquityUsdc: String(r.final_equity_usdc ?? "—"),
  };
}

function parseSummaryMetrics(raw: string): ParsedBacktestSummary {
  try {
    const obj = JSON.parse(raw || "{}") as Record<string, unknown>;
    return {
      blind: parseMetricsBranch(obj.blind),
      model: parseMetricsBranch(obj.model),
      alphaReturnPct: obj.alpha_return_pct !== undefined ? String(obj.alpha_return_pct) : "",
      modelCalls: Number(obj.model_calls ?? 0),
      cacheHits: Number(obj.cache_hits ?? 0),
      degradedCalls: Number(obj.degraded_calls ?? 0),
    };
  } catch {
    return {
      blind: null,
      model: null,
      alphaReturnPct: "",
      modelCalls: 0,
      cacheHits: 0,
      degradedCalls: 0,
    };
  }
}

function formatPct(raw: string): string {
  const num = Number(raw);
  if (!Number.isFinite(num)) return "—";
  return `${num > 0 ? "+" : ""}${num.toFixed(2)}%`;
}

function pctTone(raw: string): string {
  const num = Number(raw);
  if (!Number.isFinite(num) || num === 0) return "text-terminal-muted";
  return num > 0 ? "text-ops-ok" : "text-ops-p0";
}

function formatDateRange(startMs: number, endMs: number): string {
  if (!startMs || !endMs) return "—";
  const fmt = (ms: number) => {
    const d = new Date(ms);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${mm}-${dd}`;
  };
  return `${fmt(startMs)} 至 ${fmt(endMs)}`;
}

function jobStatusTone(raw: string): "online" | "pending" | "offline" | "degraded" {
  const s = raw.toLowerCase();
  if (s === "completed") return "online";
  if (s === "running") return "degraded";
  if (s === "failed") return "offline";
  return "pending";
}

export function BacktestModule({ page, filter, onFilterChange }: BacktestModuleProps) {
  const [expandedJobId, setExpandedJobId] = useState<string>("");
  const summary = page?.summary ?? null;
  const jobs = page?.jobs ?? [];
  const activeQueue = jobs.filter(
    (j) => j.status === "running" || j.status === "created" || j.status === "paused",
  );
  const currentOffset = Number.parseInt(filter.cursor || "0", 10) || 0;
  const pageSize = 30;

  const toggleExpand = (job: AdminBacktestJobView) => {
    setExpandedJobId((prev) => (prev === job.jobId ? "" : job.jobId));
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ops-ok/35 bg-ops-ok/10 px-4 py-2.5 text-xs text-ops-ok">
        <span className="inline-flex items-center gap-2 font-medium">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          全站用户的历史回测配置、逐笔模拟轨迹与 AI 决策缓存永久留存，作为后续模型自我进化训练的核心资产。
        </span>
        {page && (
          <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
            更新：{formatTimestamp(page.observedAtMs)}
          </span>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>累计回测资产总数</span>
            <History className="h-4 w-4 text-ops-teal" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
            {summary ? formatNumber(summary.totalJobs) : "—"}
          </div>
          <div className="text-[11px] ops-tabular text-terminal-muted">
            已完成 {summary ? formatNumber(summary.completedJobs) : "—"} · 失败/取消{" "}
            {summary ? formatNumber(summary.failedJobs + summary.cancelledJobs) : "—"}
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>实时回测队列</span>
            <Clock className="h-4 w-4 text-ops-p1" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
            {summary ? formatNumber(summary.runningJobs) : "—"}
            <span className="ml-1.5 text-xs font-normal text-terminal-muted">
              运行中 / 排队 {summary ? formatNumber(summary.queuedJobs) : "—"}
            </span>
          </div>
          <div className="text-[11px] text-terminal-muted">独立队列实时调度与进度跟踪</div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>逐笔模拟交易轨迹</span>
            <Database className="h-4 w-4 text-ops-p2" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-ops-teal">
            {summary ? formatNumber(summary.totalJobEvents) : "—"}
          </div>
          <div className="text-[11px] text-terminal-muted">可复现的完整回测事件样本</div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>AI 决策缓存沉淀</span>
            <Cpu className="h-4 w-4 text-ops-ok" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-ops-ok">
            {summary ? formatNumber(summary.totalPromptCacheEntries) : "—"}
          </div>
          <div className="text-[11px] text-terminal-muted">已固化模型推理结果供进化复用</div>
        </div>
      </div>

      <Card
        title="实时回测队列"
        action={
          <StatusBadge
            tone={activeQueue.length > 0 ? "degraded" : "online"}
            label={activeQueue.length > 0 ? `${activeQueue.length} 项执行或排队` : "队列空闲"}
          />
        }
        className="border-ops-border bg-ops-panel"
      >
        {activeQueue.length === 0 ? (
          <div className="py-4 text-center text-xs text-ops-ok">
            当前队列空闲，无积压回测任务。
          </div>
        ) : (
          <div className="space-y-2.5">
            {activeQueue.map((j) => (
              <ProgressTrack
                key={j.jobId}
                label={`${j.name || "历史回测任务"} · ${j.userWallet ? shortenHash(j.userWallet, 6, 4) : "未知用户"}`}
                subtitle={`${formatNetworkLabel(j.network)}数据 · ${formatBacktestStatus(j.status)}`}
                completed={j.processedEvents}
                denominator={j.totalEventsEst}
                hasDenominator={j.totalEventsEst > 0}
                unit="条"
                status={j.status}
                lastError={j.errorMessage}
                compact
              />
            ))}
          </div>
        )}
      </Card>

      <Card
        title="全站历史回测资产库"
        action={
          <span className="text-[11px] ops-tabular text-terminal-muted">
            共 {page ? formatNumber(page.totalCount) : "0"} 条永久留存记录
          </span>
        }
        className="border-ops-border bg-ops-panel space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="按状态筛选回测"
              value={filter.statusFilter}
              onChange={(e) =>
                onFilterChange({ ...filter, statusFilter: e.target.value, cursor: "" })
              }
              className="rounded-md border border-ops-border bg-ops-canvas px-2.5 py-1 text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
            >
              <option value="">全部状态</option>
              <option value="running">回测运行中</option>
              <option value="created">排队等待</option>
              <option value="completed">已完成</option>
              <option value="failed">执行失败</option>
              <option value="cancelled">已取消</option>
            </select>

            <select
              aria-label="按数据网络筛选"
              value={filter.networkFilter}
              onChange={(e) =>
                onFilterChange({ ...filter, networkFilter: e.target.value, cursor: "" })
              }
              className="rounded-md border border-ops-border bg-ops-canvas px-2.5 py-1 text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
            >
              <option value="">全部数据网络</option>
              <option value="mainnet">正式主网</option>
              <option value="testnet">测试网</option>
            </select>
          </div>

          <label className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-terminal-muted" />
            <input
              type="text"
              value={filter.query}
              onChange={(e) => onFilterChange({ ...filter, query: e.target.value, cursor: "" })}
              placeholder="搜索任务名称或用户钱包…"
              className="w-60 rounded-md border border-ops-border bg-ops-canvas py-1 pr-3 pl-8 text-xs text-terminal-text placeholder:text-terminal-muted focus:border-ops-teal focus:outline-none"
            />
          </label>
        </div>

        {jobs.length === 0 ? (
          <div className="py-10 text-center text-xs text-terminal-muted">
            当前筛选下暂无历史回测资产记录。
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                <tr>
                  <th className="py-2 pr-3 font-medium">任务名称 / 目标</th>
                  <th className="py-2 pr-3 font-medium">用户钱包</th>
                  <th className="py-2 pr-3 font-medium">回测区间 / 资金</th>
                  <th className="py-2 pr-3 font-medium text-right">盲跟收益 / 回撤</th>
                  <th className="py-2 pr-3 font-medium text-right">AI 决策 / 超额收益</th>
                  <th className="py-2 pr-3 font-medium">状态</th>
                  <th className="py-2 pr-2 font-medium text-right">完成时间</th>
                  <th className="py-2 w-7" />
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {jobs.map((job) => {
                  const cfg = parseConfigSnapshot(job.configSnapshotJson);
                  const sum = parseSummaryMetrics(job.summaryMetricsJson);
                  const expanded = expandedJobId === job.jobId;
                  return (
                    <Fragment key={job.jobId}>
                      <tr
                        onClick={() => toggleExpand(job)}
                        className="hover:bg-ops-canvas/60 cursor-pointer"
                      >
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-terminal-text">
                            {job.name || "历史回测任务"}
                          </div>
                          <div className="text-[10px] text-terminal-muted">
                            {cfg.whaleCount > 0 ? `${cfg.whaleCount} 位目标` : "组合目标"} ·{" "}
                            {cfg.followDirection === "reverse" ? "反向明灯" : "正向锦鲤"} ·{" "}
                            {formatDatasetSplit(job.datasetSplit)}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-[11px]" title={job.userWallet}>
                          {job.userWallet ? shortenHash(job.userWallet, 6, 4) : shortenHash(job.userId, 6, 4)}
                        </td>
                        <td className="py-2.5 pr-3 text-[11px]">
                          <div>{formatDateRange(job.windowStartMs, job.windowEndMs)}</div>
                          <div className="text-[10px] text-terminal-muted">
                            {cfg.initialEquityUsdc} USDC · {cfg.leverage}x
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono text-[11px]">
                          {sum.blind ? (
                            <>
                              <div className={`font-semibold ${pctTone(sum.blind.totalReturnPct)}`}>
                                {formatPct(sum.blind.totalReturnPct)}
                              </div>
                              <div className="text-[10px] text-terminal-muted">
                                回撤 {Number(sum.blind.maxDrawdownPct).toFixed(2)}%
                              </div>
                            </>
                          ) : (
                            <span className="text-terminal-muted">—</span>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 text-right font-mono text-[11px]">
                          {cfg.useModel && sum.model ? (
                            <>
                              <div className={`font-semibold ${pctTone(sum.model.totalReturnPct)}`}>
                                {formatPct(sum.model.totalReturnPct)}
                              </div>
                              <div className={`text-[10px] ${pctTone(sum.alphaReturnPct)}`}>
                                超额 {formatPct(sum.alphaReturnPct)}
                              </div>
                            </>
                          ) : (
                            <span className="text-terminal-muted">仅盲跟</span>
                          )}
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusBadge
                            tone={jobStatusTone(job.status)}
                            label={formatBacktestStatus(job.status)}
                          />
                        </td>
                        <td className="py-2.5 pr-2 text-right font-mono text-[11px] text-terminal-muted">
                          {formatTimestamp(job.completedAtMs || job.updatedAtMs)}
                        </td>
                        <td className="py-2.5 text-right text-terminal-muted">
                          {expanded ? (
                            <ChevronUp className="h-3.5 w-3.5 inline" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5 inline" />
                          )}
                        </td>
                      </tr>
                      {expanded && (
                        <tr key={`${job.jobId}-detail`} className="bg-ops-canvas/70">
                          <td colSpan={8} className="px-4 py-3">
                            <div className="grid gap-3 md:grid-cols-2 text-xs">
                              <div className="rounded-lg border border-ops-border bg-ops-panel p-3 space-y-2">
                                <div className="text-[11px] font-semibold text-terminal-text">
                                  参数配置快照
                                </div>
                                <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                                  <div>
                                    <dt className="text-terminal-muted">资金模式</dt>
                                    <dd className="text-terminal-text">
                                      {formatCopyMode(cfg.sizingMode)}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">单笔保证金</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {cfg.fixedMarginUsdc} USDC
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">止损阈值</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {cfg.stopLossPct
                                        ? `${(Number(cfg.stopLossPct) * 100).toFixed(1)}%`
                                        : "未设置"}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">K 线周期</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {cfg.candleInterval}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">最大滑点上限</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {cfg.maxSlippageBps > 0 ? `${cfg.maxSlippageBps} 基点` : "—"}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">模拟执行延迟</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {cfg.executionLatencyMs > 0
                                        ? `${(cfg.executionLatencyMs / 1000).toFixed(1)} 秒`
                                        : "—"}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">风险偏好</dt>
                                    <dd className="text-terminal-text">
                                      {formatRiskPreference(cfg.riskPreference)}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">数据网络</dt>
                                    <dd className="text-terminal-text">
                                      {formatNetworkLabel(job.network)}
                                    </dd>
                                  </div>
                                </dl>
                              </div>

                              <div className="rounded-lg border border-ops-border bg-ops-panel p-3 space-y-2">
                                <div className="text-[11px] font-semibold text-terminal-text">
                                  盲跟与 AI 决策效果对比
                                </div>
                                <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                                  <div>
                                    <dt className="text-terminal-muted">盲跟期末权益 / 交易数</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {sum.blind
                                        ? `${Number(sum.blind.finalEquityUsdc).toFixed(2)} USDC / ${sum.blind.tradeCount} 笔`
                                        : "—"}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">决策期末权益 / 交易数</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {sum.model
                                        ? `${Number(sum.model.finalEquityUsdc).toFixed(2)} USDC / ${sum.model.tradeCount} 笔`
                                        : "未启用"}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">模型调用 / 缓存命中</dt>
                                    <dd className="font-mono text-ops-teal">
                                      {formatNumber(sum.modelCalls)} 次 /{" "}
                                      {formatNumber(sum.cacheHits)} 命中
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-terminal-muted">降级跳过次数</dt>
                                    <dd className="font-mono text-terminal-text">
                                      {formatNumber(sum.degradedCalls)} 次
                                    </dd>
                                  </div>
                                </dl>
                                {job.errorMessage && (
                                  <div className="rounded border border-ops-p0/40 bg-ops-p0/10 px-2.5 py-1.5 text-[11px] text-ops-p0">
                                    失败原因：{job.errorMessage}
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {page && (currentOffset > 0 || page.hasMore) && (
          <div className="flex items-center justify-between pt-2 text-xs">
            <span className="text-terminal-muted ops-tabular">
              当前显示第 {currentOffset + 1} – {currentOffset + jobs.length} 条（共{" "}
              {formatNumber(page.totalCount)} 条）
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                disabled={currentOffset <= 0}
                onClick={() =>
                  onFilterChange({
                    ...filter,
                    cursor: String(Math.max(0, currentOffset - pageSize)),
                  })
                }
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一页
              </Button>
              <Button
                variant="secondary"
                disabled={!page.hasMore}
                onClick={() =>
                  onFilterChange({
                    ...filter,
                    cursor: page.nextCursor || String(currentOffset + pageSize),
                  })
                }
              >
                下一页
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
