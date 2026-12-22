import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { Check, FlaskConical, Plus, RotateCcw, ShieldAlert, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  ConfirmDialogRequest,
  ExperimentRoundView,
  ProposalStatus,
  ProposalView,
} from "../lib/adminTypes.js";
import { formatTimestamp, proposalStatusMeta, shortenHash } from "../lib/adminUtils.js";

export interface ReleaseProposalInput {
  readonly targetService: string;
  readonly targetVersion: string;
  readonly gitCommitSha: string;
  readonly prevCommitSha?: string;
  readonly title: string;
  readonly summary?: string;
}

const RELEASE_TARGET_SERVICES = [
  "radar-worker",
  "decision-worker",
  "backtest-service",
  "trade-collector",
  "whale-ingest",
  "intel-scraper",
  "copy-engine",
  "audit-logger",
  "outbox-relay",
  "account-vault",
  "ai-research-service",
] as const;

export interface ResearchModuleProps {
  readonly experiments: readonly ExperimentRoundView[];
  readonly proposals: readonly ProposalView[];
  readonly canMutate?: boolean;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onSubmitReleaseProposal?: (params: ReleaseProposalInput) => Promise<void>;
  readonly onApproveProposal: (params: {
    proposalId: string;
    expectedDigest: string;
    reason: string;
  }) => Promise<void>;
  readonly onRejectProposal: (params: { proposalId: string; reason: string }) => Promise<void>;
  readonly onRollbackProposal: (params: { proposalId: string; reason: string }) => Promise<void>;
}

const PROPOSAL_FILTERS: readonly { readonly id: "all" | ProposalStatus; readonly label: string }[] =
  [
    { id: "all", label: "全部" },
    { id: "pending_review", label: "待审批" },
    { id: "releasing", label: "发布中" },
    { id: "deployed", label: "已发布" },
    { id: "rolled_back", label: "已回滚" },
  ];

