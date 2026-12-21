import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  KoiCandidateDto,
  KoiFilterRulesetDto,
  KoiRiskProfile,
  WhaleDto,
  WhaleModelVersionDto,
  WhaleTier,
} from '@echelonfi/contracts';
import { ServiceApiError } from '../api/client';
import { radarApi } from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { useSession } from '../state/session';
import {
  formatPct,
  formatProfitFactor,
  formatTime,
  formatWhaleFreq,
  isAnomalyOrEliminatedKoi,
  RISK_PROFILE_META,
  shortenAddress,
} from '../utils/format';

type KoiSortMode = 'profit_factor' | 'win_rate' | 'low_freq' | 'default';
type RadarSubTab = 'pool' | 'candidates' | 'rulesets';

function formatLastTradeAgo(
  lastTradeTimeMs: number | null | undefined,
  hasProfile: boolean,
): string {
  if (lastTradeTimeMs === null || lastTradeTimeMs === undefined || !Number.isFinite(lastTradeTimeMs)) {
    return hasProfile ? '近 30 天无成交' : '待刷新';
  }
  const diffMs = Math.max(0, Date.now() - lastTradeTimeMs);
  if (diffMs < 60_000) return '刚刚';
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs < 24 * 3_600_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`;
  return `${Math.floor(diffMs / (24 * 3_600_000))} 天前`;
}

export function WhalesPage() {
  const { goToCopyWithWhales } = useSession();
  const [koiList, setKoiList] = useState<WhaleDto[]>([]);
  const [totalKoi, setTotalKoi] = useState(0);
  const [models, setModels] = useState<WhaleModelVersionDto[]>([]);
  const [candidates, setCandidates] = useState<KoiCandidateDto[]>([]);
  const [candidateBreakdown, setCandidateBreakdown] = useState<Record<string, number>>({});
  const [candidateTotal, setCandidateTotal] = useState(0);
  const [onlyPassedCandidates, setOnlyPassedCandidates] = useState(false);
  const [rulesets, setRulesets] = useState<KoiFilterRulesetDto[]>([]);
  const [radarTab, setRadarTab] = useState<RadarSubTab>('pool');
  const [selectedSet, setSelectedSet] = useState<Set<string>>(() => new Set());

  const [tierFilter, setTierFilter] = useState<WhaleTier | ''>('');
  const [riskFilter, setRiskFilter] = useState<KoiRiskProfile | ''>('');
  const [showInactive, setShowInactive] = useState(false);
  const [sortMode, setSortMode] = useState<KoiSortMode>('profit_factor');
  const [operatorName, setOperatorName] = useState('operator-lead');
  const [rollbackReason, setRollbackReason] = useState('人工回滚至历史稳定版本');

  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [refreshingMetrics, setRefreshingMetrics] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [koiRes, modelList, candRes, rulesetList] = await Promise.all([
        radarApi.listWhales({
          limit: 200,
          offset: 0,
          tier: tierFilter || undefined,
          riskProfile: riskFilter || undefined,
          includeInactive: showInactive || undefined,
        }),
        radarApi.listModels(),
        radarApi
          .listCandidatesV2({
            limit: 100,
            offset: 0,
            onlyPassed: onlyPassedCandidates || undefined,
          })
          .catch(() => ({ items: [], total: 0, statusBreakdown: {} })),
        radarApi.listRulesetsV2().catch(() => []),
      ]);
      setKoiList(koiRes.items);
      setTotalKoi(koiRes.total);
      setModels(modelList);
      setCandidates(candRes.items);
      setCandidateTotal(candRes.total);
      setCandidateBreakdown(candRes.statusBreakdown);
      setRulesets(rulesetList);
      // 刷新后自动剔除已变为休眠的勾选地址
      const inactiveAddrs = new Set(
        koiRes.items.filter((k) => k.isActive === false).map((k) => k.address.toLowerCase()),
      );
      if (inactiveAddrs.size > 0) {
        setSelectedSet((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const addr of prev) {
            if (inactiveAddrs.has(addr)) changed = true;
            else next.add(addr);
          }
          return changed ? next : prev;
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载锦鲤池与模型版本失败');
    } finally {
      setLoading(false);
    }
  }, [tierFilter, riskFilter, showInactive, onlyPassedCandidates]);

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
        `排行榜同步完成：新增/更新 ${res.synced ?? res.updated ?? res.total ?? 0} 位锦鲤${
          res.profiledCount !== undefined ? `，已计算 ${res.profiledCount} 位完整交易画像` : ''
        }`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '同步 Hyperliquid 排行榜失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleRefreshMetrics = async () => {
    setRefreshingMetrics(true);
    setError(null);
    setNotice(null);
    try {
      const res = await radarApi.refreshMetrics(200);
      setNotice(
        `指标刷新完成：已基于主网近 30 天成交更新 ${res.updatedCount} / ${res.totalChecked} 位锦鲤的活跃状态、操作频率、胜率、综合盈亏比、回撤与均杠杆。`,
      );
      await loadAll();
    } catch (err) {
      if (err instanceof ServiceApiError && err.status === 404) {
        setError(
          '后端锦鲤雷达服务尚未加载最新指标接口（HTTP 404），请在运行 yarn dev:all 的终端按 Ctrl+C 重新启动 yarn dev:all 后重试。',
        );
      } else {
        setError(err instanceof Error ? err.message : '刷新锦鲤交易画像失败');
      }
    } finally {
      setRefreshingMetrics(false);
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
      setNotice(`已成功将锦鲤筛选模型回滚并激活至版本 ${version}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '模型回滚失败');
    } finally {
      setBusyKey(null);
    }
  };

  const toggleSelect = (whale: WhaleDto) => {
    if (whale.isActive === false) return;
    const key = whale.address.toLowerCase();
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < 8) next.add(key);
      return next;
    });
  };

  const displayKoi = useMemo(() => {
    const base = koiList.filter((k) => !isAnomalyOrEliminatedKoi(k));
    const afterRisk = riskFilter ? base.filter((k) => k.riskProfile === riskFilter) : base;
    const list = showInactive ? [...afterRisk] : afterRisk.filter((k) => k.isActive !== false);
    const comparePriority = (a: WhaleDto, b: WhaleDto): number => {
      const actDiff = Number(a.isActive === false) - Number(b.isActive === false);
      if (actDiff !== 0) return actDiff;
      return Number(b.antiCheatStatus === 'passed') - Number(a.antiCheatStatus === 'passed');
    };
    const getRealPf = (k: WhaleDto): number | null => {
      if (k.noLossSample || k.profitFactor === null || k.profitFactor === undefined) return null;
      return k.profitFactor >= 99 ? null : k.profitFactor;
    };
    if (sortMode === 'default') {
      return list.sort(comparePriority);
    }
    if (sortMode === 'profit_factor') {
      return list.sort((a, b) => {
        const priDiff = comparePriority(a, b);
        if (priDiff !== 0) return priDiff;
        const pfA = getRealPf(a);
        const pfB = getRealPf(b);
        if ((pfA !== null) !== (pfB !== null)) return Number(pfB !== null) - Number(pfA !== null);
        if (pfA !== null && pfB !== null && pfB !== pfA) return pfB - pfA;
        return (b.winRate ?? -1) - (a.winRate ?? -1);
      });
    }
    if (sortMode === 'win_rate') {
      return list.sort((a, b) => {
        const priDiff = comparePriority(a, b);
        if (priDiff !== 0) return priDiff;
        const wrA = a.winRate ?? -1;
        const wrB = b.winRate ?? -1;
        if (wrB !== wrA) return wrB - wrA;
        return (getRealPf(b) ?? -1) - (getRealPf(a) ?? -1);
      });
    }
    return list.sort((a, b) => {
      const priDiff = comparePriority(a, b);
      if (priDiff !== 0) return priDiff;
      const hasA = (a.tradesPerDay ?? 0) > 0 && (a.closedTradeCount ?? 0) > 0;
      const hasB = (b.tradesPerDay ?? 0) > 0 && (b.closedTradeCount ?? 0) > 0;
      if (hasA !== hasB) return Number(hasB) - Number(hasA);
      if (!hasA && !hasB) return 0;
      return (a.tradesPerDay ?? 9999) - (b.tradesPerDay ?? 9999);
    });
  }, [koiList, sortMode, showInactive, riskFilter]);

  const activeModel = models.find((m) => m.status === 'active');
  const cleanKoiList = koiList.filter((k) => !isAnomalyOrEliminatedKoi(k));
  const activeCount = cleanKoiList.filter((k) => k.isActive !== false).length;
  const inactiveCount = cleanKoiList.filter((k) => k.isActive === false).length;
  const profiledCount = cleanKoiList.filter(
    (k) => k.tradesPerDay !== null && k.tradesPerDay !== undefined,
  ).length;
  const selectedList = [...selectedSet];

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">锦鲤池 · 交易质量雷达与模型版本</h1>
          <p className="page-desc">
            展示池内全部锦鲤的完整真实指标（操作频率、胜率、综合盈亏比、回撤与杠杆）；勾选多位锦鲤组成组合，交由快速决策模型动态分配跟哪个、跟多少。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={loading} onClick={() => void loadAll()}>
            {loading ? '刷新中...' : '刷新列表'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={refreshingMetrics}
            onClick={() => void handleRefreshMetrics()}
          >
            {refreshingMetrics ? '计算画像中...' : '刷新全部锦鲤指标'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={syncing}
            onClick={() => void handleSyncLeaderboard()}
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
          <span className="stat-label">{showInactive ? '锦鲤池总数（含休眠）' : '活跃锦鲤数'}</span>
          <span className="stat-value">{totalKoi}</span>
          <span className="stat-meta">
            {showInactive
              ? `活跃 ${activeCount} 位 · 休眠 ${inactiveCount} 位`
              : `当前筛选展示 ${displayKoi.length} 位活跃锦鲤`}
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label">已计算完整画像</span>
          <span className="stat-value text-pos">{profiledCount}</span>
          <span className="stat-meta">已自动排除异常淘汰与近 7 天交易不足 20 笔的账号</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">当前已勾选组合</span>
          <span className="stat-value">{selectedList.length} / 8</span>
          <span className="stat-meta">支持多锦鲤组合回测与智能跟单</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">当前激活模型版本</span>
          <span className="stat-value" style={{ fontSize: 16 }}>
            {activeModel?.version ?? '未指定'}
          </span>
          <span className="stat-meta">审批人: {activeModel?.approvedBy ?? '-'}</span>
        </div>
      </div>

      {/* 顶层视图切换：活跃锦鲤池 / V3 数据中心候选池 / 筛选规则集治理 */}
      <div className="sub-tabs" role="tablist" aria-label="锦鲤雷达子视图" style={{ marginBottom: 12 }}>
        <button
          type="button"
          className={`sub-tab ${radarTab === 'pool' ? 'active' : ''}`}
          onClick={() => setRadarTab('pool')}
        >
          1. 活跃锦鲤池（跟单组合）
        </button>
        <button
          type="button"
          className={`sub-tab ${radarTab === 'candidates' ? 'active' : ''}`}
          onClick={() => setRadarTab('candidates')}
        >
          2. V3 本地候选池与反作弊审计 ({candidateTotal})
        </button>
        <button
          type="button"
          className={`sub-tab ${radarTab === 'rulesets' ? 'active' : ''}`}
          onClick={() => setRadarTab('rulesets')}
        >
          3. 筛选规则集治理 ({rulesets.length})
        </button>
      </div>

      {radarTab === 'candidates' && (
        <section className="card">
          <div className="row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 className="card-title">数据中心独立发现候选池 (零排行榜驱动)</h2>
              <div className="card-subtitle">
                状态分布：{Object.entries(candidateBreakdown).map(([k, v]) => `${k}=${v}`).join(' · ') || '-'}
              </div>
            </div>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={onlyPassedCandidates}
                onChange={(e) => setOnlyPassedCandidates(e.target.checked)}
              />
              仅看反作弊通过 (passed)
            </label>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>交易者地址</th>
                  <th>回溯状态</th>
                  <th>反作弊裁决 / 原因</th>
                  <th>分级 / 评分</th>
                  <th>风险风格</th>
                  <th>风格标签</th>
                  <th>15s / 30s 净期望 (bps)</th>
                  <th>MtM MDD / 完整轮次</th>
                  <th>K 线覆盖率</th>
                </tr>
              </thead>
              <tbody>
                {candidates.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="empty-box">暂无 V3 候选池数据</td>
                  </tr>
                ) : (
                  candidates.map((c) => {
                    const riskMeta = c.riskProfile ? RISK_PROFILE_META[c.riskProfile] : null;
                    return (
                    <tr key={c.address}>
                      <td className="mono" style={{ maxWidth: 112, whiteSpace: 'nowrap' }} title={c.address}>
                        {shortenAddress(c.address, 4, 4)}
                      </td>
                      <td>
                        <StatusBadge tone={c.backfillStatus === 'backfilled' ? 'ok' : 'info'}>
                          {c.backfillStatus}
                        </StatusBadge>
                      </td>
                      <td>
                        <StatusBadge tone={c.antiCheatStatus === 'passed' ? 'ok' : 'warn'}>
                          {c.antiCheatStatus}
                        </StatusBadge>
                        {c.rejectReasons.length > 0 && (
                          <div className="text-neg mono" style={{ fontSize: 10.5 }}>
                            {c.rejectReasons.join(', ')}
                          </div>
                        )}
                      </td>
                      <td className="mono">
                        {c.tier ?? '-'} / {c.copyabilityScore !== null ? c.copyabilityScore.toFixed(1) : '-'}
                      </td>
                      <td>
                        {riskMeta ? (
                          <span title={c.riskProfileReason ?? undefined}>
                            <StatusBadge tone={riskMeta.tone}>{riskMeta.label}</StatusBadge>
                          </span>
                        ) : (
                          '-'
                        )}
                      </td>
                      <td className="mono">{c.styleTag ?? '-'}</td>
                      <td className="mono">
                        {c.netCopyExpectancy15sAllInBps !== null ? c.netCopyExpectancy15sAllInBps.toFixed(1) : '-'} /{' '}
                        {c.netCopyExpectancy30sAllInBps !== null ? c.netCopyExpectancy30sAllInBps.toFixed(1) : '-'}
                      </td>
                      <td className="mono">
                        {formatPct(c.mtmMaxDrawdown)} / {c.completeRoundTrips ?? '-'}
                      </td>
                      <td className="mono">{formatPct(c.candleCoverageRatio)}</td>
                    </tr>
                  );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {radarTab === 'rulesets' && (
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">锦鲤雷达 V2/V3 筛选规则集治理 (radar.filter_rulesets)</h2>
            <StatusBadge tone="info">Promotion Gate 防篡改</StatusBadge>
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>规则集版本</th>
                  <th>名称</th>
                  <th>状态</th>
                  <th>父版本</th>
                  <th>激活时间</th>
                  <th>OOS 验证摘要</th>
                </tr>
              </thead>
              <tbody>
                {rulesets.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty-box">暂无规则集记录</td>
                  </tr>
                ) : (
                  rulesets.map((r) => (
                    <tr key={r.rulesetVersion}>
                      <td className="mono" style={{ fontWeight: 600 }}>{r.rulesetVersion}</td>
                      <td>{r.name}</td>
                      <td>
                        <StatusBadge tone={resolveTone(r.status)}>{r.status}</StatusBadge>
                      </td>
                      <td className="mono">{r.parentVersion ?? '-'}</td>
                      <td className="mono">{formatTime(r.activatedAt)}</td>
                      <td className="mono" style={{ fontSize: 10.5, maxWidth: 320 }}>
                        {r.oosValidationSummary ? JSON.stringify(r.oosValidationSummary).slice(0, 140) : '-'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 多选组合操作条 */}
      {radarTab === 'pool' && (
      <section className="card">
        <div className="row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
          <div className="row-gap" style={{ flexWrap: 'wrap' }}>
            <h2 className="card-title">锦鲤池（多选组合跟单）</h2>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const top3 = displayKoi
                  .filter((k) => k.isActive !== false && (k.closedTradeCount ?? 0) > 0)
                  .slice(0, 3)
                  .map((k) => k.address.toLowerCase());
                setSelectedSet(new Set(top3));
              }}
            >
              一键勾选前 3 位
            </button>
            {selectedList.length > 0 && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => goToCopyWithWhales(selectedList, true)}
                >
                  组合回测决策效果 ({selectedList.length})
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => goToCopyWithWhales(selectedList, false)}
                >
                  去智能跟单 ({selectedList.length} 位锦鲤) →
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setSelectedSet(new Set())}
                >
                  清空选择
                </button>
              </>
            )}
          </div>

          <div className="row-gap" style={{ flexWrap: 'wrap' }}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
              />
              <span>显示休眠账号</span>
            </label>
            <select
              aria-label="按分级筛选"
              className="select"
              style={{ width: 120 }}
              value={tierFilter}
              onChange={(e) => setTierFilter(e.target.value as WhaleTier | '')}
            >
              <option value="">全部分级</option>
              <option value="S">S 级</option>
              <option value="A">A 级</option>
              <option value="B">B 级</option>
            </select>
            <select
              aria-label="按风险风格筛选"
              className="select"
              style={{ width: 125 }}
              value={riskFilter}
              onChange={(e) => setRiskFilter(e.target.value as KoiRiskProfile | '')}
            >
              <option value="">全部风险风格</option>
              <option value="conservative">保守</option>
              <option value="balanced">均衡</option>
              <option value="aggressive">激进</option>
            </select>
            <select
              aria-label="排序方式"
              className="select"
              style={{ width: 185 }}
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as KoiSortMode)}
            >
              <option value="profit_factor">按综合盈亏比排序</option>
              <option value="win_rate">按胜率从高到低</option>
              <option value="low_freq">低频波段优先（易跟单）</option>
              <option value="default">默认综合评分</option>
            </select>
          </div>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 42 }}>选入</th>
                <th style={{ width: 112, maxWidth: 120, whiteSpace: 'nowrap' }}>锦鲤地址</th>
                <th>风险风格</th>
                <th>来源 / 风格</th>
                <th>分级 / 评分</th>
                <th>最近交易</th>
                <th>近 7 天笔数</th>
                <th>操作频率</th>
                <th>胜率（样本）</th>
                <th>综合盈亏比</th>
                <th>最大回撤 / 均杠杆</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {displayKoi.length === 0 ? (
                <tr>
                  <td colSpan={12} className="empty-box">
                    {showInactive
                      ? '暂无符合条件的锦鲤数据，请点击右上角「同步 HL 排行榜」或调整筛选条件'
                      : '当前筛选下暂无符合条件的活跃锦鲤（需近 7 天交易 ≥ 20 笔且无异常淘汰），可勾选「显示休眠账号」查看'}
                  </td>
                </tr>
              ) : (
                displayKoi.map((k) => {
                  const inactive = k.isActive === false;
                  const checked = !inactive && selectedSet.has(k.address.toLowerCase());
                  const hasProfile = k.tradesPerDay !== null && k.tradesPerDay !== undefined;
                  const pf = k.profitFactor ?? null;
                  const isNoLoss = Boolean(k.noLossSample) || (pf !== null && pf >= 99);
                  const pfClass =
                    inactive || pf === null || isNoLoss
                      ? 'text-muted'
                      : pf >= 1.5
                        ? 'text-pos'
                        : pf < 1
                          ? 'text-neg'
                          : '';
                  const riskMeta = k.riskProfile ? RISK_PROFILE_META[k.riskProfile] : null;
                  const freqTone = !k.freqLabel
                    ? 'muted'
                    : k.freqLabel === '低频波段' || k.freqLabel === '超低频波段'
                      ? 'ok'
                      : k.freqLabel === '中频日内'
                        ? 'info'
                        : 'warn';
                  return (
                    <tr
                      key={k.address}
                      className={checked ? 'bt-row-active' : undefined}
                      onClick={() => toggleSelect(k)}
                      style={
                        inactive
                          ? { opacity: 0.52, cursor: 'not-allowed' }
                          : { cursor: 'pointer' }
                      }
                      title={inactive ? (k.inactiveReason ?? '休眠账号，不可勾选进跟单组合') : undefined}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`选择锦鲤 ${shortenAddress(k.address, 4, 4)}`}
                          checked={checked}
                          disabled={inactive}
                          title={inactive ? (k.inactiveReason ?? '休眠账号不可勾选') : undefined}
                          onChange={() => toggleSelect(k)}
                        />
                      </td>
                      <td style={{ width: 112, maxWidth: 120, whiteSpace: 'nowrap' }}>
                        <div className="mono" title={k.address}>
                          {shortenAddress(k.address, 4, 4)}
                        </div>
                        {inactive && (
                          <div style={{ marginTop: 2, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                            <StatusBadge tone="muted">休眠</StatusBadge>
                          </div>
                        )}
                      </td>
                      <td title={k.riskProfileReason ?? undefined}>
                        {riskMeta ? (
                          <StatusBadge tone={inactive ? 'muted' : riskMeta.tone}>
                            {riskMeta.label}
                          </StatusBadge>
                        ) : (
                          <span className="text-muted">-</span>
                        )}
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span>{k.source}</span>
                          {k.antiCheatStatus === 'passed' ? (
                            <StatusBadge tone="ok">V2验真</StatusBadge>
                          ) : (
                            <StatusBadge tone="muted">未过V2</StatusBadge>
                          )}
                        </div>
                        <div className="text-muted" style={{ fontSize: 11 }}>
                          {k.styleTag ?? '-'}
                        </div>
                      </td>
                      <td className="mono">
                        <StatusBadge tone={inactive ? 'muted' : resolveTone(k.tier)}>
                          {k.tier}
                        </StatusBadge>{' '}
                        <span>{k.score !== null ? k.score.toFixed(1) : '-'}</span>
                      </td>
                      <td>
                        <div
                          className={`mono ${inactive ? 'text-muted' : ''}`}
                          title={k.lastTradeTimeMs ? formatTime(k.lastTradeTimeMs) : undefined}
                        >
                          {formatLastTradeAgo(k.lastTradeTimeMs, hasProfile)}
                        </div>
                      </td>
                      <td className="mono">
                        {k.recentTrades7d !== null && k.recentTrades7d !== undefined
                          ? `${k.recentTrades7d} 笔`
                          : '-'}
                      </td>
                      <td>
                        <div className="mono" style={{ fontWeight: 600 }}>
                          {formatWhaleFreq(k.tradesPerDay)}
                        </div>
                        {k.freqLabel && (
                          <StatusBadge tone={inactive ? 'muted' : freqTone}>
                            {k.freqLabel}
                          </StatusBadge>
                        )}
                      </td>
                      <td>
                        <div
                          className={`mono ${
                            inactive || k.winRate === null
                              ? ''
                              : k.winRate >= 0.55
                                ? 'text-pos'
                                : k.winRate < 0.45
                                  ? 'text-neg'
                                  : ''
                          }`}
                          style={{ fontWeight: 600 }}
                        >
                          {formatPct(k.winRate)}
                        </div>
                        <div className="text-muted mono" style={{ fontSize: 11 }}>
                          {k.closedTradeCount !== null && k.closedTradeCount !== undefined
                            ? `样本 ${k.closedTradeCount} 笔`
                            : '待刷新'}
                        </div>
                      </td>
                      <td>
                        <div
                          className={`mono ${pfClass}`}
                          style={{ fontWeight: 700, fontSize: isNoLoss ? 12 : 14 }}
                          title={
                            isNoLoss
                              ? '窗口内无亏损平仓记录，可能存在未平浮亏或单笔拆单止盈，盈亏比不可算'
                              : undefined
                          }
                        >
                          {formatProfitFactor(pf, k.noLossSample)}
                        </div>
                        <div className="text-muted mono" style={{ fontSize: 11 }}>
                          {isNoLoss ? '仅单边平仓' : `单笔均比 ${formatProfitFactor(k.payoffRatio, k.noLossSample)}`}
                        </div>
                      </td>
                      <td className="mono">
                        {formatPct(k.maxDrawdown)} /{' '}
                        {k.avgLeverage !== null ? `${k.avgLeverage.toFixed(1)}x` : '-'}
                      </td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <div className="row-gap">
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={inactive}
                            title={inactive ? (k.inactiveReason ?? '休眠账号不可加入跟单') : undefined}
                            onClick={() =>
                              goToCopyWithWhales(
                                selectedSet.size > 0
                                  ? Array.from(new Set([...selectedSet, k.address.toLowerCase()]))
                                  : [k.address],
                                false,
                              )
                            }
                          >
                            {inactive ? '已休眠' : checked ? '用此组合跟单' : '加入跟单'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={inactive}
                            title={inactive ? (k.inactiveReason ?? '休眠账号不可回测') : undefined}
                            onClick={() =>
                              goToCopyWithWhales(
                                selectedSet.size > 0
                                  ? Array.from(new Set([...selectedSet, k.address.toLowerCase()]))
                                  : [k.address],
                                true,
                              )
                            }
                          >
                            回测效果
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
      )}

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
                    暂无模型版本记录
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
                    <td className="mono" style={{ fontSize: 11, maxWidth: 260 }}>
                      {JSON.stringify(m.weightsConfig)}
                    </td>
                    <td>{m.approvedBy ?? '-'}</td>
                    <td className="mono">{formatTime(m.activatedAt)}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={m.status === 'active' || busyKey === `rb-${m.version}`}
                        onClick={() => void handleRollback(m.version)}
                      >
                        {m.status === 'active'
                          ? '当前激活'
                          : busyKey === `rb-${m.version}`
                            ? '回滚中...'
                            : '一键回滚'}
                      </button>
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
