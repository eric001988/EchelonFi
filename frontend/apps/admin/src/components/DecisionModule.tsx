import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { CheckCircle2, Cpu, Gauge, Layers, Sparkles } from "lucide-react";
import { useState } from "react";
import type {
  ConfirmDialogRequest,
  GeminiQuotaView,
  PromptCacheEntryView,
  PromptSkillView,
} from "../lib/adminTypes.js";
import { formatBytes, formatNumber, formatTimestamp, shortenHash } from "../lib/adminUtils.js";

export interface DecisionModuleProps {
  readonly skills: readonly PromptSkillView[];
  readonly cacheEntries: readonly PromptCacheEntryView[];
  readonly quota: GeminiQuotaView | null;
  readonly canMutate?: boolean;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onActivateSkill: (skill: PromptSkillView, reason: string) => Promise<void>;
}

export function DecisionModule({
  skills,
  cacheEntries,
  quota,
  canMutate = true,
  onRequestConfirm,
  onActivateSkill,
}: DecisionModuleProps) {
  const activeSkill = skills.find((s) => s.isActive) ?? skills[0];
  const [selectedId, setSelectedId] = useState<string>(activeSkill?.skillId ?? "");
  const viewedSkill = skills.find((s) => s.skillId === selectedId) ?? activeSkill;

  const quotaPct =
    quota && quota.dailyLimit > 0
      ? Math.min(100, (quota.usedRequests / quota.dailyLimit) * 100)
      : 0;
  const quotaBarClass = quotaPct >= 90 ? "bg-ops-p0" : quotaPct >= 75 ? "bg-ops-p1" : "bg-ops-teal";

  const handleActivate = (skill: PromptSkillView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `切换活跃 Prompt Skill：${skill.title}`,
      description: "激活后决策引擎将使用该模板内容摘要作为新的推理基线，旧缓存仍保留以便审计回放。",
      tone: "warning",
      confirmLabel: "确认切换模板",
      expectedDigest: skill.skillDigest,
      digestLabel: "目标 skill_digest 核验",
      requireReason: true,
      defaultReason: `切换活跃决策模板至 ${skill.skillId}`,
      summaryLines: [
        { label: "Skill ID", value: skill.skillId },
        { label: "模板摘要", value: shortenHash(skill.skillDigest, 12, 8) },
      ],
      onConfirm: async (reason) => {
        await onActivateSkill(skill, reason);
      },
    });
  };

  return (
    <div className="space-y-4">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-2">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>Gemini UTC 自然日配额</span>
            <Gauge className="h-4 w-4 text-ops-p1" />
          </div>
          <div className="flex items-baseline justify-between font-mono ops-tabular">
            <span className="text-2xl font-semibold text-terminal-text">
              {quota ? `${quota.usedRequests}/${quota.dailyLimit}` : "—"}
            </span>
            {quota && (
              <span
                className={`text-xs font-semibold ${quotaPct >= 90 ? "text-ops-p0" : "text-ops-p1"}`}
              >
                {quotaPct.toFixed(1)}%
              </span>
            )}
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-ops-panel-alt">
            <div
              className={`h-full transition-all ${quotaBarClass}`}
              style={{ width: `${quotaPct}%` }}
            />
          </div>
          <div className="font-mono text-[11px] text-terminal-muted">
            {quota ? `UTC 日期：${quota.utcDate}` : "暂无后端数据 / 待接入配额接口"}
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>prompt_cache 命中率</span>
            <Sparkles className="h-4 w-4 text-ops-ok" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold ops-tabular text-ops-ok">
            {quota ? `${quota.cacheHitRatePct.toFixed(1)}%` : "—"}
          </div>
          <div className="mt-1 font-mono text-[11px] ops-tabular text-terminal-muted">
            {quota ? `累计命中：${formatNumber(quota.totalHits)} 次` : "待接入汇总指标"}
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>缓存总条目数</span>
            <Layers className="h-4 w-4 text-ops-p2" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold ops-tabular text-terminal-text">
            {quota ? formatNumber(quota.totalCacheEntries) : "—"}
          </div>
          <div className="mt-1 font-mono text-[11px] text-terminal-muted">
            表：decision.prompt_cache
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>缓存占用体积</span>
            <Cpu className="h-4 w-4 text-ops-teal" />
          </div>
          <div className="mt-2 font-mono text-2xl font-semibold ops-tabular text-ops-teal">
            {quota ? formatBytes(quota.totalCacheBytes) : "—"}
          </div>
          <div className="mt-1 font-mono text-[11px] text-terminal-muted">
            活跃 Skill：{activeSkill?.skillId ?? "—"}
          </div>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-5">
        <Card
          title="Prompt Skill 模板列表"
          className="xl:col-span-2 border-ops-border bg-ops-panel"
        >
          <div className="space-y-2.5">
            {skills.length === 0 && (
              <p className="py-6 text-center text-xs text-terminal-muted">
                暂无 Prompt Skill 模板数据。
              </p>
            )}
            {skills.map((skill) => {
              const selected = viewedSkill?.skillId === skill.skillId;
              return (
                <div
                  key={skill.skillId}
                  className={`rounded-lg border p-3 transition-colors ${
                    selected
                      ? "border-ops-teal/60 bg-ops-teal/5"
                      : "border-ops-border bg-ops-canvas hover:border-ops-border-strong"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(skill.skillId)}
                    className="w-full text-left cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-terminal-text">
                        {skill.title}
                      </span>
                      <StatusBadge
                        tone={skill.isActive ? "online" : "pending"}
                        label={skill.isActive ? "活跃" : "备选"}
                      />
                    </div>
                    <div className="mt-1.5 flex items-center justify-between font-mono text-[11px] text-terminal-muted">
                      <span>{skill.skillId}</span>
                      <span>{shortenHash(skill.skillDigest, 10, 6)}</span>
                    </div>
                  </button>
                  {!skill.isActive && (
                    <div className="mt-2.5 flex justify-end border-t border-ops-border/60 pt-2">
                      <Button
                        variant="secondary"
                        className="px-2.5 py-1 text-xs"
                        onClick={() => handleActivate(skill)}
                        disabled={!canMutate}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 text-ops-teal" />
                        {canMutate ? "切换为活跃模板" : "登录后可切换"}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>

        <Card
          title={viewedSkill ? `模板内容预览 · ${viewedSkill.title}` : "模板内容预览"}
          action={
            viewedSkill ? (
              <span className="font-mono text-[11px] text-ops-teal">
                {shortenHash(viewedSkill.skillDigest, 12, 8)}
              </span>
            ) : null
          }
          className="xl:col-span-3 border-ops-border bg-ops-panel"
        >
          {viewedSkill ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-terminal-muted">
                <span>ID：{viewedSkill.skillId}</span>
                <span>更新：{formatTimestamp(viewedSkill.updatedAtMs)}</span>
              </div>
              <pre className="max-h-72 overflow-auto rounded-lg border border-ops-border bg-ops-canvas p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-terminal-text">
                {viewedSkill.contentMarkdown}
              </pre>
            </div>
          ) : (
            <p className="text-xs text-terminal-muted">请选择一个 Skill 模板查看。</p>
          )}
        </Card>
      </div>

      <Card title="decision.prompt_cache 热门缓存条目" className="border-ops-border bg-ops-panel">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-left font-mono text-xs ops-tabular">
            <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
              <tr>
                <th className="py-2 pr-4 font-medium">Prompt Hash</th>
                <th className="py-2 pr-4 font-medium">模型</th>
                <th className="py-2 pr-4 font-medium">Questions Hash</th>
                <th className="py-2 pr-4 text-right font-medium">命中次数</th>
                <th className="py-2 pr-4 text-right font-medium">条目体积</th>
                <th className="py-2 text-right font-medium">最近命中</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ops-border/60">
              {cacheEntries.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-xs text-terminal-muted">
                    暂无后端缓存条目明细数据。
                  </td>
                </tr>
              )}
              {cacheEntries.map((entry) => (
                <tr key={entry.promptHash} className="hover:bg-ops-panel-alt/60">
                  <td className="py-2.5 pr-4 text-ops-teal">
                    {shortenHash(entry.promptHash, 12, 8)}
                  </td>
                  <td className="py-2.5 pr-4 text-terminal-text">{entry.modelName}</td>
                  <td className="py-2.5 pr-4 text-terminal-muted">
                    {shortenHash(entry.questionsHash, 8, 6)}
                  </td>
                  <td className="py-2.5 pr-4 text-right font-semibold text-ops-ok">
                    {formatNumber(entry.hitCount)}
                  </td>
                  <td className="py-2.5 pr-4 text-right text-terminal-text">
                    {entry.sizeBytes === null ? "—" : formatBytes(entry.sizeBytes)}
                  </td>
                  <td className="py-2.5 text-right text-terminal-muted">
                    {formatTimestamp(entry.lastHitAtMs)}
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
