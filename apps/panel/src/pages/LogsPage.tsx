import { useCallback, useEffect, useState } from 'react';
import type {
  DecisionLogDto,
  DecisionMode,
  ExecutionDto,
  ModelConversationDto,
  OrderDto,
  SignalDto,
} from '@echelonfi/contracts';
import { decisionApi, engineApi } from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { formatNumber, formatPct, formatTime, shortenAddress } from '../utils/format';

type LogSubTab = 'signals' | 'decisions' | 'orders' | 'executions' | 'conversations';

export function LogsPage() {
  const [subTab, setSubTab] = useState<LogSubTab>('signals');
  const [coinFilter, setCoinFilter] = useState('');
  const [whaleFilter, setWhaleFilter] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(false);

  const [signals, setSignals] = useState<SignalDto[]>([]);
  const [decisions, setDecisions] = useState<DecisionLogDto[]>([]);
  const [orders, setOrders] = useState<OrderDto[]>([]);
  const [executions, setExecutions] = useState<ExecutionDto[]>([]);
  const [conversations, setConversations] = useState<ModelConversationDto[]>([]);
  const [convTotal, setConvTotal] = useState(0);
  const [convMode, setConvMode] = useState<DecisionMode | ''>('');
  const [convVersion, setConvVersion] = useState('');
  const [convSkill, setConvSkill] = useState('');
  const [convAction, setConvAction] = useState<'follow' | 'reduce' | 'skip' | ''>('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [inspectDecision, setInspectDecision] = useState<DecisionLogDto | null>(null);
  const [inspectConv, setInspectConv] = useState<ModelConversationDto | null>(null);

  const loadActiveTab = useCallback(async () => {
    setLoading(true);
    setError(null);
    const coin = coinFilter.trim() || undefined;
    const whaleAddress = /^0x[a-fA-F0-9]{40}$/.test(whaleFilter.trim())
      ? (whaleFilter.trim().toLowerCase() as `0x${string}`)
      : undefined;

    try {
      if (subTab === 'signals') {
        const res = await engineApi.listSignals({ limit: 80, offset: 0, coin, whaleAddress });
        setSignals(res.items);
      } else if (subTab === 'decisions') {
        const res = await decisionApi.listDecisions({ limit: 80, offset: 0, coin, whaleAddress });
        setDecisions(res.items);
      } else if (subTab === 'orders') {
        const res = await engineApi.listOrders(80, 0);
        setOrders(res.items);
      } else if (subTab === 'executions') {
        const res = await engineApi.listExecutions(80, 0);
        setExecutions(res.items);
      } else {
        const res = await decisionApi.listConversations({
          limit: 60,
          offset: 0,
          mode: convMode || undefined,
          assemblerVersion: convVersion.trim() || undefined,
          matchedSkillId: convSkill.trim() || undefined,
          finalAction: convAction || undefined,
          coin,
          traderAddress: whaleAddress,
        });
        setConversations(res.items);
        setConvTotal(res.total);
      }
      setLastUpdated(new Date().toISOString());
    } catch (err) {
      setError(err instanceof Error ? err.message : '查询运行日志失败');
    } finally {
      setLoading(false);
    }
  }, [subTab, coinFilter, whaleFilter, convMode, convVersion, convSkill, convAction]);

  useEffect(() => {
    void loadActiveTab();
  }, [loadActiveTab]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void loadActiveTab();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadActiveTab]);

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">实时链路日志审计</h1>
          <p className="page-desc">
            贯穿锦鲤成交信号 (4106) → 规则量化层 + gemini-decision-2 决策审计 (4105) → 跟单订单与成交回报 (4106) 全链路观测。
          </p>
        </div>
        <div className="header-actions">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            5 秒自动轮询
          </label>
          <button type="button" className="btn btn-primary" disabled={loading} onClick={() => void loadActiveTab()}>
            {loading ? '查询中...' : '立即刷新'}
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

      <section className="card">
        <div className="row-between">
          <div className="sub-tabs" role="tablist" aria-label="日志子标签页">
            <button
              type="button"
              className={`sub-tab ${subTab === 'signals' ? 'active' : ''}`}
              onClick={() => setSubTab('signals')}
            >
              1. 信号 (Signals)
            </button>
            <button
              type="button"
              className={`sub-tab ${subTab === 'decisions' ? 'active' : ''}`}
              onClick={() => setSubTab('decisions')}
            >
              2. 决策 (规则层 + gemini-decision-2)
            </button>
            <button
              type="button"
              className={`sub-tab ${subTab === 'orders' ? 'active' : ''}`}
              onClick={() => setSubTab('orders')}
            >
              3. 订单 (Orders)
            </button>
            <button
              type="button"
              className={`sub-tab ${subTab === 'executions' ? 'active' : ''}`}
              onClick={() => setSubTab('executions')}
            >
              4. 成交 (Executions)
            </button>
            <button
              type="button"
              className={`sub-tab ${subTab === 'conversations' ? 'active' : ''}`}
              onClick={() => setSubTab('conversations')}
            >
              5. 模型对话与 Skill 审计 (CH 37 列)
            </button>
          </div>

          <div className="row-gap" style={{ flexWrap: 'wrap' }}>
            {(subTab === 'signals' || subTab === 'decisions' || subTab === 'conversations') && (
              <>
                <input
                  aria-label="币种过滤"
                  className="input mono"
                  style={{ width: 110 }}
                  placeholder="币种如 BTC"
                  value={coinFilter}
                  onChange={(e) => setCoinFilter(e.target.value)}
                />
                <input
                  aria-label="锦鲤地址过滤"
                  className="input mono"
                  style={{ width: 190 }}
                  placeholder="锦鲤 0x 地址过滤"
                  value={whaleFilter}
                  onChange={(e) => setWhaleFilter(e.target.value)}
                />
              </>
            )}
            {subTab === 'conversations' && (
              <>
                <select
                  aria-label="对话模式过滤"
                  className="select"
                  style={{ width: 135 }}
                  value={convMode}
                  onChange={(e) => setConvMode(e.target.value as DecisionMode | '')}
                >
                  <option value="">全部模式</option>
                  <option value="live">live (实盘)</option>
                  <option value="shadow">shadow (前向影子)</option>
                  <option value="backtest_val">backtest_val</option>
                  <option value="backtest_holdout">backtest_holdout</option>
                </select>
                <input
                  aria-label="版本过滤"
                  className="input mono"
                  style={{ width: 155 }}
                  placeholder="v3.1.0-arena-fusion"
                  value={convVersion}
                  onChange={(e) => setConvVersion(e.target.value)}
                />
                <input
                  aria-label="Skill过滤"
                  className="input mono"
                  style={{ width: 155 }}
                  placeholder="Skill ID"
                  value={convSkill}
                  onChange={(e) => setConvSkill(e.target.value)}
                />
                <select
                  aria-label="动作过滤"
                  className="select"
                  style={{ width: 110 }}
                  value={convAction}
                  onChange={(e) => setConvAction(e.target.value as 'follow' | 'reduce' | 'skip' | '')}
                >
                  <option value="">全部动作</option>
                  <option value="follow">follow</option>
                  <option value="reduce">reduce</option>
                  <option value="skip">skip</option>
                </select>
              </>
            )}
            <span className="text-muted mono" style={{ fontSize: 11 }}>
              更新于: {formatTime(lastUpdated)}
            </span>
          </div>
        </div>

        {/* 1. 信号表 */}
        {subTab === 'signals' && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>信号时间</th>
                  <th>信号 ID</th>
                  <th>锦鲤地址</th>
                  <th>币种</th>
                  <th>动作类型</th>
                  <th>方向</th>
                  <th>锦鲤价格</th>
                  <th>锦鲤数量</th>
                  <th>Source TID</th>
                </tr>
              </thead>
              <tbody>
                {signals.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="empty-box">
                      暂无锦鲤归类信号记录
                    </td>
                  </tr>
                ) : (
                  signals.map((s) => (
                    <tr key={s.id}>
                      <td className="mono">{formatTime(s.signalTimeMs)}</td>
                      <td className="mono">{shortenAddress(s.id, 6, 4)}</td>
                      <td className="mono">{shortenAddress(s.whaleAddress)}</td>
                      <td className="mono" style={{ fontWeight: 700 }}>
                        {s.coin}
                      </td>
                      <td>
                        <StatusBadge tone={resolveTone(s.signalType)}>{s.signalType}</StatusBadge>
                      </td>
                      <td>
                        <StatusBadge tone={s.side === 'buy' ? 'ok' : 'err'}>
                          {s.side.toUpperCase()}
                        </StatusBadge>
                      </td>
                      <td className="mono">{formatNumber(s.whalePx, 4)}</td>
                      <td className="mono">{s.whaleSz}</td>
                      <td className="mono">{s.sourceTid}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 2. 决策表（规则层 + gemini-decision-2 概率、耗时与提示词审计） */}
        {subTab === 'decisions' && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>评估时间</th>
                  <th>币种 / 锦鲤</th>
                  <th>最终动作 / 系数</th>
                  <th>规则量化层</th>
                  <th>gemini-decision-2 概率 & 状态</th>
                  <th>模型耗时 / 总耗时</th>
                  <th>裁决原因</th>
                  <th>提示词 / 反馈</th>
                </tr>
              </thead>
              <tbody>
                {decisions.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="empty-box">
                      暂无决策评估日志（注：减仓与平仓按规则直通，不调用决策接口）
                    </td>
                  </tr>
                ) : (
                  decisions.map((d) => {
                    const sm = d.shadowModel;
                    return (
                      <tr key={d.id}>
                        <td className="mono">{formatTime(d.createdAt)}</td>
                        <td>
                          <div className="mono" style={{ fontWeight: 700 }}>
                            {d.coin}
                          </div>
                          <div className="mono text-muted" style={{ fontSize: 11 }}>
                            {shortenAddress(d.whaleAddress)}
                          </div>
                        </td>
                        <td className="mono">
                          <StatusBadge tone={resolveTone(d.action)}>{d.action}</StatusBadge>{' '}
                          <span>×{d.sizeMultiplier.toFixed(2)}</span>
                          {d.shadowMode && (
                            <div className="text-muted" style={{ fontSize: 11 }}>
                              Shadow Mode · 风险 L{d.riskLevel}
                            </div>
                          )}
                        </td>
                        <td>
                          <div>
                            <StatusBadge tone={d.ruleLayer.hardVeto ? 'err' : d.ruleLayer.passed ? 'ok' : 'warn'}>
                              {d.ruleLayer.hardVeto
                                ? '硬否决'
                                : d.ruleLayer.passed
                                  ? `通过 (${d.ruleLayer.baseScore.toFixed(0)}分)`
                                  : '未过'}
                            </StatusBadge>
                          </div>
                          {d.ruleLayer.vetoReason && (
                            <div className="text-neg" style={{ fontSize: 11 }}>
                              {d.ruleLayer.vetoReason}
                            </div>
                          )}
                        </td>
                        <td>
                          {sm ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <div className="row-gap">
                                <StatusBadge tone={sm.executed ? 'purple' : 'muted'}>
                                  {sm.model}
                                </StatusBadge>
                                <span className="mono">
                                  跟随概率: {formatPct(sm.followProbability)}
                                </span>
                              </div>
                              <span className="text-muted mono" style={{ fontSize: 11 }}>
                                风险分: {sm.riskScore1To5 ?? '-'} · 建议系数:{' '}
                                {sm.suggestedSizeMultiplier !== null
                                  ? sm.suggestedSizeMultiplier.toFixed(2)
                                  : '-'}{' '}
                                · 状态: {sm.marketRegime ?? '-'}
                              </span>
                              {sm.errorMessage && (
                                <span className="text-neg" style={{ fontSize: 11 }}>
                                  {sm.errorMessage}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-muted">未调用模型</span>
                          )}
                        </td>
                        <td className="mono">
                          <div>模型: {sm ? `${sm.latencyMs.toFixed(0)} ms` : '-'}</div>
                          <div className="text-muted" style={{ fontSize: 11 }}>
                            总计: {d.latencyMs.toFixed(0)} ms
                          </div>
                        </td>
                        <td style={{ maxWidth: 240 }}>
                          {d.degradedToRuleLayer && (
                            <div style={{ marginBottom: 3 }}>
                              <StatusBadge tone="muted">旧版记录 · 规则层裁决</StatusBadge>
                            </div>
                          )}
                          <span style={{ fontSize: 11.5 }}>{d.reason}</span>
                        </td>
                        <td>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setInspectDecision(d)}
                          >
                            查看提示词/反馈
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 3. 订单表 */}
        {subTab === 'orders' && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>创建时间</th>
                  <th>订单 / CLOID</th>
                  <th>跟单账户</th>
                  <th>币种 / 方向</th>
                  <th>类型 / ReduceOnly</th>
                  <th>限价 / 数量</th>
                  <th>状态 / 错误</th>
                </tr>
              </thead>
              <tbody>
                {orders.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="empty-box">
                      暂无跟单订单记录
                    </td>
                  </tr>
                ) : (
                  orders.map((o) => (
                    <tr key={o.id}>
                      <td className="mono">{formatTime(o.createdAt)}</td>
                      <td className="mono">
                        <div>{shortenAddress(o.id, 6, 4)}</div>
                        <div className="text-muted" style={{ fontSize: 11 }}>
                          hlOid: {o.hlOid ?? '-'}
                        </div>
                      </td>
                      <td className="mono">{shortenAddress(o.copyAccountAddress)}</td>
                      <td>
                        <span className="mono" style={{ fontWeight: 700 }}>
                          {o.coin}
                        </span>{' '}
                        <StatusBadge tone={o.side === 'buy' ? 'ok' : 'err'}>
                          {o.side.toUpperCase()}
                        </StatusBadge>
                      </td>
                      <td className="mono">
                        {o.orderType} {o.reduceOnly ? '· reduceOnly' : ''}
                      </td>
                      <td className="mono">
                        {formatNumber(o.limitPx, 4)} / {o.sz}
                      </td>
                      <td>
                        <StatusBadge tone={resolveTone(o.status)}>{o.status}</StatusBadge>
                        {o.errorMessage && (
                          <div className="text-neg" style={{ fontSize: 11 }}>
                            {o.errorMessage}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 4. 成交表 */}
        {subTab === 'executions' && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>成交时间</th>
                  <th>成交 ID / HL TID</th>
                  <th>跟单账户</th>
                  <th>币种 / 方向</th>
                  <th>成交价 / 数量</th>
                  <th>吃单费 (USDC)</th>
                  <th>Builder Fee (USDC)</th>
                </tr>
              </thead>
              <tbody>
                {executions.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="empty-box">
                      暂无成交回报记录
                    </td>
                  </tr>
                ) : (
                  executions.map((ex) => (
                    <tr key={ex.id}>
                      <td className="mono">{formatTime(ex.executedAt)}</td>
                      <td className="mono">
                        <div>{shortenAddress(ex.id, 6, 4)}</div>
                        <div className="text-muted" style={{ fontSize: 11 }}>
                          hlTid: {ex.hlTid ?? '-'}
                        </div>
                      </td>
                      <td className="mono">{shortenAddress(ex.copyAccountAddress)}</td>
                      <td>
                        <span className="mono" style={{ fontWeight: 700 }}>
                          {ex.coin}
                        </span>{' '}
                        <StatusBadge tone={ex.side === 'buy' ? 'ok' : 'err'}>
                          {ex.side.toUpperCase()}
                        </StatusBadge>
                      </td>
                      <td className="mono">
                        {formatNumber(ex.px, 4)} × {ex.sz}
                      </td>
                      <td className="mono">{formatNumber(ex.feeUsdc, 6)}</td>
                      <td className="mono text-pos">{formatNumber(ex.builderFeeUsdc, 6)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 5. ClickHouse echelonfi.model_decisions 37 列完整对话与 Skill 审计 */}
        {subTab === 'conversations' && (
          <div className="table-wrap">
            <div className="text-muted mono" style={{ fontSize: 11, marginBottom: 6 }}>
              共命中 {convTotal} 条记录（展示最新 {conversations.length} 条）
            </div>
            <table className="table">
              <thead>
                <tr>
                  <th>决策时点</th>
                  <th>模式 / 版本</th>
                  <th>标的 / 交易者</th>
                  <th>命中 Skill</th>
                  <th>动作 / 倍率</th>
                  <th>概率 / 风险 / 耗时</th>
                  <th>模型状态</th>
                  <th>审计</th>
                </tr>
              </thead>
              <tbody>
                {conversations.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="empty-box">
                      暂无符合筛选条件的模型对话记录
                    </td>
                  </tr>
                ) : (
                  conversations.map((c) => (
                    <tr key={c.decisionId}>
                      <td className="mono">{formatTime(c.asOfMs)}</td>
                      <td>
                        <StatusBadge
                          tone={
                            c.mode === 'shadow'
                              ? 'purple'
                              : c.mode === 'live'
                                ? 'ok'
                                : c.mode === 'backtest_holdout'
                                  ? 'warn'
                                  : 'info'
                          }
                        >
                          {c.mode}
                        </StatusBadge>
                        <div className="mono text-muted" style={{ fontSize: 10.5, marginTop: 2 }}>
                          {c.assemblerVersion || '-'}
                        </div>
                      </td>
                      <td>
                        <div className="mono" style={{ fontWeight: 600 }}>
                          {c.coin} · {c.assetClass} · {c.side}
                        </div>
                        <div className="mono text-muted" style={{ fontSize: 11 }}>
                          {shortenAddress(c.traderAddress)}
                        </div>
                      </td>
                      <td style={{ maxWidth: 230 }}>
                        <div className="row-gap" style={{ flexWrap: 'wrap', gap: 4 }}>
                          {c.matchedSkillIds.length > 0 ? (
                            c.matchedSkillIds.map((sid) => (
                              <StatusBadge key={sid} tone="info">
                                {sid}
                              </StatusBadge>
                            ))
                          ) : (
                            <span className="text-muted">clear-prior</span>
                          )}
                        </div>
                      </td>
                      <td className="mono">
                        <StatusBadge tone={resolveTone(c.finalAction)}>{c.finalAction}</StatusBadge>{' '}
                        <span>×{c.finalSizeMultiplier.toFixed(2)}</span>
                        <div className="text-muted" style={{ fontSize: 10.5 }}>
                          {c.decisionBasis}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: 11.5 }}>
                        <div>P: {formatPct(c.followProbability)} · R: L{c.riskScore1To5 ?? '-'}</div>
                        <div className="text-muted">{c.latencyMs.toFixed(0)} ms</div>
                      </td>
                      <td>
                        <StatusBadge tone={c.modelStatus === 'ok' ? 'ok' : 'warn'}>
                          {c.modelStatus}
                        </StatusBadge>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setInspectConv(c)}
                        >
                          查看完整对话
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* CH 37 列完整对话四区块审计弹窗 */}
      {inspectConv && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="完整模型对话审计">
          <div className="modal-panel" style={{ maxWidth: 1020, width: '94vw', maxHeight: '90vh', overflow: 'auto' }}>
            <div className="card-header">
              <div>
                <h2 className="card-title">
                  完整模型对话审计 (37 列) · {inspectConv.coin} ({inspectConv.side} / {inspectConv.signalAction})
                </h2>
                <div className="card-subtitle mono">
                  {inspectConv.mode} · {inspectConv.assemblerVersion} · hash={inspectConv.promptHash.slice(0, 16)}… · round={inspectConv.experimentRoundId || '-'}
                </div>
              </div>
              <StatusBadge tone={resolveTone(inspectConv.finalAction)}>
                {inspectConv.finalAction} ×{inspectConv.finalSizeMultiplier.toFixed(2)}
              </StatusBadge>
            </div>
            <div className="grid-2" style={{ gap: 12 }}>
              <div>
                <div className="field-label" style={{ marginBottom: 4 }}>
                  匿名提示词 (assembled_prompt_input)
                </div>
                <pre className="code-box" style={{ maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                  {inspectConv.assembledPromptInput || '(空)'}
                </pre>
              </div>
              <div>
                <div className="field-label" style={{ marginBottom: 4 }}>
                  模型原始回答 (raw_answers_json / raw_response_json)
                </div>
                <pre className="code-box" style={{ maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                  {inspectConv.rawAnswersJson || inspectConv.rawResponseJson || '(空)'}
                </pre>
              </div>
            </div>
            <details style={{ marginTop: 10 }}>
              <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 12 }}>
                展开查看完整特征快照 (features_v2_json) 与评估问题 (questions_json)
              </summary>
              <div className="grid-2" style={{ gap: 12, marginTop: 8 }}>
                <pre className="code-box" style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                  {inspectConv.featuresV2Json}
                </pre>
                <pre className="code-box" style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
                  {inspectConv.questionsJson}
                </pre>
              </div>
            </details>
            <div className="row-between" style={{ marginTop: 12 }}>
              <span className="mono text-muted" style={{ fontSize: 11.5 }}>
                Skills: {inspectConv.matchedSkillIds.join(', ') || 'clear-prior'} · RawMult: {inspectConv.rawExpectedMultiplier ?? '-'} · 耗时: {inspectConv.latencyMs.toFixed(0)}ms
              </span>
              <button type="button" className="btn btn-primary" onClick={() => setInspectConv(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 决策模型提示词与反馈双栏审查弹窗 */}
      {inspectDecision && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="决策模型提示词与反馈详情"
        >
          <div className="modal-panel" style={{ maxWidth: 920, width: '92vw' }}>
            <div className="card-header">
              <div>
                <h2 className="card-title">
                  决策模型审计 · {inspectDecision.coin}（{shortenAddress(inspectDecision.whaleAddress)}）
                </h2>
                <div className="card-subtitle">
                  {inspectDecision.action} ×{inspectDecision.sizeMultiplier.toFixed(2)} · 风险 L
                  {inspectDecision.riskLevel} · {inspectDecision.reason}
                </div>
              </div>
              <StatusBadge
                tone={
                  inspectDecision.shadowModel?.executed
                      ? 'purple'
                      : 'muted'
                }
              >
                {inspectDecision.shadowModel?.model ?? 'rule-layer'}
              </StatusBadge>
            </div>

            <div className="grid-2" style={{ gap: 12 }}>
              <div>
                <div className="field-label" style={{ marginBottom: 6 }}>
                  模型收到的提示词（Prompt Input）
                </div>
                <pre
                  className="code-box"
                  style={{ maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap' }}
                >
                  {inspectDecision.shadowModel?.promptInput ??
                    '（旧版记录未保存提示词，重启 decision-service 后产生的新决策将完整记录）'}
                </pre>
              </div>
              <div>
                <div className="field-label" style={{ marginBottom: 6 }}>
                  模型反馈（概率分布、风险分、建议仓位与原始 JSON）
                </div>
                <pre
                  className="code-box"
                  style={{ maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap' }}
                >
                  {JSON.stringify(
                    inspectDecision.shadowModel?.rawFeedback ??
                      inspectDecision.shadowModel ??
                      {},
                    null,
                    2,
                  )}
                </pre>
              </div>
            </div>

            <div className="row-between">
              <span className="text-muted" style={{ fontSize: 12 }}>
                跟随概率：{formatPct(inspectDecision.shadowModel?.followProbability ?? null)} ·
                风险分：{inspectDecision.shadowModel?.riskScore1To5 ?? '-'} · 建议系数：
                {inspectDecision.shadowModel?.suggestedSizeMultiplier !== null &&
                inspectDecision.shadowModel?.suggestedSizeMultiplier !== undefined
                  ? inspectDecision.shadowModel.suggestedSizeMultiplier.toFixed(2)
                  : '-'}{' '}
                · 模型耗时：
                {inspectDecision.shadowModel
                  ? `${inspectDecision.shadowModel.latencyMs.toFixed(0)} ms`
                  : '-'}
              </span>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setInspectDecision(null)}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
