import { useCallback, useEffect, useState } from 'react';
import type { DecisionLogDto, ExecutionDto, OrderDto, SignalDto } from '@echelonfi/contracts';
import { decisionApi, engineApi } from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { formatNumber, formatPct, formatTime, shortenAddress } from '../utils/format';

type LogSubTab = 'signals' | 'decisions' | 'orders' | 'executions';

export function LogsPage() {
  const [subTab, setSubTab] = useState<LogSubTab>('signals');
  const [coinFilter, setCoinFilter] = useState('');
  const [whaleFilter, setWhaleFilter] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(false);

  const [signals, setSignals] = useState<SignalDto[]>([]);
  const [decisions, setDecisions] = useState<DecisionLogDto[]>([]);
  const [orders, setOrders] = useState<OrderDto[]>([]);
  const [executions, setExecutions] = useState<ExecutionDto[]>([]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);

  const loadActiveTab = useCallback(async () => {
    setLoading(true);
    setError(null);
    const coin = coinFilter.trim().toUpperCase() || undefined;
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
      } else {
        const res = await engineApi.listExecutions(80, 0);
        setExecutions(res.items);
      }
      setLastUpdated(new Date().toISOString());
    } catch (err) {
      setError(err instanceof Error ? err.message : '查询运行日志失败');
    } finally {
      setLoading(false);
    }
  }, [subTab, coinFilter, whaleFilter]);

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
            贯穿鲸鱼成交信号 (4106) → 规则量化层 + gemini-decision-2 影子评估 (4105) → 跟单订单与成交回报 (4106) 全链路观测。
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
          </div>

          <div className="row-gap">
            {(subTab === 'signals' || subTab === 'decisions') && (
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
                  aria-label="鲸鱼地址过滤"
                  className="input mono"
                  style={{ width: 220 }}
                  placeholder="鲸鱼 0x 地址过滤"
                  value={whaleFilter}
                  onChange={(e) => setWhaleFilter(e.target.value)}
                />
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
                  <th>鲸鱼地址</th>
                  <th>币种</th>
                  <th>动作类型</th>
                  <th>方向</th>
                  <th>鲸鱼价格</th>
                  <th>鲸鱼数量</th>
                  <th>Source TID</th>
                </tr>
              </thead>
              <tbody>
                {signals.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="empty-box">
                      暂无鲸鱼归类信号记录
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

        {/* 2. 决策表（规则层 + gemini-decision-2 影子概率与耗时） */}
        {subTab === 'decisions' && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>评估时间</th>
                  <th>币种 / 鲸鱼</th>
                  <th>最终动作 / 系数</th>
                  <th>规则量化层</th>
                  <th>gemini-decision-2 影子概率 & 状态</th>
                  <th>模型耗时 / 总耗时</th>
                  <th>降级与原因</th>
                </tr>
              </thead>
              <tbody>
                {decisions.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="empty-box">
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
                                <StatusBadge tone={sm.timedOut ? 'warn' : sm.executed ? 'purple' : 'muted'}>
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
                            <span className="text-muted">未调用影子模型</span>
                          )}
                        </td>
                        <td className="mono">
                          <div>模型: {sm ? `${sm.latencyMs.toFixed(0)} ms` : '-'}</div>
                          <div className="text-muted" style={{ fontSize: 11 }}>
                            总计: {d.latencyMs.toFixed(0)} ms
                          </div>
                          {sm?.timedOut && <StatusBadge tone="warn">300ms 超时降级</StatusBadge>}
                        </td>
                        <td style={{ maxWidth: 240 }}>
                          {d.degradedToRuleLayer && (
                            <div style={{ marginBottom: 3 }}>
                              <StatusBadge tone="warn">已降级规则层</StatusBadge>
                            </div>
                          )}
                          <span style={{ fontSize: 11.5 }}>{d.reason}</span>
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
      </section>
    </>
  );
}
