import { useCallback, useEffect, useState } from 'react';
import type {
  AccountSummaryResponse,
  CopyMode,
  RiskPreference,
  SubscriptionDto,
  WhaleDto,
} from '@echelonfi/contracts';
import {
  accountApi,
  engineApi,
  fetchHlAccountStates,
  radarApi,
  type HlAccountStateView,
} from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { useSession } from '../state/session';
import { formatNumber, formatPct, formatTime, pnlClassName, shortenAddress } from '../utils/format';

export function CopyPage() {
  const { network, accessToken, user, setActiveTab } = useSession();

  const [accountSummary, setAccountSummary] = useState<AccountSummaryResponse | null>(null);
  const [subscriptions, setSubscriptions] = useState<SubscriptionDto[]>([]);
  const [whales, setWhales] = useState<WhaleDto[]>([]);
  const [hlStates, setHlStates] = useState<Record<string, HlAccountStateView>>({});

  // 创建订阅表单状态
  const [copyAccountId, setCopyAccountId] = useState('');
  const [whaleAddress, setWhaleAddress] = useState('');
  const [copyMode, setCopyMode] = useState<CopyMode>('fixed_amount');
  const [fixedMarginUsdc, setFixedMarginUsdc] = useState('20');
  const [proportionalRatio, setProportionalRatio] = useState('1');
  const [maxLeverage, setMaxLeverage] = useState('5');
  const [stopLossPct, setStopLossPct] = useState('8');
  const [takeProfitPct, setTakeProfitPct] = useState('');
  const [dailyMaxLossPct, setDailyMaxLossPct] = useState('10');
  const [riskPreference, setRiskPreference] = useState<RiskPreference>('balanced');
  const [decisionEnabled, setDecisionEnabled] = useState(true);
  const [allowEarlyReduce, setAllowEarlyReduce] = useState(false);

  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [subs, whaleListRes, accRes] = await Promise.all([
        engineApi.listSubscriptions(user?.id, network),
        radarApi.listWhales({ limit: 100, offset: 0 }).catch(() => ({ items: [], total: 0 })),
        accessToken
          ? accountApi.getSummary(accessToken, network).catch(() => null)
          : Promise.resolve(null),
      ]);

      setSubscriptions(subs);
      setWhales(whaleListRes.items);
      setAccountSummary(accRes);

      if (accRes?.copyAccounts[0] && !copyAccountId) {
        setCopyAccountId(accRes.copyAccounts[0].id);
      }
      if (!whaleAddress && whaleListRes.items[0]) {
        const preferred =
          whaleListRes.items.find((w) => w.status === 'whitelisted') ?? whaleListRes.items[0];
        setWhaleAddress(preferred.address);
      }

      const addrs = new Set<string>();
      for (const acc of accRes?.copyAccounts ?? []) addrs.add(acc.address);
      for (const sub of subs) addrs.add(sub.copyAccountAddress);
      if (addrs.size > 0) {
        const states = await fetchHlAccountStates(network, Array.from(addrs));
        setHlStates(states);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载跟单订阅与仓位失败');
    } finally {
      setLoading(false);
    }
  }, [accessToken, network, user?.id, copyAccountId, whaleAddress]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateSubscription = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !accountSummary) {
      setError('请先登录后再创建跟单订阅');
      return;
    }
    const targetAcc = accountSummary.copyAccounts.find((a) => a.id === copyAccountId);
    if (!targetAcc) {
      setError('请先在资金页创建一个跟单子账户');
      return;
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(whaleAddress.trim())) {
      setError('请输入有效的 40 位十六进制鲸鱼 EVM 地址');
      return;
    }

    setBusyKey('create-sub');
    setError(null);
    setNotice(null);
    try {
      const created = await engineApi.createSubscription({
        userId: user.id,
        copyAccountId: targetAcc.id,
        copyAccountAddress: targetAcc.address,
        whaleAddress: whaleAddress.trim().toLowerCase() as `0x${string}`,
        network,
        copyMode,
        fixedMarginUsdc: fixedMarginUsdc.trim(),
        proportionalRatio: Number(proportionalRatio) || 1,
        maxLeverage: Math.min(50, Math.max(1, Math.round(Number(maxLeverage) || 5))),
        maxSingleMarginRatio: 0.2,
        stopLossPct: Math.min(0.9, Math.max(0.005, (Number(stopLossPct) || 8) / 100)),
        takeProfitPct: takeProfitPct.trim() ? Number(takeProfitPct) / 100 : null,
        dailyMaxLossPct: Math.min(1, Math.max(0.01, (Number(dailyMaxLossPct) || 10) / 100)),
        riskPreference,
        decisionEnabled,
        allowEarlyReduce,
      });
      setNotice(`已创建跟单订阅 ${shortenAddress(created.id)}，开始监听鲸鱼 ${shortenAddress(created.whaleAddress)}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建跟单订阅失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleTogglePause = async (sub: SubscriptionDto) => {
    const nextStatus = sub.status === 'active' ? 'paused' : 'active';
    setBusyKey(`toggle-${sub.id}`);
    setError(null);
    setNotice(null);
    try {
      await engineApi.updateSubscription(sub.id, { status: nextStatus });
      setNotice(`订阅 ${shortenAddress(sub.id)} 状态已切换为 ${nextStatus}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新订阅状态失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleStopAndFlatten = async (sub: SubscriptionDto) => {
    if (!window.confirm(`确认立即停止订阅 ${shortenAddress(sub.id)} 并对关联跟单仓位执行一键市价平仓与撤止损？`)) {
      return;
    }
    setBusyKey(`stop-${sub.id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await engineApi.stopSubscription(sub.id);
      setNotice(
        `已停止订阅 ${shortenAddress(sub.id)}（平仓订单: ${res.closedOrders ?? 0}，撤销挂单: ${res.canceledOrders ?? 0}）`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '一键停止平仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  // 聚合所有跟单账户的实时持仓
  const flatPositions = Object.values(hlStates).flatMap((state) =>
    state.positions.map((pos) => ({
      accountAddress: state.address,
      ...pos,
    })),
  );
  const totalUnrealizedPnl = flatPositions.reduce((sum, p) => sum + Number(p.unrealizedPnl || 0), 0);
  const totalPositionValue = flatPositions.reduce((sum, p) => sum + Math.abs(Number(p.positionValue || 0)), 0);

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">跟单控制台 · 订阅与实时仓位</h1>
          <p className="page-desc">
            对接 copy-engine-service (4106)：为最多 5 个独立跟单账户配置鲸鱼跟单策略、风控止损，并支持一键停止平仓。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={loading} onClick={() => void loadAll()}>
            {loading ? '刷新中...' : '刷新订阅与 HL 仓位'}
          </button>
        </div>
      </div>

      {!accessToken && (
        <div className="alert alert-warn">
          <span>当前未登录，仅可查看订阅与仓位；如需绑定您的跟单账户创建订阅，请先登录。</span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setActiveTab('login')}>
            去登录
          </button>
        </div>
      )}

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

      <div className="grid-4">
        <div className="stat-card">
          <span className="stat-label">跟单子账户配额</span>
          <span className="stat-value">{accountSummary?.copyAccounts.length ?? 0} / 5</span>
          <span className="stat-meta">单账户物理隔离不抵消</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">运行中订阅</span>
          <span className="stat-value text-pos">
            {subscriptions.filter((s) => s.status === 'active').length}
          </span>
          <span className="stat-meta">累计订阅数: {subscriptions.length}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">当前持仓总名义价值</span>
          <span className="stat-value">{formatNumber(totalPositionValue, 2)} USDC</span>
          <span className="stat-meta">活跃持仓条目: {flatPositions.length}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">实时未实现盈亏</span>
          <span className={`stat-value ${pnlClassName(totalUnrealizedPnl)}`}>
            {totalUnrealizedPnl > 0 ? '+' : ''}
            {formatNumber(totalUnrealizedPnl, 2)} USDC
          </span>
          <span className="stat-meta">来源: Hyperliquid {network}</span>
        </div>
      </div>

      {/* 创建跟单订阅 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">新建跟单订阅</h2>
          <StatusBadge tone="info">0.05% Builder Fee + 原生止损</StatusBadge>
        </div>
        <form onSubmit={handleCreateSubscription} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="form-grid">
            <div className="field">
              <label className="field-label" htmlFor="sub-copy-acc">
                执行跟单账户 (最多 5 个)
              </label>
              <select
                id="sub-copy-acc"
                className="select"
                value={copyAccountId}
                onChange={(e) => setCopyAccountId(e.target.value)}
              >
                <option value="">请选择跟单子账户</option>
                {(accountSummary?.copyAccounts ?? []).map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    跟单账户 #{acc.derivationIndex} ({shortenAddress(acc.address)})
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-whale-select">
                从鲸鱼池快速选择
              </label>
              <select
                id="sub-whale-select"
                className="select"
                value={whales.some((w) => w.address === whaleAddress) ? whaleAddress : ''}
                onChange={(e) => {
                  if (e.target.value) setWhaleAddress(e.target.value);
                }}
              >
                <option value="">-- 手动输入或选择鲸鱼 --</option>
                {whales.map((w) => (
                  <option key={w.address} value={w.address}>
                    [{w.tier}/{w.status}] {shortenAddress(w.address)} (90D: {formatNumber(w.pnl90dUsdc, 0)} USDC)
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-whale-addr">
                目标鲸鱼地址 (EVM)
              </label>
              <input
                id="sub-whale-addr"
                className="input mono"
                value={whaleAddress}
                onChange={(e) => setWhaleAddress(e.target.value)}
                placeholder="0x..."
                required
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-mode">
                仓位模式
              </label>
              <select
                id="sub-mode"
                className="select"
                value={copyMode}
                onChange={(e) => setCopyMode(e.target.value as CopyMode)}
              >
                <option value="fixed_amount">固定保证金 (fixed_amount)</option>
                <option value="proportional">按比例跟随 (proportional)</option>
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-margin">
                单笔固定保证金 (USDC)
              </label>
              <input
                id="sub-margin"
                className="input mono"
                value={fixedMarginUsdc}
                onChange={(e) => setFixedMarginUsdc(e.target.value)}
                required
              />
            </div>

            {copyMode === 'proportional' && (
              <div className="field">
                <label className="field-label" htmlFor="sub-ratio">
                  按比例系数 (0.1 ~ 10)
                </label>
                <input
                  id="sub-ratio"
                  className="input mono"
                  value={proportionalRatio}
                  onChange={(e) => setProportionalRatio(e.target.value)}
                />
              </div>
            )}

            <div className="field">
              <label className="field-label" htmlFor="sub-lev">
                最大杠杆倍数 (1–50x)
              </label>
              <input
                id="sub-lev"
                type="number"
                min={1}
                max={50}
                className="input mono"
                value={maxLeverage}
                onChange={(e) => setMaxLeverage(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-sl">
                自动触发止损 (%)
              </label>
              <input
                id="sub-sl"
                type="number"
                step="0.5"
                min={0.5}
                max={90}
                className="input mono"
                value={stopLossPct}
                onChange={(e) => setStopLossPct(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-tp">
                止盈比例 (%，可留空)
              </label>
              <input
                id="sub-tp"
                type="number"
                step="0.5"
                className="input mono"
                value={takeProfitPct}
                onChange={(e) => setTakeProfitPct(e.target.value)}
                placeholder="可选"
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-daily-loss">
                单日熔断回撤上限 (%)
              </label>
              <input
                id="sub-daily-loss"
                type="number"
                step="1"
                min={1}
                max={100}
                className="input mono"
                value={dailyMaxLossPct}
                onChange={(e) => setDailyMaxLossPct(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="sub-risk">
                决策风险偏好
              </label>
              <select
                id="sub-risk"
                className="select"
                value={riskPreference}
                onChange={(e) => setRiskPreference(e.target.value as RiskPreference)}
              >
                <option value="conservative">保守 (conservative)</option>
                <option value="balanced">均衡 (balanced)</option>
                <option value="aggressive">激进 (aggressive)</option>
              </select>
            </div>
          </div>

          <div className="row-between">
            <div className="row-gap">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={decisionEnabled}
                  onChange={(e) => setDecisionEnabled(e.target.checked)}
                />
                开仓/加仓接入决策评估（减仓/平仓永久豁免直通）
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={allowEarlyReduce}
                  onChange={(e) => setAllowEarlyReduce(e.target.checked)}
                />
                允许提前减仓退出
              </label>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busyKey === 'create-sub' || !accessToken || (accountSummary?.copyAccounts.length ?? 0) === 0}
            >
              {busyKey === 'create-sub' ? '创建中...' : '+ 创建并激活跟单订阅'}
            </button>
          </div>
        </form>
      </section>

      {/* 跟单订阅列表 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">跟单订阅列表</h2>
          <span className="card-subtitle">共 {subscriptions.length} 个订阅</span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>订阅 ID</th>
                <th>跟单账户</th>
                <th>跟踪鲸鱼</th>
                <th>状态</th>
                <th>模式 / 金额 / 杠杆</th>
                <th>止损 / 止盈 / 熔断</th>
                <th>决策偏好</th>
                <th>更新时间</th>
                <th>控制操作</th>
              </tr>
            </thead>
            <tbody>
              {subscriptions.length === 0 ? (
                <tr>
                  <td colSpan={9} className="empty-box">
                    暂无跟单订阅记录
                  </td>
                </tr>
              ) : (
                subscriptions.map((sub) => (
                  <tr key={sub.id}>
                    <td className="mono">{shortenAddress(sub.id, 6, 4)}</td>
                    <td className="mono">{shortenAddress(sub.copyAccountAddress)}</td>
                    <td className="mono">{shortenAddress(sub.whaleAddress)}</td>
                    <td>
                      <StatusBadge tone={resolveTone(sub.status)}>{sub.status}</StatusBadge>
                    </td>
                    <td className="mono">
                      {sub.copyMode === 'fixed_amount'
                        ? `${sub.fixedMarginUsdc} USDC`
                        : `${sub.proportionalRatio}x`}{' '}
                      · {sub.maxLeverage}x
                    </td>
                    <td className="mono">
                      SL {formatPct(sub.stopLossPct)} /{' '}
                      {sub.takeProfitPct ? `TP ${formatPct(sub.takeProfitPct)}` : 'TP -'} / 日限{' '}
                      {formatPct(sub.dailyMaxLossPct)}
                    </td>
                    <td>
                      <StatusBadge tone={sub.decisionEnabled ? 'info' : 'muted'}>
                        {sub.riskPreference}
                      </StatusBadge>
                    </td>
                    <td className="mono">{formatTime(sub.updatedAt)}</td>
                    <td>
                      <div className="row-gap">
                        {(sub.status === 'active' || sub.status === 'paused') && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyKey === `toggle-${sub.id}`}
                            onClick={() => void handleTogglePause(sub)}
                          >
                            {sub.status === 'active' ? '暂停' : '恢复'}
                          </button>
                        )}
                        {sub.status !== 'stopped' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busyKey === `stop-${sub.id}`}
                            onClick={() => void handleStopAndFlatten(sub)}
                          >
                            {busyKey === `stop-${sub.id}` ? '平仓中...' : '一键停止平仓'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* 当前实时 HL 仓位 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">当前实时永续仓位（Hyperliquid {network.toUpperCase()}）</h2>
          <span className="card-subtitle">直接查询各个跟单子账户在交易所的实际持仓状态</span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>跟单账户</th>
                <th>币种</th>
                <th>方向</th>
                <th>持仓数量</th>
                <th>开仓均价</th>
                <th>仓位名义价值</th>
                <th>未实现盈亏</th>
                <th>强平参考价</th>
                <th>杠杆</th>
              </tr>
            </thead>
            <tbody>
              {flatPositions.length === 0 ? (
                <tr>
                  <td colSpan={9} className="empty-box">
                    当前各跟单账户在 {network} 无活跃永续持仓
                  </td>
                </tr>
              ) : (
                flatPositions.map((pos, idx) => {
                  const szNum = Number(pos.szi);
                  const isLong = szNum > 0;
                  return (
                    <tr key={`${pos.accountAddress}-${pos.coin}-${idx}`}>
                      <td className="mono">{shortenAddress(pos.accountAddress)}</td>
                      <td className="mono" style={{ fontWeight: 700 }}>
                        {pos.coin}
                      </td>
                      <td>
                        <StatusBadge tone={isLong ? 'ok' : 'err'}>
                          {isLong ? '多 LONG' : '空 SHORT'}
                        </StatusBadge>
                      </td>
                      <td className="mono">{pos.szi}</td>
                      <td className="mono">{formatNumber(pos.entryPx, 4)}</td>
                      <td className="mono">{formatNumber(pos.positionValue, 2)} USDC</td>
                      <td className={`mono ${pnlClassName(pos.unrealizedPnl)}`}>
                        {Number(pos.unrealizedPnl) > 0 ? '+' : ''}
                        {formatNumber(pos.unrealizedPnl, 2)} USDC
                      </td>
                      <td className="mono">{formatNumber(pos.liquidationPx, 4)}</td>
                      <td className="mono">
                        {pos.leverageValue ? `${pos.leverageValue}x (${pos.leverageType ?? 'cross'})` : '-'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
