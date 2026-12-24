import { Button, Card, StatusBadge } from "@echelonfi/ui";
import {
  ChevronLeft,
  ChevronRight,
  History,
  Play,
  Radar,
  Search,
  SlidersHorizontal,
  Users,
} from "lucide-react";
import { useState } from "react";
import {
  formatAntiCheatStatus,
  formatBackfillStatus,
  formatDiscoverySource,
  formatFollowDirection,
  formatPoolEventType,
  formatRadarReason,
  formatRulesetName,
  formatRulesetWeightKey,
  formatServiceName,
  formatWhaleStatus,
} from "../lib/adminLabels.js";
import type {
  ConfirmDialogRequest,
  NetworkModeLabel,
  PagedResult,
  RadarCandidateAdminView,
  RadarFunnelView,
  RadarPoolEventView,
  RulesetView,
} from "../lib/adminTypes.js";
import {
  formatNumber,
  formatTimestamp,
  shortenHash,
  validateJsonObject,
} from "../lib/adminUtils.js";
import { ProgressTrack } from "./ProgressTrack.js";
import { RadarFunnelChart, type RadarFunnelStageFilter } from "./RadarFunnelChart.js";

export type RadarTab = "candidates" | "events" | "rulesets";

export interface RadarCandidateFilterState {
  readonly backfillStatus: string;
  readonly antiCheatStatus: string;
  readonly source: string;
  readonly addressQuery: string;
  readonly cursor: string;
}

export interface RadarEventFilterState {
  readonly eventType: string;
  readonly addressQuery: string;
  readonly cursor: string;
}

export interface RadarModuleProps {
  readonly rulesets: readonly RulesetView[];
  readonly funnel: RadarFunnelView | null;
  readonly candidatesPage: PagedResult<RadarCandidateAdminView>;
  readonly poolEventsPage: PagedResult<RadarPoolEventView>;
  readonly candidateFilter?: RadarCandidateFilterState;
  readonly eventFilter?: RadarEventFilterState;
  readonly onCandidateFilterChange?: (next: RadarCandidateFilterState) => void;
  readonly onEventFilterChange?: (next: RadarEventFilterState) => void;
  readonly canMutate?: boolean;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onTriggerRescore: (params: {
    signalNetwork: NetworkModeLabel;
    rulesetHash: string;
    reason: string;
  }) => Promise<void>;
}

const DEFAULT_CAND_FILTER: RadarCandidateFilterState = {
  backfillStatus: "",
  antiCheatStatus: "",
  source: "",
  addressQuery: "",
  cursor: "",
};

const DEFAULT_EVT_FILTER: RadarEventFilterState = {
  eventType: "",
  addressQuery: "",
  cursor: "",
};