export function ResearchModule({
  experiments,
  proposals,
  canMutate = true,
  onRequestConfirm,
  onSubmitReleaseProposal,
  onApproveProposal,
  onRejectProposal,
  onRollbackProposal,
}: ResearchModuleProps) {
  const [statusFilter, setStatusFilter] = useState<"all" | ProposalStatus>("all");
  const [selectedProposalId, setSelectedProposalId] = useState<string>(
    proposals[0]?.proposalId ?? "",
  );
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [targetService, setTargetService] = useState<string>("radar-worker");
  const [targetVersion, setTargetVersion] = useState<string>("");
  const [gitCommitSha, setGitCommitSha] = useState<string>("");
  const [prevCommitSha, setPrevCommitSha] = useState<string>("");
  const [releaseTitle, setReleaseTitle] = useState<string>("");
  const [releaseSummary, setReleaseSummary] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!releaseOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setReleaseOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [releaseOpen]);

  const handleReleaseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canMutate || !onSubmitReleaseProposal) return;
    setSubmitError(null);
    setSubmitting(true);
    try {
      await onSubmitReleaseProposal({
        targetService,
        targetVersion,
        gitCommitSha,
        prevCommitSha: prevCommitSha || undefined,
        title: releaseTitle,
        summary: releaseSummary || undefined,
      });
      setReleaseOpen(false);
      setTargetVersion("");
      setGitCommitSha("");
      setPrevCommitSha("");
      setReleaseTitle("");
      setReleaseSummary("");
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "提交版本迭代申请失败");
    } finally {
      setSubmitting(false);
    }
  };

  const filtered =
    statusFilter === "all" ? proposals : proposals.filter((p) => p.status === statusFilter);

  const activeProposal =
    filtered.find((p) => p.proposalId === selectedProposalId) ?? filtered[0] ?? null;

  const openApprove = (p: ProposalView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `审批发布提案：${p.proposalId}`,
      description:
        "必须核对并提交 expected_digest 以防审批期间提案内容被并发篡改；通过后将触发发布流程。",
      tone: "warning",
      confirmLabel: "确认审批发布",
      expectedDigest: p.targetArtifactDigest,
      digestLabel: "expected_digest（绑定 target_artifact_digest）",
      requireReason: true,
      reasonLabel: "审批审计备注（必填）",
      defaultReason: "已复核实验对比指标与泄漏审计报告，同意发布",
      summaryLines: [
        { label: "提案标题", value: p.title },
        { label: "目标服务", value: p.targetService },
        { label: "Git Commit", value: p.gitCommitSha },
      ],
      onConfirm: async (reason, typedDigest) => {
        await onApproveProposal({
          proposalId: p.proposalId,
          expectedDigest: typedDigest || p.targetArtifactDigest,
          reason,
        });
      },
    });
  };

  const openReject = (p: ProposalView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `驳回提案：${p.proposalId}`,
      description: "驳回后该提案将终止发布路径，并永久保留审批备注与操作人审计记录。",
      tone: "danger",
      confirmLabel: "确认驳回",
      requireReason: true,
      reasonLabel: "驳回原因（必填）",
      reasonPlaceholder: "例如：样本外回撤恶化或过拟合检查未通过…",
      summaryLines: [
        { label: "提案标题", value: p.title },
        { label: "目标服务", value: p.targetService },
      ],
      onConfirm: async (reason) => {
        await onRejectProposal({ proposalId: p.proposalId, reason });
      },
    });
  };

  const openRollback = (p: ProposalView) => {
    if (!canMutate) return;
    onRequestConfirm({
      title: `紧急回滚提案：${p.proposalId}`,
      description: `将触发回滚任务，恢复 ${p.targetService} 至上一稳定提交 ${p.prevCommitSha || "—"}。注：后端 RollbackModel 接口暂不校验 expected_digest，确认前请人工核对基线提交。`,
      tone: "danger",
      confirmLabel: "确认执行回滚",
      requireReason: true,
      reasonLabel: "回滚审计备注（必填）",
      reasonPlaceholder: "说明线上异常现象、触发回滚指标与后续止损措施…",
      summaryLines: [
        { label: "目标服务", value: p.targetService },
        { label: "回滚至 Commit", value: p.prevCommitSha || "—" },
        { label: "基线摘要（参考）", value: shortenHash(p.baselineArtifactDigest, 12, 8) },
      ],
      onConfirm: async (reason) => {
        await onRollbackProposal({ proposalId: p.proposalId, reason });
      },
    });
  };

  return (
    <div className="space-y-4">
      <Card
        title="研究实验轮次与独立评审记录"
        action={<FlaskConical className="h-4 w-4 text-ops-teal" />}
        className="border-ops-border bg-ops-panel"
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-xs">
            <thead className="border-b border-ops-border font-mono text-[11px] text-terminal-muted uppercase">
              <tr>
                <th className="py-2 pr-4 font-medium">实验编号</th>
                <th className="py-2 pr-4 font-medium">类型 / 数据切分</th>
                <th className="py-2 pr-4 font-medium">泄漏 / 过拟合审计</th>
                <th className="py-2 pr-4 font-medium">假设与结论</th>
                <th className="py-2 font-medium">独立评审意见</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ops-border/60">
              {experiments.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-xs text-terminal-muted">
                    暂无后端实验轮次记录。
                  </td>
                </tr>
              )}
              {experiments.map((exp) => (
                <tr key={exp.roundId} className="align-top hover:bg-ops-panel-alt/50">
                  <td className="py-3 pr-4 font-mono ops-tabular">
                    <div className="font-semibold text-terminal-text">{exp.roundCode}</div>
                    <div className="text-[11px] text-terminal-muted">{exp.roundId}</div>
                  </td>
                  <td className="py-3 pr-4 font-mono">
                    <div className="text-terminal-text">{exp.experimentType}</div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <span className="rounded border border-ops-border bg-ops-canvas px-1.5 py-0.5 text-[10px] text-ops-p2">
                        {exp.datasetSplit}
                      </span>
                      {exp.holdoutConsumed && (
                        <span className="rounded border border-ops-p1/50 bg-ops-p1/10 px-1.5 py-0.5 text-[10px] text-ops-p1">
                          已消耗 Holdout
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-3 pr-4 space-y-1">
                    <div>
                      <StatusBadge
                        tone={exp.leakageAuditPassed ? "online" : "offline"}
                        label={exp.leakageAuditPassed ? "零泄漏通过" : "泄漏拦截"}
                      />
                    </div>
                    <div>
                      <StatusBadge
                        tone={exp.overfitCheckPassed ? "online" : "offline"}
                        label={exp.overfitCheckPassed ? "过拟合通过" : "过拟合风险"}
                      />
                    </div>
                  </td>
                  <td className="py-3 pr-4 max-w-xs space-y-1">
                    <div className="text-terminal-text font-medium">{exp.hypothesis}</div>
                    <div className="text-terminal-muted leading-relaxed">{exp.conclusion}</div>
                  </td>
                  <td className="py-3 max-w-xs space-y-1">
                    <div className="text-terminal-text leading-relaxed">
                      {exp.reviewerNote || "—"}
                    </div>
                    <div className="font-mono text-[10px] text-ops-teal">
                      {exp.wikiPagePath || "—"}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid gap-4 xl:grid-cols-5">
        <Card
          title="提案审批队列"
          action={
            <div className="flex flex-wrap items-center gap-1">
              {onSubmitReleaseProposal && (
                <Button
                  variant="primary"
                  disabled={!canMutate}
                  onClick={() => {
                    setSubmitError(null);
                    setReleaseOpen((v) => !v);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {canMutate ? "提交版本迭代申请" : "登录后可提交申请"}
                </Button>
              )}
              {PROPOSAL_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setStatusFilter(f.id)}
                  className={`rounded px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    statusFilter === f.id
                      ? "border border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                      : "border border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          }
          className="xl:col-span-2 border-ops-border bg-ops-panel"
        >
          <div className="space-y-2">
            {filtered.map((p) => {
              const meta = proposalStatusMeta(p.status);
              const selected = activeProposal?.proposalId === p.proposalId;
              return (
                <button
                  key={p.proposalId}
                  type="button"
                  onClick={() => setSelectedProposalId(p.proposalId)}
                  className={`w-full rounded-lg border p-3 text-left transition-colors cursor-pointer ${
                    selected
                      ? "border-ops-teal/60 bg-ops-teal/5"
                      : "border-ops-border bg-ops-canvas hover:border-ops-border-strong"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-terminal-text">
                      {p.proposalId}
                    </span>
                    <span
                      className={`rounded border px-2 py-0.5 font-mono text-[10px] font-medium ${meta.className}`}
                    >
                      {meta.label}
                    </span>
                  </div>
                  <div className="mt-1.5 text-xs font-medium text-terminal-text">{p.title}</div>
                  <div className="mt-1.5 flex items-center justify-between font-mono text-[11px] text-terminal-muted">
                    <span>{p.targetService}</span>
                    <span>{shortenHash(p.targetArtifactDigest, 10, 4)}</span>
                  </div>
                </button>
              );
            })}
            {filtered.length === 0 && (
              <p className="py-6 text-center text-xs text-terminal-muted">当前筛选下暂无提案。</p>
            )}
          </div>
        </Card>

        <Card
          title={activeProposal ? `提案详情与审批动作 · ${activeProposal.proposalId}` : "提案详情"}
          action={
            activeProposal ? (
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[11px] font-medium ${proposalStatusMeta(activeProposal.status).className}`}
              >
                {proposalStatusMeta(activeProposal.status).label}
              </span>
            ) : null
          }
          className="xl:col-span-3 border-ops-border bg-ops-panel"
        >
          {activeProposal ? (
            <div className="space-y-4 text-xs">
              <div>
                <h3 className="text-sm font-semibold text-terminal-text">{activeProposal.title}</h3>
                <p className="mt-1 font-mono text-[11px] text-terminal-muted">
                  服务：{activeProposal.targetService}
                  {activeProposal.deployedImageTag
                    ? ` · 版本：${activeProposal.deployedImageTag}`
                    : ""}
                  {" · "}分支：{activeProposal.gitBranch} · 提交：{activeProposal.gitCommitSha}
                </p>
              </div>

              <div className="space-y-1.5 rounded-lg border border-ops-border bg-ops-canvas p-3 font-mono text-[11px]">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-terminal-muted">target_artifact_digest</span>
                  <span className="break-all text-ops-teal">
                    {activeProposal.targetArtifactDigest}
                  </span>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="text-terminal-muted">baseline_artifact_digest</span>
                  <span className="break-all text-terminal-muted">
                    {activeProposal.baselineArtifactDigest}
                  </span>
                </div>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <div className="rounded-lg border border-ops-border bg-ops-canvas p-3">
                  <div className="mb-1.5 font-mono text-[11px] text-terminal-muted">
                    变更摘要 (diff_summary)
                  </div>
                  <pre className="overflow-x-auto font-mono text-[11px] text-terminal-text">
                    {activeProposal.diffSummaryJson}
                  </pre>
                </div>
                <div className="rounded-lg border border-ops-border bg-ops-canvas p-3">
                  <div className="mb-1.5 font-mono text-[11px] text-terminal-muted">
                    指标对比 (metrics_comparison)
                  </div>
                  <pre className="overflow-x-auto font-mono text-[11px] text-terminal-text">
                    {activeProposal.metricsComparisonJson}
                  </pre>
                </div>
              </div>

              {(activeProposal.reviewedBy || activeProposal.reviewComment) && (
                <div className="flex items-start gap-2 rounded-lg border border-ops-border bg-ops-canvas px-3 py-2">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-ops-p2" />
                  <div className="space-y-0.5">
                    <div className="font-mono text-[11px] text-terminal-muted">
                      审批人：{activeProposal.reviewedBy || "—"} · 更新：
                      {formatTimestamp(activeProposal.updatedAtMs)}
                    </div>
                    <div className="text-terminal-text">{activeProposal.reviewComment}</div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-ops-border pt-3">
                {activeProposal.status === "pending_review" && (
                  <>
                    <Button
                      variant="danger"
                      disabled={!canMutate}
                      onClick={() => openReject(activeProposal)}
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      驳回提案
                    </Button>
                    <Button
                      variant="primary"
                      disabled={!canMutate}
                      onClick={() => openApprove(activeProposal)}
                    >
                      <Check className="h-3.5 w-3.5" />
                      审批发布 (expected_digest)
                    </Button>
                  </>
                )}
                {(activeProposal.status === "deployed" ||
                  activeProposal.status === "releasing") && (
                  <Button
                    variant="danger"
                    disabled={!canMutate}
                    onClick={() => openRollback(activeProposal)}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    回滚至基线
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <p className="text-xs text-terminal-muted">请选择左侧提案以查看详情并执行审批。</p>
          )}
        </Card>
      </div>

      {releaseOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="提交微服务版本迭代申请"
        >
          <form
            onSubmit={(e) => void handleReleaseSubmit(e)}
            className="w-full max-w-lg space-y-4 rounded-xl border border-ops-border-strong bg-ops-panel p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-terminal-text">提交微服务版本迭代申请</h3>
              <button
                type="button"
                onClick={() => setReleaseOpen(false)}
                className="text-xs text-terminal-muted hover:text-terminal-text cursor-pointer"
              >
                关闭
              </button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 text-xs">
              <label className="space-y-1">
                <span className="text-terminal-muted">目标微服务</span>
                <select
                  value={targetService}
                  onChange={(e) => setTargetService(e.target.value)}
                  className="w-full rounded border border-ops-border bg-ops-canvas px-2.5 py-2 font-mono text-terminal-text"
                >
                  {RELEASE_TARGET_SERVICES.map((svc) => (
                    <option key={svc} value={svc}>
                      {svc}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-terminal-muted">目标版本标签</span>
                <input
                  required
                  value={targetVersion}
                  onChange={(e) => setTargetVersion(e.target.value)}
                  placeholder="例如：v0.2.1"
                  className="w-full rounded border border-ops-border bg-ops-canvas px-2.5 py-2 font-mono text-terminal-text"
                />
              </label>
              <label className="space-y-1">
                <span className="text-terminal-muted">目标 Commit SHA</span>
                <input
                  required
                  minLength={7}
                  value={gitCommitSha}
                  onChange={(e) => setGitCommitSha(e.target.value)}
                  placeholder="至少 7 位提交哈希"
                  className="w-full rounded border border-ops-border bg-ops-canvas px-2.5 py-2 font-mono text-terminal-text"
                />
              </label>
              <label className="space-y-1">
                <span className="text-terminal-muted">基线 Commit SHA（可选）</span>
                <input
                  value={prevCommitSha}
                  onChange={(e) => setPrevCommitSha(e.target.value)}
                  placeholder="用于一键回滚"
                  className="w-full rounded border border-ops-border bg-ops-canvas px-2.5 py-2 font-mono text-terminal-text"
                />
              </label>
            </div>
            <label className="block space-y-1 text-xs">
              <span className="text-terminal-muted">迭代标题</span>
              <input
                required
                value={releaseTitle}
                onChange={(e) => setReleaseTitle(e.target.value)}
                placeholder="例如：升级反扛单门禁与决策风险评分模型"
                className="w-full rounded border border-ops-border bg-ops-canvas px-2.5 py-2 text-terminal-text"
              />
            </label>
            <label className="block space-y-1 text-xs">
              <span className="text-terminal-muted">变更摘要（可选）</span>
              <textarea
                rows={3}
                value={releaseSummary}
                onChange={(e) => setReleaseSummary(e.target.value)}
                placeholder="说明影响范围、回测结论与回滚策略…"
                className="w-full rounded border border-ops-border bg-ops-canvas px-2.5 py-2 text-terminal-text"
              />
            </label>
            {submitError && (
              <div className="rounded-md border border-ops-p0/40 bg-ops-p0/10 px-3 py-2 text-xs text-ops-p0">
                {submitError}
              </div>
            )}
            <div className="flex justify-end gap-2 border-t border-ops-border pt-3">
              <Button variant="secondary" type="button" onClick={() => setReleaseOpen(false)}>
                取消
              </Button>
              <Button variant="primary" type="submit" disabled={submitting}>
                {submitting ? "提交中…" : "提交至待审批队列"}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
