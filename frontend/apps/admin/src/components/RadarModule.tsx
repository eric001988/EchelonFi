import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { Filter, Play, Radar, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import type {
  CandidateStatus,
  ConfirmDialogRequest,
  NetworkModeLabel,
  RadarCandidateView,
  RulesetView,
} from "../lib/adminTypes.js";
import { formatTimestamp, shortenHash, validateJsonObject } from "../lib/adminUtils.js";

export interface RadarModuleProps {
  readonly rulesets: readonly RulesetView[];
  readonly candidates: readonly RadarCandidateView[];
  readonly canMutate?: boolean;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onTriggerRescore: (params: {
    signalNetwork: NetworkModeLabel;
    rulesetHash: string;
    reason: string;
  }) => Promise<void>;
}

const CANDIDATE_FILTERS: readonly {
  readonly id: "all" | CandidateStatus;
  readonly label: string;
}[] = [
  { id: "all", label: "全部" },
  { id: "pending", label: "待评" },
  { id: "active", label: "活跃" },
  { id: "eliminated", label: "已淘汰" },
];

export function RadarModule({
  rulesets,
  candidates,
  canMutate = true,
  onRequestConfirm,
  onTriggerRescore,
}: RadarModuleProps) {
  const [statusFilter, setStatusFilter] = useState<"all" | CandidateStatus>("all");
  const [network, setNetwork] = useState<NetworkModeLabel>("NETWORK_MODE_MAINNET");
  const activeRuleset = rulesets.find((r) => r.status === "active") ?? rulesets[0];
  const [selectedHash, setSelectedHash] = useState<string>(activeRuleset?.rulesetHash ?? "");
  // 切换至 live 数据源后派生有效哈希，杜绝沿用旧/空 state。
  const effectiveHash = rulesets.some((r) => r.rulesetHash === selectedHash)
    ? selectedHash
    : (activeRuleset?.rulesetHash ?? "");

  const filtered =
    statusFilter === "all" ? candidates : candidates.filter((c) => c.status === statusFilter);

  const weightsParsed = activeRuleset
    ? validateJsonObject(activeRuleset.copyabilityWeightsJson)
    : null;
  const weightEntries =
    weightsParsed?.valid && weightsParsed.parsed
      ? Object.entries(weightsParsed.parsed).map(([k, v]) => ({ key: k, value: Number(v) || 0 }))
      : [];

  const handleOpenRescore = () => {
    const hash = effectiveHash;
    if (!canMutate || !hash) return;
    onRequestConfirm({
      title: "手动触发锦鲤雷达全量复算",
      description:
        "将向 CMD_WORK 投递 cmd.radar.rescore 异步任务，按所选规则集重新计算候选池评分与淘汰标记。",
      tone: "warning",
      confirmLabel: "确认触发复算",
      requireReason: true,
      defaultReason: "管理员手工触发周期复算核验",
      summaryLines: [
        {
          label: "目标网络",
          value: network === "NETWORK_MODE_MAINNET" ? "主网 (MAINNET)" : "测试网 (TESTNET)",
        },
        { label: "规则集 Hash", value: shortenHash(hash, 12, 8) },
      ],
      onConfirm: async (reason) => {
        await onTriggerRescore({ signalNetwork: network, rulesetHash: hash, reason });
      },
    });
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-3">
        <Card
          title="活跃筛选规则集与权重参数"
          action={<StatusBadge tone="online" label={activeRuleset?.status ?? "active"} />}
          className="xl:col-span-2 border-ops-border bg-ops-panel"
        >
          {activeRuleset ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-terminal-text">{activeRuleset.name}</h3>
                  <p className="mt-1 text-xs text-terminal-muted">{activeRuleset.description}</p>
                </div>
                <span className="rounded border border-ops-border bg-ops-canvas px-2 py-1 font-mono text-[11px] text-ops-teal">
                  {shortenHash(activeRuleset.rulesetHash, 12, 8)}
                </span>
              </div>

              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-medium text-terminal-muted">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-ops-teal" />
                  <span>可跟性评分权重分布</span>
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {weightEntries.map((item) => (
                    <div
                      key={item.key}
                      className="rounded border border-ops-border bg-ops-canvas px-3 py-2 space-y-1.5"
                    >
                      <div className="flex items-center justify-between font-mono text-xs ops-tabular">
                        <span className="text-terminal-muted">{item.key}</span>
                        <span className="font-semibold text-ops-teal">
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

              <div className="grid gap-3 md:grid-cols-2">
                <div className="rounded border border-ops-border bg-ops-canvas p-3">
                  <div className="mb-1.5 font-mono text-[11px] text-terminal-muted">
                    预筛配置 (pre_filter)
                  </div>
                  <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed text-terminal-text">
                    {activeRuleset.preFilterConfigJson}
                  </pre>
                </div>
                <div className="rounded border border-ops-border bg-ops-canvas p-3">
                  <div className="mb-1.5 font-mono text-[11px] text-terminal-muted">
                    反作弊阈值 (anti_cheat)
                  </div>
                  <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed text-terminal-text">
                    {activeRuleset.antiCheatThresholdsJson}
                  </pre>
                </div>
              </div>
            </div>
          ) : (
            <p className="text-xs text-terminal-muted">暂无活跃规则集。</p>
          )}
        </Card>

        <Card
          title="手动触发复算任务"
          action={<Radar className="h-4 w-4 text-ops-p1" />}
          className="border-ops-border bg-ops-panel flex flex-col justify-between gap-4"
        >
          <div className="space-y-3 text-xs">
            <div className="space-y-1">
              <label htmlFor="radar-network-select" className="block text-terminal-muted">
                信号网络
              </label>
              <select
                id="radar-network-select"
                value={network}
                onChange={(e) => setNetwork(e.target.value as NetworkModeLabel)}
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
              >
                <option value="NETWORK_MODE_MAINNET">主网 (NETWORK_MODE_MAINNET)</option>
                <option value="NETWORK_MODE_TESTNET">测试网 (NETWORK_MODE_TESTNET)</option>
              </select>
            </div>
            <div className="space-y-1">
              <label htmlFor="radar-ruleset-select" className="block text-terminal-muted">
                目标规则集
              </label>
              <select
                id="radar-ruleset-select"
                value={effectiveHash}
                onChange={(e) => setSelectedHash(e.target.value)}
                disabled={rulesets.length === 0}
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none disabled:opacity-60"
              >
                {rulesets.length === 0 && <option value="">暂无可选规则集</option>}
                {rulesets.map((r) => (
                  <option key={r.rulesetHash} value={r.rulesetHash}>
                    [{r.status}] {r.name} ({shortenHash(r.rulesetHash, 8, 4)})
                  </option>
                ))}
              </select>
            </div>
            <p className="leading-relaxed text-terminal-muted">
              复算任务以异步队列执行并携带幂等键（当前控制台暂未内置{" "}
              <span className="font-mono text-terminal-text">WatchJobLogs</span> 实时日志视图）。
            </p>
          </div>

          <Button
            variant="primary"
            className="w-full"
            onClick={handleOpenRescore}
            disabled={!canMutate || !effectiveHash}
          >
            <Play className="h-3.5 w-3.5" />
            {canMutate ? "触发雷达复算" : "登录后可触发复算"}
          </Button>
        </Card>
      </div>

      <Card
        title="锦鲤候选池队列与淘汰审计"
        action={
          <div className="flex items-center gap-1.5">
            <Filter className="h-3.5 w-3.5 text-terminal-muted" />
            {CANDIDATE_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setStatusFilter(f.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  statusFilter === f.id
                    ? "bg-ops-teal/20 text-ops-teal border border-ops-teal/40"
                    : "border border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        }
        className="border-ops-border bg-ops-panel"
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[780px] text-left font-mono text-xs ops-tabular">
            <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
              <tr>
                <th className="py-2 pr-4 font-medium">候选地址</th>
                <th className="py-2 pr-4 font-medium">队列状态</th>
                <th className="py-2 pr-4 font-medium">风格</th>
                <th className="py-2 pr-4 text-right font-medium">近 7 日笔数</th>
                <th className="py-2 pr-4 text-right font-medium">胜率</th>
                <th className="py-2 pr-4 text-right font-medium">可跟性分</th>
                <th className="py-2 pr-4 font-medium">淘汰原因 / 备注</th>
                <th className="py-2 text-right font-medium">最近评分时间</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ops-border/60">
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-6 text-center text-xs text-terminal-muted">
                    {candidates.length === 0
                      ? "暂无后端数据 / 待接入锦鲤候选池管理查询接口"
                      : "当前筛选下暂无候选记录。"}
                  </td>
                </tr>
              )}
              {filtered.map((c) => {
                const badgeTone =
                  c.status === "active" ? "online" : c.status === "pending" ? "pending" : "offline";
                const badgeLabel =
                  c.status === "active" ? "活跃" : c.status === "pending" ? "待评" : "已淘汰";
                return (
                  <tr key={c.traderAddress} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2.5 pr-4 text-terminal-text">
                      {shortenHash(c.traderAddress, 8, 6)}
                    </td>
                    <td className="py-2.5 pr-4">
                      <StatusBadge tone={badgeTone} label={badgeLabel} />
                    </td>
                    <td className="py-2.5 pr-4 text-terminal-text">{c.styleTag}</td>
                    <td className="py-2.5 pr-4 text-right text-terminal-text">{c.trades7d}</td>
                    <td className="py-2.5 pr-4 text-right text-terminal-text">
                      {c.winRatePct.toFixed(1)}%
                    </td>
                    <td className="py-2.5 pr-4 text-right font-semibold text-ops-teal">
                      {c.copyabilityScore.toFixed(1)}
                    </td>
                    <td className="py-2.5 pr-4 font-sans text-xs">
                      {c.eliminatedReason ? (
                        <span className="text-ops-p0">{c.eliminatedReason}</span>
                      ) : (
                        <span className="text-terminal-muted">—</span>
                      )}
                    </td>
                    <td className="py-2.5 text-right text-terminal-muted">
                      {formatTimestamp(c.lastScoredAtMs)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