export function RadarModule({
  rulesets,
  funnel,
  candidatesPage,
  poolEventsPage,
  candidateFilter,
  eventFilter,
  onCandidateFilterChange,
  onEventFilterChange,
  canMutate = true,
  onRequestConfirm,
  onTriggerRescore,
}: RadarModuleProps) {
  const [tab, setTab] = useState<RadarTab>("candidates");
  const [network, setNetwork] = useState<NetworkModeLabel>("NETWORK_MODE_MAINNET");
  const [localCandFilter, setLocalCandFilter] =
    useState<RadarCandidateFilterState>(DEFAULT_CAND_FILTER);
  const [localEvtFilter, setLocalEvtFilter] = useState<RadarEventFilterState>(DEFAULT_EVT_FILTER);
  const [selectedRejectReason, setSelectedRejectReason] = useState("");
  const [candCursorStack, setCandCursorStack] = useState<string[]>([]);
  const [evtCursorStack, setEvtCursorStack] = useState<string[]>([]);

  const cf = candidateFilter ?? localCandFilter;
  const ef = eventFilter ?? localEvtFilter;

  const updateCandFilter = (patch: Partial<RadarCandidateFilterState>) => {
    const next: RadarCandidateFilterState = { ...cf, ...patch };
    setLocalCandFilter(next);
    onCandidateFilterChange?.(next);
  };

  const updateEvtFilter = (patch: Partial<RadarEventFilterState>) => {
    const next: RadarEventFilterState = { ...ef, ...patch };
    setLocalEvtFilter(next);
    onEventFilterChange?.(next);
  };

  const activeRuleset = rulesets.find((r) => r.status === "active") ?? rulesets[0];
  const [selectedHash, setSelectedHash] = useState<string>(activeRuleset?.rulesetHash ?? "");
  const effectiveHash = rulesets.some((r) => r.rulesetHash === selectedHash)
    ? selectedHash
    : (activeRuleset?.rulesetHash ?? "");

  const weightsParsed = activeRuleset
    ? validateJsonObject(activeRuleset.copyabilityWeightsJson)
    : null;
  const weightEntries =
    weightsParsed?.valid && weightsParsed.parsed
      ? Object.entries(weightsParsed.parsed).map(([k, v]) => ({ key: k, value: Number(v) || 0 }))
      : [];

  const l2Done = funnel ? funnel.l2Pruned + funnel.l2Passed + funnel.backfilled : 0;
  const l2Total = funnel ? funnel.totalCandidates : 0;

  const displayedCandidates = selectedRejectReason
    ? candidatesPage.items.filter((c) => c.primaryReason.includes(selectedRejectReason))
    : candidatesPage.items;

  const handleStageSelect = (stageFilter: RadarFunnelStageFilter) => {
    setSelectedRejectReason("");
    setCandCursorStack([]);
    updateCandFilter({
      backfillStatus: stageFilter.backfillStatus ?? "",
      antiCheatStatus: stageFilter.antiCheatStatus ?? "",
      cursor: "",
    });
    setTab("candidates");
  };

  const handleOpenRescore = () => {
    if (!canMutate || !effectiveHash) return;
    onRequestConfirm({
      title: "手动触发锦鲤雷达全量复算",
      description: "将提交后台重算任务，按照当前所选规则重新评估全部候选交易者的入选资格。",
      tone: "warning",
      confirmLabel: "确认开始复算",
      requireReason: true,
      defaultReason: "管理员手工触发周期复算核验",
      summaryLines: [
        {
          label: "目标网络",
          value: network === "NETWORK_MODE_MAINNET" ? "正式主网" : "联调测试网",
        },
        { label: "规则名称", value: formatRulesetName(activeRuleset?.name ?? "") },
      ],
      onConfirm: async (reason) => {
        await onTriggerRescore({ signalNetwork: network, rulesetHash: effectiveHash, reason });
      },
    });
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-3 lg:grid-cols-2">
        <ProgressTrack
          label="候选交易者初筛清理进度"
          subtitle={formatServiceName("trade-collector")}
          completed={l2Done}
          denominator={l2Total}
          hasDenominator={l2Total > 0}
          unit="人"
          status={l2Total === 0 ? "idle" : l2Done >= l2Total ? "completed" : "running"}
        />
        <ProgressTrack
          label="本轮锦鲤池自动复算进度"
          subtitle={formatServiceName("radar-worker")}
          completed={funnel?.rescoreProgressDone ?? 0}
          denominator={funnel?.rescoreProgressTotal ?? 0}
          hasDenominator={Boolean(funnel && funnel.rescoreProgressTotal > 0)}
          unit="人"
          status={funnel?.rescoreState ?? "idle"}
          ratePerMin={funnel?.rescoreRatePerMin ?? 0}
        />
      </div>

      <RadarFunnelChart
        funnel={funnel}
        activeRejectReason={selectedRejectReason}
        onSelectStage={handleStageSelect}
        onSelectRejectReason={(reason) => {
          setSelectedRejectReason(reason);
          setTab("candidates");
        }}
      />

      <div className="flex flex-wrap items-center gap-1.5 border-b border-ops-border pb-3">
        {(
          [
            {
              id: "candidates",
              label: `候选交易者 (${formatNumber(candidatesPage.totalCount)})`,
              icon: Users,
            },
            {
              id: "events",
              label: `名单变动记录 (${formatNumber(poolEventsPage.totalCount)})`,
              icon: History,
            },
            { id: "rulesets", label: "筛选规则与手动复算", icon: SlidersHorizontal },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                active
                  ? "border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                  : "border-ops-border bg-ops-panel text-terminal-muted hover:text-terminal-text"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === "candidates" && (
        <Card
          title="候选交易者名单与淘汰原因"
          action={
            <div className="flex flex-wrap items-center gap-2">
              {selectedRejectReason && (
                <button
                  type="button"
                  onClick={() => setSelectedRejectReason("")}
                  title="仅在当前页已加载的 30 条记录中筛选高亮"
                  className="rounded border border-ops-p1/45 bg-ops-p1/15 px-2 py-0.5 text-[11px] text-ops-p1 cursor-pointer"
                >
                  当前页筛选：{formatRadarReason(selectedRejectReason)} ×
                </button>
              )}
              <select
                value={cf.backfillStatus}
                onChange={(e) => {
                  setCandCursorStack([]);
                  updateCandFilter({ backfillStatus: e.target.value, cursor: "" });
                }}
                aria-label="筛选阶段"
                className="rounded border border-ops-border-strong bg-ops-canvas px-2 py-1 text-[11px] text-terminal-text"
              >
                <option value="">全部阶段</option>
                <option value="discovered">待初筛</option>
                <option value="l2_pruned">初筛淘汰</option>
                <option value="l2_passed">初筛通过（待回补）</option>
                <option value="backfilled">已回补</option>
              </select>
              <select
                value={cf.antiCheatStatus}
                onChange={(e) => {
                  setCandCursorStack([]);
                  updateCandFilter({ antiCheatStatus: e.target.value, cursor: "" });
                }}
                aria-label="校验结果筛选"
                className="rounded border border-ops-border-strong bg-ops-canvas px-2 py-1 text-[11px] text-terminal-text"
              >
                <option value="">全部校验结果</option>
                <option value="passed">校验通过</option>
                <option value="pending">待评估</option>
                <option value="rejected_inactive">不活跃淘汰</option>
                <option value="rejected_mm">疑似做市商</option>
                <option value="rejected_arb_hedge">套利/对冲淘汰</option>
                <option value="rejected_floating_loss">深度浮亏淘汰</option>
                <option value="rejected_mediocre_noise">无优势淘汰</option>
                <option value="rejected_lucky_sparse">样本过少淘汰</option>
              </select>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1.5 h-3.5 w-3.5 text-terminal-muted" />
                <input
                  type="text"
                  value={cf.addressQuery}
                  onChange={(e) => {
                    setCandCursorStack([]);
                    updateCandFilter({ addressQuery: e.target.value, cursor: "" });
                  }}
                  placeholder="搜索钱包地址…"
                  className="w-40 rounded border border-ops-border-strong bg-ops-canvas pl-7 pr-2 py-1 text-[11px] text-terminal-text focus:border-ops-teal focus:outline-none"
                />
              </div>
            </div>
          }
          className="border-ops-border bg-ops-panel"
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-left text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                <tr>
                  <th className="py-2 pr-3 font-medium">钱包地址</th>
                  <th className="py-2 pr-3 font-medium">发现来源</th>
                  <th className="py-2 pr-3 font-medium">当前阶段</th>
                  <th className="py-2 pr-3 font-medium">校验结果</th>
                  <th className="py-2 pr-3 font-medium">跟单方向</th>
                  <th className="py-2 pr-3 text-right font-medium">近 90 天成交</th>
                  <th className="py-2 pr-3 text-right font-medium">可跟性分</th>
                  <th className="py-2 pr-3 font-medium">主要原因</th>
                  <th className="py-2 text-right font-medium">最近评估时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {displayedCandidates.length === 0 && (
                  <tr>
                    <td colSpan={9} className="py-6 text-center text-xs text-terminal-muted">
                      当前筛选下暂无候选交易者记录。
                    </td>
                  </tr>
                )}
                {displayedCandidates.map((c) => (
                  <tr key={`${c.network}-${c.address}`} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2 pr-3 font-mono text-terminal-text">
                      {shortenHash(c.address, 8, 6)}
                    </td>
                    <td className="py-2 pr-3 text-terminal-muted">
                      {formatDiscoverySource(c.discoverySource)}
                    </td>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={
                          c.backfillStatus === "backfilled"
                            ? "online"
                            : c.backfillStatus === "l2_pruned"
                              ? "offline"
                              : "pending"
                        }
                        label={formatBackfillStatus(c.backfillStatus)}
                      />
                    </td>
                    <td className="py-2 pr-3 text-terminal-text">
                      {formatAntiCheatStatus(c.antiCheatStatus)}
                    </td>
                    <td className="py-2 pr-3">
                      {c.followDirection === "forward" ? (
                        <span className="text-ops-ok font-semibold">锦鲤（正向）</span>
                      ) : c.followDirection === "reverse" ? (
                        <span className="text-ops-p1 font-semibold">明灯（反向）</span>
                      ) : (
                        <span className="text-terminal-muted">—</span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono text-terminal-text">
                      {c.fillsCount90d}
                      {c.fillsTruncated ? "+" : ""} 笔
                    </td>
                    <td className="py-2 pr-3 text-right font-mono font-semibold text-ops-teal">
                      {c.copyabilityScore.toFixed(1)}
                    </td>
                    <td className="py-2 pr-3 text-xs">
                      {c.primaryReason ? (
                        <span className="text-ops-p0">{formatRadarReason(c.primaryReason)}</span>
                      ) : (
                        <span className="text-terminal-muted">—</span>
                      )}
                    </td>
                    <td className="py-2 text-right font-mono text-[11px] text-terminal-muted">
                      {c.lastEvaluatedAtMs ? formatTimestamp(c.lastEvaluatedAtMs) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-3 flex items-center justify-between border-t border-ops-border pt-3 text-[11px] text-terminal-muted">
            <span>
              本页 {displayedCandidates.length} 条 / 总计 {formatNumber(candidatesPage.totalCount)} 条
              {selectedRejectReason ? "（仅过滤当前页，翻页自动重置）" : ""}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                className="px-2.5 py-1 text-xs"
                disabled={candCursorStack.length === 0}
                onClick={() => {
                  const prev = candCursorStack[candCursorStack.length - 1] ?? "";
                  setSelectedRejectReason("");
                  setCandCursorStack((s) => s.slice(0, -1));
                  updateCandFilter({ cursor: prev });
                }}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一页
              </Button>
              <Button
                variant="secondary"
                className="px-2.5 py-1 text-xs"
                disabled={!candidatesPage.hasMore || !candidatesPage.nextCursor}
                onClick={() => {
                  setSelectedRejectReason("");
                  setCandCursorStack((s) => [...s, cf.cursor]);
                  updateCandFilter({ cursor: candidatesPage.nextCursor });
                }}
              >
                下一页
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </Card>
      )}

      {tab === "events" && (
        <Card
          title="锦鲤 / 明灯名单变动记录"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={ef.eventType}
                onChange={(e) => {
                  setEvtCursorStack([]);
                  updateEvtFilter({ eventType: e.target.value, cursor: "" });
                }}
                aria-label="变动类型筛选"
                className="rounded border border-ops-border-strong bg-ops-canvas px-2 py-1 text-[11px] text-terminal-text"
              >
                <option value="">全部变动</option>
                <option value="promoted">新晋入选</option>
                <option value="reinstated">重新入选</option>
                <option value="demoted">表现退化降级</option>
                <option value="eliminated">移出名单</option>
                <option value="direction_changed">跟单方向切换</option>
              </select>
              <input
                type="text"
                value={ef.addressQuery}
                onChange={(e) => {
                  setEvtCursorStack([]);
                  updateEvtFilter({ addressQuery: e.target.value, cursor: "" });
                }}
                placeholder="筛选钱包地址…"
                className="w-40 rounded border border-ops-border-strong bg-ops-canvas px-2.5 py-1 text-[11px] text-terminal-text focus:border-ops-teal focus:outline-none"
              />
            </div>
          }
          className="border-ops-border bg-ops-panel"
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-left text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                <tr>
                  <th className="py-2 pr-3 font-medium">变动时间</th>
                  <th className="py-2 pr-3 font-medium">钱包地址</th>
                  <th className="py-2 pr-3 font-medium">变动类型</th>
                  <th className="py-2 pr-3 font-medium">状态变化</th>
                  <th className="py-2 pr-3 font-medium">方向变化</th>
                  <th className="py-2 font-medium">原因说明</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {poolEventsPage.items.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-xs text-terminal-muted">
                      暂无名单变动记录。
                    </td>
                  </tr>
                )}
                {poolEventsPage.items.map((ev) => (
                  <tr key={ev.eventId} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2 pr-3 font-mono text-[11px] text-terminal-muted">
                      {formatTimestamp(ev.createdAtMs)}
                    </td>
                    <td className="py-2 pr-3 font-mono text-terminal-text">
                      {shortenHash(ev.address, 8, 6)}
                    </td>
                    <td className="py-2 pr-3">
                      <StatusBadge
                        tone={
                          ev.eventType === "entered" ||
                          ev.eventType === "promoted" ||
                          ev.eventType === "reinstated"
                            ? "online"
                            : ev.eventType === "eliminated"
                              ? "offline"
                              : "degraded"
                        }
                        label={formatPoolEventType(ev.eventType)}
                      />
                    </td>
                    <td className="py-2 pr-3 text-terminal-text">
                      {formatWhaleStatus(ev.fromStatus)} → {formatWhaleStatus(ev.toStatus)}
                    </td>
                    <td className="py-2 pr-3 text-ops-teal">
                      {formatFollowDirection(ev.fromDirection)} →{" "}
                      {formatFollowDirection(ev.toDirection)}
                    </td>
                    <td className="py-2 text-xs text-terminal-muted">
                      {formatRadarReason(ev.primaryReason)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex items-center justify-between border-t border-ops-border pt-3 text-[11px] text-terminal-muted">
            <span>
              本页 {poolEventsPage.items.length} 条 / 总计 {formatNumber(poolEventsPage.totalCount)} 条
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                className="px-2.5 py-1 text-xs"
                disabled={evtCursorStack.length === 0}
                onClick={() => {
                  const prev = evtCursorStack[evtCursorStack.length - 1] ?? "";
                  setEvtCursorStack((s) => s.slice(0, -1));
                  updateEvtFilter({ cursor: prev });
                }}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一页
              </Button>
              <Button
                variant="secondary"
                className="px-2.5 py-1 text-xs"
                disabled={!poolEventsPage.hasMore || !poolEventsPage.nextCursor}
                onClick={() => {
                  setEvtCursorStack((s) => [...s, ef.cursor]);
                  updateEvtFilter({ cursor: poolEventsPage.nextCursor });
                }}
              >
                下一页
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </Card>
      )}

      {tab === "rulesets" && (
        <div className="grid gap-4 xl:grid-cols-3">
          <Card
            title="当前生效筛选规则与评分权重"
            action={
              <StatusBadge
                tone="online"
                label={activeRuleset?.status === "active" ? "生效中" : activeRuleset?.status ?? "生效中"}
              />
            }
            className="xl:col-span-2 border-ops-border bg-ops-panel"
          >
            {activeRuleset ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-terminal-text">
                      {formatRulesetName(activeRuleset.name)}
                    </h3>
                    <p className="mt-1 text-xs text-terminal-muted">{activeRuleset.description}</p>
                  </div>
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {weightEntries.map((item) => (
                    <div
                      key={item.key}
                      className="rounded border border-ops-border bg-ops-canvas px-3 py-2 space-y-1.5"
                    >
                      <div className="flex items-center justify-between text-xs ops-tabular">
                        <span className="text-terminal-muted">
                          {formatRulesetWeightKey(item.key)}
                        </span>
                        <span className="font-mono font-semibold text-ops-teal">
                          {(item.value * 100).toFixed(0)}%
                        </span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-ops-panel-alt">
                        <div
                          className="h-full bg-ops-teal"
                          style={{ width: `${Math.min(100, Math.max(2, item.value * 100))}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-terminal-muted">暂无活跃筛选规则。</p>
            )}
          </Card>

          <Card
            title="手动触发全量复算"
            action={<Radar className="h-4 w-4 text-ops-p1" />}
            className="border-ops-border bg-ops-panel flex flex-col justify-between gap-4"
          >
            <div className="space-y-3 text-xs">
              <div className="space-y-1">
                <label htmlFor="radar-network-select" className="block text-terminal-muted">
                  行情与交易数据来源网络
                </label>
                <select
                  id="radar-network-select"
                  value={network}
                  onChange={(e) => setNetwork(e.target.value as NetworkModeLabel)}
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text"
                >
                  <option value="NETWORK_MODE_MAINNET">正式主网（推荐）</option>
                  <option value="NETWORK_MODE_TESTNET">联调测试网</option>
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor="radar-ruleset-select" className="block text-terminal-muted">
                  使用筛选规则
                </label>
                <select
                  id="radar-ruleset-select"
                  value={effectiveHash}
                  onChange={(e) => setSelectedHash(e.target.value)}
                  disabled={rulesets.length === 0}
                  className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text disabled:opacity-60"
                >
                  {rulesets.length === 0 && <option value="">暂无可选规则</option>}
                  {rulesets.map((r) => (
                    <option key={r.rulesetHash} value={r.rulesetHash}>
                      {formatRulesetName(r.name)}（{r.status === "active" ? "生效中" : "历史规则"}）
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <Button
              variant="primary"
              className="w-full"
              onClick={handleOpenRescore}
              disabled={!canMutate || !effectiveHash}
            >
              <Play className="h-3.5 w-3.5" />
              {canMutate ? "立即触发复算" : "登录后可触发复算"}
            </Button>
          </Card>
        </div>
      )}
    </div>
  );
}
