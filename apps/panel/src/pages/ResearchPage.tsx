import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BacktestRunDto,
  DatasetSplit,
  ResearchExperimentDto,
  ResearchProposalDto,
  TestnetReplayRunDto,
  WhaleBacktestMetricDto,
} from '@echelonfi/contracts';
import { researchApi, type BacktestRunDetailResponse } from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import {
  formatNumber,
  formatPct,
  formatSignedUsdc,
  formatTime,
  pnlClassName,
  shortenAddress,
} from '../utils/format';

export function ResearchPage() {
  const [runs, setRuns] = useState<BacktestRunDto[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [runDetail, setRunDetail] = useState<BacktestRunDetailResponse | null>(null);
  const [proposals, setProposals] = useState<ResearchProposalDto[]>([]);
  const [selectedProposalId, setSelectedProposalId] = useState<string>('');
  const [replayRuns, setReplayRuns] = useState<TestnetReplayRunDto[]>([]);

  // 触发研究回测表单
  const [runName, setRunName] = useState(() => `实盘历史回测-${new Date().toISOString().slice(0, 10)}`);
  const [split, setSplit] = useState<DatasetSplit>('train');
  const [lookbackDays, setLookbackDays] = useState('14');
  const [takerFeeBps, setTakerFeeBps] = useState('4.5');
  const [builderFeeBps, setBuilderFeeBps] = useState('5');
  const [slippageBps, setSlippageBps] = useState('5');
  const [delayFilter, setDelayFilter] = useState<'all' | '30' | '60' | '180'>('all');

  // 审批台操作员与备注
  const [operator, setOperator] = useState('research-lead');
  const [reviewComment, setReviewComment] = useState('');

  // 测试网回放表单
  const [replayName, setReplayName] = useState('Holdout优胜鲸鱼测试网回放');
  const [replayWhale, setReplayWhale] = useState('');
  const [replayHours, setReplayHours] = useState('24');
  const [replayModelVersion, setReplayModelVersion] = useState('');

  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadRunDetail = useCallback(async (id: string) => {
    if (!id) {
      setRunDetail(null);
      return;
    }
    try {
      const detail = await researchApi.getRunDetail(id);
      setRunDetail(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载回测明细失败');
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [runList, proposalList, replays] = await Promise.all([
        researchApi.listRuns(),
        researchApi.listProposals(),
        researchApi.listTestnetReplays().catch(() => []),
      ]);
      setRuns(runList);
      setProposals(proposalList);
      if (replays.length > 0) {
        setReplayRuns(replays);
      }

      const nextRunId = selectedRunId || runList[0]?.id || '';
      if (nextRunId) {
        setSelectedRunId(nextRunId);
        await loadRunDetail(nextRunId);
      }
      if (!selectedProposalId && proposalList[0]) {
        setSelectedProposalId(proposalList[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 AI 量化研究中心数据失败');
    } finally {
      setLoading(false);
    }
  }, [loadRunDetail, selectedProposalId, selectedRunId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSelectRun = async (id: string) => {
    setSelectedRunId(id);
    await loadRunDetail(id);
  };

  const handleTriggerRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyKey('trigger-run');
    setError(null);
    setNotice(null);
    try {
      const days = Math.max(1, Number(lookbackDays) || 14);
      const endTimeMs = Date.now();
      const startTimeMs = endTimeMs - days * 24 * 60 * 60 * 1000;
      const created = await researchApi.triggerRun({
        name: runName.trim() || `历史回测-${Date.now()}`,
        split,
        startTimeMs,
        endTimeMs,
        delaysSec: [30, 60, 180],
        takerFeeBps: Number(takerFeeBps) || 4.5,
        builderFeeBps: Number(builderFeeBps) || 5,
        slippageBps: Number(slippageBps) || 5,
      });
      setNotice(`已触发历史数据回测与 AI 研究闭环：${created.name} (状态 ${created.status})`);
      setSelectedRunId(created.id);
      await loadAll();
      await loadRunDetail(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '触发历史回测研究失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleReviewProposal = async (proposal: ResearchProposalDto, decision: 'approve' | 'reject') => {
    setBusyKey(`${decision}-${proposal.id}`);
    setError(null);
    setNotice(null);
    try {
      await (decision === 'approve'
        ? researchApi.approveProposal(proposal.id, {
            operator: operator.trim() || 'research-lead',
            comment: reviewComment.trim() || undefined,
          })
        : researchApi.rejectProposal(proposal.id, {
            operator: operator.trim() || 'research-lead',
            comment: reviewComment.trim() || undefined,
          }));

      setNotice(
        decision === 'approve'
          ? `提案「${proposal.title}」已批准并推送至鲸鱼雷达版本库 (${proposal.targetModelVersion})`
          : `提案「${proposal.title}」已驳回`,
      );
      setReviewComment('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '审批操作失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleTriggerReplay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^0x[a-fA-F0-9]{40}$/.test(replayWhale.trim())) {
      setError('请填入有效的 40 位十六进制优胜鲸鱼地址以进行测试网历史信号回放');
      return;
    }
    setBusyKey('trigger-replay');
    setError(null);
    setNotice(null);
    try {
      const hours = Math.max(1, Number(replayHours) || 24);
      const endTimeMs = Date.now();
      const startTimeMs = endTimeMs - hours * 60 * 60 * 1000;
      const result = await researchApi.triggerTestnetReplay({
        name: replayName.trim() || `测试网回放-${shortenAddress(replayWhale)}`,
        network: 'testnet',
        whaleAddress: replayWhale.trim().toLowerCase() as `0x${string}`,
        startTimeMs,
        endTimeMs,
        modelVersion: replayModelVersion.trim() || undefined,
      });
      setReplayRuns((prev) => [result, ...prev.filter((r) => r.id !== result.id)]);
      setNotice(
        `测试网历史信号回放完成：总信号 ${result.totalSignals}，匹配动作 ${result.matchedActions}，状态 ${result.status}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '触发测试网历史信号回放失败');
    } finally {
      setBusyKey(null);
    }
  };

  const filteredMetrics: WhaleBacktestMetricDto[] = useMemo(() => {
    const list = runDetail?.metrics ?? [];
    if (delayFilter === 'all') return list;
    const targetSec = Number(delayFilter);
    return list.filter((m) => m.delaySec === targetSec);
  }, [runDetail?.metrics, delayFilter]);

  const activeProposal: ResearchProposalDto | undefined = useMemo(
    () => proposals.find((p) => p.id === selectedProposalId) ?? proposals[0],
    [proposals, selectedProposalId],
  );

  const relatedProposal: ResearchProposalDto | undefined = useMemo(
    () => proposals.find((p) => p.backtestRunId === selectedRunId) ?? activeProposal,
    [proposals, selectedRunId, activeProposal],
  );

  // 自动填充第一个推荐分级非 eliminated 的鲸鱼地址供快捷回放
  useEffect(() => {
    if (!replayWhale && runDetail?.metrics.length) {
      const best =
        runDetail.metrics.find((m) => m.recommendedTier === 'S') ??
        runDetail.metrics.find((m) => m.recommendedTier === 'A') ??
        runDetail.metrics[0];
      if (best) setReplayWhale(best.whaleAddress);
    }
  }, [replayWhale, runDetail?.metrics]);

  const summaryMetrics = (runDetail?.run.summaryMetrics ?? {}) as Record<string, unknown>;
  const experiments: ResearchExperimentDto[] = runDetail?.experiments ?? [];

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">AI 量化研究中心 & 审批台</h1>
          <p className="page-desc">
            对接 ai-research-service (4107)：严格 Train (60%) / Validation (20%) / Sealed Holdout (20%) 三分区反泄漏沙箱，30s/60s/180s 延迟扣费回测、双 AI 研究与评审、负责人审批及测试网信号回放。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={loading} onClick={() => void loadAll()}>
            {loading ? '刷新中...' : '刷新研究与提案'}
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-err">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}
      {notice && (
        <div className="alert alert-ok">
          <span>{notice}</span>
          <button type="button" className="btn btn-sm" onClick={() => setNotice(null)}>
            关闭
          </button>
        </div>
      )}

      {/* 触发真实历史回测研究 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">发起一轮真实历史回测研究</h2>
          <StatusBadge tone="purple">Train 60% / Val 20% / Sealed Holdout 20%</StatusBadge>
        </div>
        <form onSubmit={handleTriggerRun} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-grid">
            <div className="field">
              <label className="field-label" htmlFor="res-run-name">
                研究任务名称
              </label>
              <input
                id="res-run-name"
                className="input"
                value={runName}
                onChange={(e) => setRunName(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="res-split">
                初始目标分区
              </label>
              <select
                id="res-split"
                className="select"
                value={split}
                onChange={(e) => setSplit(e.target.value as DatasetSplit)}
              >
                <option value="train">训练集 (train 60%)</option>
                <option value="validation">验证集 (validation 20%)</option>
                <option value="sealed_test">封存验收集 (sealed_test 20%)</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="res-days">
                历史回溯天数
              </label>
              <input
                id="res-days"
                type="number"
                min={1}
                max={90}
                className="input mono"
                value={lookbackDays}
                onChange={(e) => setLookbackDays(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="res-taker">
                吃单费率 (bps)
              </label>
              <input
                id="res-taker"
                className="input mono"
                value={takerFeeBps}
                onChange={(e) => setTakerFeeBps(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="res-builder">
                Builder Fee (bps)
              </label>
              <input
                id="res-builder"
                className="input mono"
                value={builderFeeBps}
                onChange={(e) => setBuilderFeeBps(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="res-slip">
                保守滑点 (bps)
              </label>
              <input
                id="res-slip"
                className="input mono"
                value={slippageBps}
                onChange={(e) => setSlippageBps(e.target.value)}
              />
            </div>
          </div>
          <div className="row-between">
            <span className="text-muted" style={{ fontSize: 12 }}>
              固定评估三档执行延迟：30s / 60s / 180s；研究员 AI 仅可见 Train + Val 摘要，Holdout 由独立封存验收器一次性评估。
            </span>
            <button type="submit" className="btn btn-primary" disabled={busyKey === 'trigger-run'}>
              {busyKey === 'trigger-run' ? '执行历史回测与 AI 研究中...' : '触发历史回测与 AI 研究'}
            </button>
          </div>
        </form>
      </section>

      {/* 研究运行记录列表 & 三分区概况 */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">回测研究任务记录</h2>
            <span className="card-subtitle">点击行查看 30/60/180s 延迟明细与 AI 报告</span>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>任务名称</th>
                  <th>分区</th>
                  <th>状态</th>
                  <th>评估 / 合格鲸鱼</th>
                  <th>创建时间</th>
                </tr>
              </thead>
              <tbody>
                {runs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-box">
                      暂无研究回测任务
                    </td>
                  </tr>
                ) : (
                  runs.map((r) => (
                    <tr
                      key={r.id}
                      onClick={() => void handleSelectRun(r.id)}
                      style={{
                        cursor: 'pointer',
                        background: r.id === selectedRunId ? 'rgba(56, 189, 248, 0.08)' : undefined,
                      }}
                    >
                      <td>{r.name}</td>
                      <td>
                        <StatusBadge tone="info">{r.split}</StatusBadge>
                      </td>
                      <td>
                        <StatusBadge tone={resolveTone(r.status)}>{r.status}</StatusBadge>
                      </td>
                      <td className="mono">
                        {r.totalWhalesEvaluated} / <span className="text-pos">{r.qualifiedCount}</span>
                      </td>
                      <td className="mono">{formatTime(r.createdAt)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h2 className="card-title">Train / Val / Holdout 三分区反泄漏摘要</h2>
            {runDetail && <StatusBadge tone={resolveTone(runDetail.run.status)}>{runDetail.run.status}</StatusBadge>}
          </div>
          <div className="grid-3">
            <div className="stat-card">
              <span className="stat-label">Train (60%)</span>
              <span className="stat-value" style={{ fontSize: 15 }}>
                参数探索区
              </span>
              <span className="stat-meta">研究员 AI 可见统计摘要</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Validation (20%)</span>
              <span className="stat-value" style={{ fontSize: 15 }}>
                过拟合交叉验证
              </span>
              <span className="stat-meta">评审 AI 结构化审查样本</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Sealed Holdout (20%)</span>
              <span className="stat-value" style={{ fontSize: 15 }}>
                封存一次性验收
              </span>
              <span className="stat-meta">研究员 AI 物理隔离不可见</span>
            </div>
          </div>
          {runDetail ? (
            <pre className="code-box">
              {JSON.stringify(
                {
                  runId: runDetail.run.id,
                  delaysSec: runDetail.run.delaysSec,
                  window: `${formatTime(runDetail.run.startTimeMs)} ~ ${formatTime(runDetail.run.endTimeMs)}`,
                  summaryMetrics,
                },
                null,
                2,
              )}
            </pre>
          ) : (
            <div className="empty-box">请选择左侧一条回测记录查看三分区摘要</div>
          )}
        </section>
      </div>

      {/* 30s / 60s / 180s 延迟扣费回测明细 */}
      <section className="card">
        <div className="row-between">
          <div>
            <h2 className="card-title">30s / 60s / 180s 延迟扣费回测明细</h2>
            <div className="card-subtitle">
              已按吃单费 + 0.05% Builder Fee + 保守滑点 + 资金费估算扣除跟单交易损耗
            </div>
          </div>
          <div className="sub-tabs" role="tablist">
            {(['all', '30', '60', '180'] as const).map((d) => (
              <button
                key={d}
                type="button"
                className={`sub-tab ${delayFilter === d ? 'active' : ''}`}
                onClick={() => setDelayFilter(d)}
              >
                {d === 'all' ? '全部延迟' : `${d}s 延迟`}
              </button>
            ))}
          </div>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>鲸鱼地址</th>
                <th>延迟档位</th>
                <th>原始收益</th>
                <th>跟单者净收益</th>
                <th>收益保留率</th>
                <th>最大回撤</th>
                <th>Sharpe</th>
                <th>交易笔数</th>
                <th>推荐分级</th>
                <th>回放联动</th>
              </tr>
            </thead>
            <tbody>
              {filteredMetrics.length === 0 ? (
                <tr>
                  <td colSpan={10} className="empty-box">
                    当前任务暂无延迟回测明细
                  </td>
                </tr>
              ) : (
                filteredMetrics.map((m) => (
                  <tr key={m.id}>
                    <td className="mono">{shortenAddress(m.whaleAddress)}</td>
                    <td className="mono">{m.delaySec}s</td>
                    <td className={`mono ${pnlClassName(m.rawPnlUsdc)}`}>
                      {formatSignedUsdc(m.rawPnlUsdc)}
                    </td>
                    <td className={`mono ${pnlClassName(m.followerNetPnlUsdc)}`}>
                      {formatSignedUsdc(m.followerNetPnlUsdc)}
                    </td>
                    <td className="mono">{formatPct(m.retentionRate)}</td>
                    <td className="mono">{formatPct(m.maxDrawdown)}</td>
                    <td className="mono">{m.sharpeRatio !== null ? m.sharpeRatio.toFixed(2) : '-'}</td>
                    <td className="mono">{m.tradeCount}</td>
                    <td>
                      <StatusBadge tone={resolveTone(m.recommendedTier)}>{m.recommendedTier}</StatusBadge>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setReplayWhale(m.whaleAddress);
                          setNotice(`已填入鲸鱼 ${shortenAddress(m.whaleAddress)} 至测试网回放面板`);
                        }}
                      >
                        选为回放标的
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 研究员 AI 报告 + 评审 AI 审核结论 + 审批台 */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">研究员 AI 实验与评审 AI 审核结论</h2>
            <StatusBadge tone="info">{experiments.length} 组实验</StatusBadge>
          </div>

          {experiments.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>轮次</th>
                    <th>研究假设</th>
                    <th>过拟合审查</th>
                    <th>防泄漏审查</th>
                    <th>验证指标</th>
                  </tr>
                </thead>
                <tbody>
                  {experiments.map((exp) => (
                    <tr key={exp.id}>
                      <td className="mono">#{exp.experimentIndex}</td>
                      <td>{exp.hypothesis}</td>
                      <td>
                        <StatusBadge tone={exp.overfitCheckPassed ? 'ok' : 'err'}>
                          {exp.overfitCheckPassed ? '通过' : '未通过'}
                        </StatusBadge>
                      </td>
                      <td>
                        <StatusBadge tone={exp.leakageCheckPassed ? 'ok' : 'err'}>
                          {exp.leakageCheckPassed ? '无泄漏' : '存在风险'}
                        </StatusBadge>
                      </td>
                      <td className="mono" style={{ fontSize: 11 }}>
                        {JSON.stringify(exp.validationMetrics).slice(0, 100)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {relatedProposal ? (
            <>
              <div>
                <div className="field-label" style={{ marginBottom: 4 }}>
                  研究员 AI 报告 ({relatedProposal.title})
                </div>
                <pre className="code-box">{relatedProposal.reportMarkdown}</pre>
              </div>
              <div>
                <div className="field-label" style={{ marginBottom: 4 }}>
                  评审 AI 审核意见 & 指标对比
                </div>
                <pre className="code-box">
                  {relatedProposal.reviewerNotes ?? '评审 AI 暂未附带文字备注'}
                  {'\n\n'}
                  {JSON.stringify(relatedProposal.metricsComparison, null, 2)}
                </pre>
              </div>
            </>
          ) : (
            <div className="empty-box">暂无关联的研究报告与评审结论</div>
          )}
        </section>

        {/* 负责人审批台 */}
        <section className="card">
          <div className="row-between">
            <h2 className="card-title">负责人审批台 (模型上线决策)</h2>
            <input
              aria-label="审批人标识"
              className="input"
              style={{ width: 150 }}
              value={operator}
              onChange={(e) => setOperator(e.target.value)}
              placeholder="审批人标识"
            />
          </div>

          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>提案标题</th>
                  <th>目标版本</th>
                  <th>类型</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {proposals.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="empty-box">
                      暂无待审批或历史研究提案
                    </td>
                  </tr>
                ) : (
                  proposals.map((p) => (
                    <tr
                      key={p.id}
                      onClick={() => setSelectedProposalId(p.id)}
                      style={{
                        cursor: 'pointer',
                        background: p.id === activeProposal?.id ? 'rgba(56, 189, 248, 0.08)' : undefined,
                      }}
                    >
                      <td>{p.title}</td>
                      <td className="mono">{p.targetModelVersion}</td>
                      <td className="mono">{p.proposalType}</td>
                      <td>
                        <StatusBadge tone={resolveTone(p.status)}>{p.status}</StatusBadge>
                      </td>
                      <td>
                        {p.status === 'pending_review' ? (
                          <div className="row-gap">
                            <button
                              type="button"
                              className="btn btn-sm btn-success"
                              disabled={busyKey === `approve-${p.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleReviewProposal(p, 'approve');
                              }}
                            >
                              批准上线
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busyKey === `reject-${p.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleReviewProposal(p, 'reject');
                              }}
                            >
                              驳回
                            </button>
                          </div>
                        ) : (
                          <span className="text-muted mono" style={{ fontSize: 11 }}>
                            {p.reviewedBy ?? '-'} · {formatTime(p.reviewedAt)}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="proposal-comment">
              审批意见 / 批注（批准或驳回时提交）
            </label>
            <input
              id="proposal-comment"
              className="input"
              value={reviewComment}
              onChange={(e) => setReviewComment(e.target.value)}
              placeholder="例如：Holdout 60s 留存率 > 65%，批准推送至 whale-radar"
            />
          </div>

          {activeProposal && (
            <div>
              <div className="field-label" style={{ marginBottom: 4 }}>
                当前选中提案配置载荷 ({activeProposal.targetModelVersion})
              </div>
              <pre className="code-box">{JSON.stringify(activeProposal.proposedConfig, null, 2)}</pre>
            </div>
          )}
        </section>
      </div>

      {/* 测试网历史信号回放联动 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">测试网历史信号回放验证 (Testnet Replay)</h2>
          <StatusBadge tone="warn">联动 copy-engine 4106 · 全链路信号→决策→模拟/测试网成交</StatusBadge>
        </div>

        <form onSubmit={handleTriggerReplay} className="form-grid">
          <div className="field">
            <label className="field-label" htmlFor="rp-name">
              回放任务名称
            </label>
            <input
              id="rp-name"
              className="input"
              value={replayName}
              onChange={(e) => setReplayName(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="rp-whale">
              优胜鲸鱼地址 (EVM)
            </label>
            <input
              id="rp-whale"
              className="input mono"
              value={replayWhale}
              onChange={(e) => setReplayWhale(e.target.value)}
              placeholder="0x..."
              required
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="rp-hours">
              回放历史窗口 (小时)
            </label>
            <input
              id="rp-hours"
              type="number"
              min={1}
              max={720}
              className="input mono"
              value={replayHours}
              onChange={(e) => setReplayHours(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="rp-model">
              关联模型版本 (可选)
            </label>
            <input
              id="rp-model"
              className="input mono"
              value={replayModelVersion}
              onChange={(e) => setReplayModelVersion(e.target.value)}
              placeholder={activeProposal?.targetModelVersion ?? '默认当前版本'}
            />
          </div>
          <div className="field" style={{ justifyContent: 'flex-end' }}>
            <button type="submit" className="btn btn-amber" disabled={busyKey === 'trigger-replay'}>
              {busyKey === 'trigger-replay' ? '正在回放测试网信号...' : '触发测试网历史信号回放'}
            </button>
          </div>
        </form>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>回放任务</th>
                <th>鲸鱼地址</th>
                <th>状态</th>
                <th>总信号 / 匹配动作</th>
                <th>对账差异 (USDC)</th>
                <th>完成时间</th>
                <th>报告摘要</th>
              </tr>
            </thead>
            <tbody>
              {replayRuns.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-box">
                    暂无测试网回放记录，可通过上方表单选择优胜鲸鱼发起回放
                  </td>
                </tr>
              ) : (
                replayRuns.map((rp) => (
                  <tr key={rp.id}>
                    <td>{rp.name}</td>
                    <td className="mono">{shortenAddress(rp.whaleAddress)}</td>
                    <td>
                      <StatusBadge tone={resolveTone(rp.status)}>{rp.status}</StatusBadge>
                    </td>
                    <td className="mono">
                      {rp.totalSignals} / {rp.matchedActions}
                    </td>
                    <td className="mono">{formatNumber(rp.reconciliationDiffUsdc, 4)}</td>
                    <td className="mono">{formatTime(rp.completedAt ?? rp.createdAt)}</td>
                    <td className="mono" style={{ fontSize: 11, maxWidth: 280 }}>
                      {rp.reportSummary ? JSON.stringify(rp.reportSummary).slice(0, 120) : '-'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
