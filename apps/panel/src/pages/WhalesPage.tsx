import { useCallback, useEffect, useState } from 'react';
import type { WhaleDto, WhaleModelVersionDto, WhaleStatus, WhaleTier } from '@echelonfi/contracts';
import { radarApi } from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { formatNumber, formatPct, formatTime, pnlClassName, shortenAddress } from '../utils/format';

export function WhalesPage() {
  const [whales, setWhales] = useState<WhaleDto[]>([]);
  const [totalWhales, setTotalWhales] = useState(0);
  const [models, setModels] = useState<WhaleModelVersionDto[]>([]);

  const [statusFilter, setStatusFilter] = useState<WhaleStatus | ''>('');
  const [tierFilter, setTierFilter] = useState<WhaleTier | ''>('');
  const [operatorName, setOperatorName] = useState('operator-lead');
  const [rollbackReason, setRollbackReason] = useState('人工回滚至历史稳定版本');

  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [whaleRes, modelList] = await Promise.all([
        radarApi.listWhales({
          limit: 100,
          offset: 0,
          status: statusFilter || undefined,
          tier: tierFilter || undefined,
        }),
        radarApi.listModels(),
      ]);
      setWhales(whaleRes.items);
      setTotalWhales(whaleRes.total);
      setModels(modelList);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载鲸鱼雷达与模型版本失败');
    } finally {
      setLoading(false);
    }
  }, [statusFilter, tierFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSyncLeaderboard = async () => {
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const res = await radarApi.syncLeaderboard();
      setNotice(
        `排行榜同步完成：新增/更新 ${res.synced ?? res.updated ?? res.total ?? 0} 位候选鲸鱼`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '同步 Hyperliquid 排行榜失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleToggleWhitelist = async (whale: WhaleDto) => {
    const nextWhitelisted = whale.status !== 'whitelisted';
    setBusyKey(`wl-${whale.address}`);
    setError(null);
    setNotice(null);
    try {
      await radarApi.updateWhitelist({
        address: whale.address,
        whitelisted: nextWhitelisted,
        tier: whale.tier === 'eliminated' && nextWhitelisted ? 'B' : whale.tier,
        reason: nextWhitelisted ? '面板人工加入白名单' : '面板人工移出白名单',
      });
      setNotice(
        `${shortenAddress(whale.address)} 已${nextWhitelisted ? '加入白名单并通知 Ingest 订阅' : '移出白名单'}`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换白名单状态失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRollback = async (version: string) => {
    setBusyKey(`rb-${version}`);
    setError(null);
    setNotice(null);
    try {
      await radarApi.rollbackModel({
        version,
        operator: operatorName.trim() || 'operator',
        reason: rollbackReason.trim() || '面板手动回滚',
      });
      setNotice(`已成功将鲸鱼筛选模型回滚并激活至版本 ${version}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '模型回滚失败');
    } finally {
      setBusyKey(null);
    }
  };

  const whitelistedCount = whales.filter((w) => w.status === 'whitelisted').length;
  const activeModel = models.find((m) => m.status === 'active');

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">鲸鱼雷达 · 候选池与模型版本</h1>
          <p className="page-desc">
            对接 whale-radar-service (4103)：同步 Hyperliquid 排行榜候选池、管理白名单订阅，以及查看或一键回滚 AI 推荐的筛选模型版本。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={loading} onClick={() => void loadAll()}>
            {loading ? '刷新中...' : '刷新列表'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={syncing}
            onClick={handleSyncLeaderboard}
          >
            {syncing ? '同步排行榜中...' : '同步 HL 排行榜'}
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

      <div className="grid-4">
        <div className="stat-card">
          <span className="stat-label">候选池总数</span>
          <span className="stat-value">{totalWhales}</span>
          <span className="stat-meta">当前筛选展示 {whales.length} 条</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">白名单活跃鲸鱼</span>
          <span className="stat-value text-pos">{whitelistedCount}</span>
          <span className="stat-meta">实时推送至 Ingest WS 监听</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">当前激活模型版本</span>
          <span className="stat-value" style={{ fontSize: 16 }}>
            {activeModel?.version ?? '未指定'}
          </span>
          <span className="stat-meta">审批人: {activeModel?.approvedBy ?? '-'}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">历史模型版本数</span>
          <span className="stat-value">{models.length}</span>
          <span className="stat-meta">支持一键安全回滚</span>
        </div>
      </div>

      {/* 候选池与白名单表格 */}
      <section className="card">
        <div className="row-between">
          <h2 className="card-title">鲸鱼候选池与白名单控制台</h2>
          <div className="row-gap">
            <select
              aria-label="按状态筛选"
              className="select"
              style={{ width: 150 }}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as WhaleStatus | '')}
            >
              <option value="">全部状态</option>
              <option value="whitelisted">白名单 (whitelisted)</option>
              <option value="candidate">候选 (candidate)</option>
              <option value="demoted">已降级 (demoted)</option>
              <option value="eliminated">已淘汰 (eliminated)</option>
            </select>
            <select
              aria-label="按分级筛选"
              className="select"
              style={{ width: 130 }}
              value={tierFilter}
              onChange={(e) => setTierFilter(e.target.value as WhaleTier | '')}
            >
              <option value="">全部分级</option>
              <option value="S">S 级</option>
              <option value="A">A 级</option>
              <option value="B">B 级</option>
              <option value="eliminated">淘汰级</option>
            </select>
          </div>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>鲸鱼地址</th>
                <th>来源 / 风格</th>
                <th>状态</th>
                <th>分级 / 评分</th>
                <th>90D 收益 (USDC)</th>
                <th>胜率 / 60s 留存</th>
                <th>最大回撤 / 均杠杆</th>
                <th>模型版本</th>
                <th>白名单开关</th>
              </tr>
            </thead>
            <tbody>
              {whales.length === 0 ? (
                <tr>
                  <td colSpan={9} className="empty-box">
                    暂无鲸鱼数据，请点击右上角「同步 HL 排行榜」拉取候选池
                  </td>
                </tr>
              ) : (
                whales.map((w) => {
                  const isWhitelisted = w.status === 'whitelisted';
                  return (
                    <tr key={w.address}>
                      <td>
                        <div className="mono">{shortenAddress(w.address)}</div>
                        {w.demotionReason && (
                          <div className="text-neg" style={{ fontSize: 11 }}>
                            降级原因: {w.demotionReason}
                          </div>
                        )}
                      </td>
                      <td>
                        <div>{w.source}</div>
                        <div className="text-muted" style={{ fontSize: 11 }}>
                          {w.styleTag ?? '-'}
                        </div>
                      </td>
                      <td>
                        <StatusBadge tone={resolveTone(w.status)}>{w.status}</StatusBadge>
                      </td>
                      <td className="mono">
                        <StatusBadge tone={resolveTone(w.tier)}>{w.tier}</StatusBadge>{' '}
                        <span>{w.score !== null ? w.score.toFixed(1) : '-'}</span>
                      </td>
                      <td className={`mono ${pnlClassName(w.pnl90dUsdc)}`}>
                        {formatNumber(w.pnl90dUsdc, 2)}
                      </td>
                      <td className="mono">
                        {formatPct(w.winRate)} / {formatPct(w.retentionRate60s)}
                      </td>
                      <td className="mono">
                        {formatPct(w.maxDrawdown)} / {w.avgLeverage !== null ? `${w.avgLeverage.toFixed(1)}x` : '-'}
                      </td>
                      <td className="mono">{w.modelVersion ?? '-'}</td>
                      <td>
                        <button
                          type="button"
                          className={`btn btn-sm ${isWhitelisted ? 'btn-danger' : 'btn-success'}`}
                          disabled={busyKey === `wl-${w.address}`}
                          onClick={() => void handleToggleWhitelist(w)}
                        >
                          {busyKey === `wl-${w.address}`
                            ? '更新中...'
                            : isWhitelisted
                              ? '移出白名单'
                              : '加入白名单'}
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* AI 推荐模型版本与一键回滚 */}
      <section className="card">
        <div className="row-between">
          <div>
            <h2 className="card-title">AI 推荐模型版本历史与一键回滚</h2>
            <div className="card-subtitle">由 AI 量化研究中心提交审批并发布的筛选模型版本</div>
          </div>
          <div className="row-gap">
            <input
              aria-label="操作员名称"
              className="input"
              style={{ width: 150 }}
              value={operatorName}
              onChange={(e) => setOperatorName(e.target.value)}
              placeholder="操作员名称"
            />
            <input
              aria-label="回滚原因"
              className="input"
              style={{ width: 220 }}
              value={rollbackReason}
              onChange={(e) => setRollbackReason(e.target.value)}
              placeholder="回滚原因说明"
            />
          </div>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>版本号</th>
                <th>状态</th>
                <th>版本说明</th>
                <th>规则 / 权重配置摘要</th>
                <th>审批人</th>
                <th>激活时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {models.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-box">
                    暂无模型版本记录（可在「AI 量化与审批」页触发研究并批准提案生成）
                  </td>
                </tr>
              ) : (
                models.map((m) => (
                  <tr key={m.version}>
                    <td className="mono">{m.version}</td>
                    <td>
                      <StatusBadge tone={resolveTone(m.status)}>{m.status}</StatusBadge>
                    </td>
                    <td>{m.description}</td>
                    <td
                      className="mono"
                      style={{
                        maxWidth: 280,
                        minWidth: 180,
                        fontSize: 11,
                        whiteSpace: 'normal',
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-all',
                      }}
                    >
                      {JSON.stringify({ rules: m.rulesConfig, weights: m.weightsConfig }).slice(0, 120)}
                    </td>
                    <td className="mono">{m.approvedBy ?? '-'}</td>
                    <td className="mono">{formatTime(m.activatedAt ?? m.createdAt)}</td>
                    <td>
                      {m.status === 'active' ? (
                        <StatusBadge tone="ok">当前运行中</StatusBadge>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-amber"
                          disabled={busyKey === `rb-${m.version}`}
                          onClick={() => void handleRollback(m.version)}
                        >
                          {busyKey === `rb-${m.version}` ? '回滚中...' : '一键回滚到此版本'}
                        </button>
                      )}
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
