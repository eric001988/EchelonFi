import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CONTRACT_VERSION,
  type ExecutionDto,
  type GlobalRiskStateDto,
  type IngestStatusResponse,
  type MarketSnapshotListResponse,
} from '@echelonfi/contracts';
import {
  dataCenterApi,
  engineApi,
  fetchAllServicesHealth,
  ingestApi,
  intelApi,
  type ServiceHealthItem,
} from '../api/services';
import { resolveTone, StatusBadge } from '../components/StatusBadge';
import { useSession } from '../state/session';
import { formatNumber, formatPct, formatTime } from '../utils/format';

export function SystemStatusPage() {
  const { network } = useSession();

  const [services, setServices] = useState<ServiceHealthItem[]>([]);
  const [ingestMetrics, setIngestMetrics] = useState<IngestStatusResponse | null>(null);
  const [snapshotsRes, setSnapshotsRes] = useState<MarketSnapshotListResponse | null>(null);
  const [globalRisk, setGlobalRisk] = useState<GlobalRiskStateDto | null>(null);
  const [dcStatus, setDcStatus] = useState<Record<string, unknown> | null>(null);
  const [intelStatus, setIntelStatus] = useState<Record<string, unknown> | null>(null);
  const [executions, setExecutions] = useState<ExecutionDto[]>([]);

  const [loading, setLoading] = useState(false);
  const [refreshingIntel, setRefreshingIntel] = useState(false);
  const [triggeringJob, setTriggeringJob] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [healthList, ingestRes, snapRes, riskRes, execRes, dcRes, intelRes] = await Promise.all([
        fetchAllServicesHealth(),
        ingestApi.getMetrics().catch(() => null),
        intelApi.getSnapshots(network).catch(() => null),
        intelApi.getGlobalRisk().catch(() => null),
        engineApi.listExecutions(500, 0).catch(() => ({ items: [], total: 0 })),
        dataCenterApi.getSyncStatus(),
        intelApi.getCollectorStatus(),
      ]);
      setServices(healthList);
      setIngestMetrics(ingestRes);
      setSnapshotsRes(snapRes);
      setGlobalRisk(riskRes);
      setExecutions(execRes.items);
      setDcStatus(dcRes);
      setIntelStatus(intelRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载系统健康状态失败');
    } finally {
      setLoading(false);
    }
  }, [network]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleRefreshSnapshots = async () => {
    setRefreshingIntel(true);
    setError(null);
    setNotice(null);
    try {
      const res = await intelApi.refreshSnapshots(network);
      setSnapshotsRes(res);
      setNotice(`已触发 intel-service 刷新行情快照，共 ${res.snapshots.length} 个币种`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '触发情报快照刷新失败');
    } finally {
      setRefreshingIntel(false);
    }
  };

  const feeStats = useMemo(() => {
    let builderFeeTotal = 0;
    let takerFeeTotal = 0;
    for (const ex of executions) {
      builderFeeTotal += Number(ex.builderFeeUsdc || 0);
      takerFeeTotal += Number(ex.feeUsdc || 0);
    }
    return {
      builderFeeTotal,
      takerFeeTotal,
      count: executions.length,
    };
  }, [executions]);

  const handleTriggerDcJob = async (job: string) => {
    setTriggeringJob(`dc-${job}`);
    setError(null);
    setNotice(null);
    try {
      await dataCenterApi.triggerSync(job, true);
      setNotice(`已向 data-center-service (4108) 触发后台任务: ${job}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : `触发数据中心任务 ${job} 失败`);
    } finally {
      setTriggeringJob(null);
    }
  };

  const handleTriggerIntelSync = async () => {
    setTriggeringJob('intel-all');
    setError(null);
    setNotice(null);
    try {
      await intelApi.triggerMediaSync({ target: 'all', mode: 'realtime' });
      setNotice('已触发 intel-service (4104) 多线程情报同步');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '触发多线程情报同步失败');
    } finally {
      setTriggeringJob(null);
    }
  };

  const onlineCount = services.filter((s) => s.online).length;
  const totalServices = services.length || 8;
  const compatibleCount = services.filter(
    (s) => s.online && s.health?.contractVersion === CONTRACT_VERSION,
  ).length;

  const dcUniverse = (dcStatus?.universe ?? null) as Record<string, number> | null;
  const dcWs = (dcStatus?.wsDaemon ?? null) as Record<string, unknown> | null;
  const dcBackfill = (dcStatus?.backfillProgress ?? null) as Record<string, { completed?: number; total?: number }> | null;
  const dcLimiter = (dcStatus?.rateLimiter ?? null) as Record<string, number> | null;
  const dcCh = (dcStatus?.clickhouseTables ?? null) as Record<string, unknown> | null;
  const dcCandidates = (dcStatus?.candidatesByBackfillStatus ?? null) as Record<string, number> | null;
  const intelWorkerPool = (intelStatus?.workerPool ?? null) as Record<string, unknown> | null;
  const intelMacros = (Array.isArray(intelStatus?.macroIndices) ? intelStatus.macroIndices : []) as Array<Record<string, unknown>>;
  const intelScheduler = (intelStatus?.scheduler ?? null) as { jobs?: Record<string, Record<string, unknown>> } | null;

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">系统监控与健康矩阵</h1>
          <p className="page-desc">
            实时巡检 8 个微服务 (4101–4108) 健康状态、@echelonfi/contracts ({CONTRACT_VERSION}) 兼容性、常驻 371 永续交易数据中心 (4108) 与 4 线程消息情报中心 (4104)。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" disabled={refreshingIntel} onClick={handleRefreshSnapshots}>
            {refreshingIntel ? '采集中...' : '手动刷新情报快照'}
          </button>
          <button type="button" className="btn btn-primary" disabled={loading} onClick={() => void loadAll()}>
            {loading ? '巡检中...' : '全面巡检刷新'}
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

      {/* 核心指标卡片 */}
      <div className="grid-4">
        <div className="stat-card">
          <span className="stat-label">微服务在线 / 契约兼容</span>
          <span className="stat-value">
            {onlineCount} / {totalServices}{' '}
            <small className="text-muted" style={{ fontSize: 12 }}>
              (兼容 {compatibleCount})
            </small>
          </span>
          <span className="stat-meta">面板契约版本: v{CONTRACT_VERSION}</span>
        </div>

        <div className="stat-card">
          <span className="stat-label">WS 落库计数 (ClickHouse)</span>
          <span className="stat-value">
            {ingestMetrics ? formatNumber(ingestMetrics.totalMarketFillsPersisted, 0) : '-'}
          </span>
          <span className="stat-meta">
            锦鲤成交推流: {ingestMetrics ? formatNumber(ingestMetrics.totalWhaleFillsPublished, 0) : '-'} ·{' '}
            {ingestMetrics?.wsConnected ? 'WS 已连接' : 'WS 未连接/离线'}
          </span>
        </div>

        <div className="stat-card">
          <span className="stat-label">情报快照最近时间</span>
          <span className="stat-value" style={{ fontSize: 15 }}>
            {snapshotsRes?.fetchedAt ? formatTime(snapshotsRes.fetchedAt) : '-'}
          </span>
          <span className="stat-meta">
            覆盖币种: {snapshotsRes?.snapshots.length ?? 0} · 全局风险:{' '}
            {globalRisk?.riskLevel ?? 'normal'}
          </span>
        </div>

        <div className="stat-card">
          <span className="stat-label">Builder Fee 累计 (0.05%)</span>
          <span className="stat-value text-pos">
            {formatNumber(feeStats.builderFeeTotal, 4)} <small style={{ fontSize: 11 }}>USDC</small>
          </span>
          <span className="stat-meta">
            统计自 {feeStats.count} 笔成交 (吃单费 {formatNumber(feeStats.takerFeeTotal, 4)} USDC)
          </span>
        </div>
      </div>

      {/* 8 微服务 /health 状态矩阵 */}
      <section className="card">
        <div className="card-header">
          <h2 className="card-title">8 个微服务 /health 状态与契约兼容性矩阵 (Ports 4101–4108)</h2>
          <StatusBadge tone={onlineCount === totalServices ? 'ok' : 'warn'}>
            {onlineCount === totalServices ? '全链路就绪' : `在线 ${onlineCount} / ${totalServices}`}
          </StatusBadge>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>服务名称</th>
                <th>端口</th>
                <th>连接 / 健康状态</th>
                <th>Contract Version</th>
                <th>运行时间 / RTT</th>
                <th>依赖明细 (PG / CH / Redis / HL)</th>
              </tr>
            </thead>
            <tbody>
              {services.map((svc) => {
                const cv = svc.health?.contractVersion ?? svc.versionInfo?.contractVersion ?? '-';
                const compatible = svc.online && cv === CONTRACT_VERSION;
                const deps = svc.health?.dependencies
                  ? Object.entries(svc.health.dependencies)
                  : [];

                return (
                  <tr key={svc.key}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{svc.label}</div>
                      <div className="mono text-muted" style={{ fontSize: 11 }}>
                        {svc.health?.service ?? svc.key} {svc.health?.version ? `v${svc.health.version}` : ''}
                      </div>
                    </td>
                    <td className="mono">{svc.port}</td>
                    <td>
                      {svc.online && svc.health ? (
                        <StatusBadge tone={resolveTone(svc.health.status)}>
                          在线 · {svc.health.status}
                        </StatusBadge>
                      ) : (
                        <div>
                          <StatusBadge tone="err">不可达 / 离线</StatusBadge>
                          {svc.error && (
                            <div className="text-muted" style={{ fontSize: 11, marginTop: 2 }}>
                              {svc.error}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="mono">
                      {svc.online ? (
                        <StatusBadge tone={compatible ? 'ok' : 'warn'}>
                          {cv} {compatible ? '(兼容)' : '(版本不一致)'}
                        </StatusBadge>
                      ) : (
                        '-'
                      )}
                    </td>
                    <td className="mono">
                      {svc.online && svc.health ? (
                        <>
                          <div>{svc.health.uptimeSec}s</div>
                          <div className="text-muted" style={{ fontSize: 11 }}>
                            RTT {svc.latencyMs}ms
                          </div>
                        </>
                      ) : (
                        `${svc.latencyMs}ms`
                      )}
                    </td>
                    <td>
                      {deps.length > 0 ? (
                        <div className="row-gap">
                          {deps.map(([depName, dep]) => (
                            <StatusBadge key={depName} tone={resolveTone(dep.status)}>
                              {depName}: {dep.status}
                              {dep.latencyMs !== undefined ? ` (${dep.latencyMs}ms)` : ''}
                            </StatusBadge>
                          ))}
                        </div>
                      ) : (
                        <span className="text-muted">-</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* 双常驻数据基座深度监控：4108 交易数据中心 + 4104 多线程消息情报中心 */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">交易数据中心监控 (data-center-service 4108)</h2>
              <div className="card-subtitle">全量 371 永续（原生 + HIP-3）4 分片 WS 切片与 AIMD 历史追平</div>
            </div>
            <div className="row-gap">
              <button
                type="button"
                className="btn btn-sm"
                disabled={triggeringJob === 'dc-l1_funnel'}
                onClick={() => void handleTriggerDcJob('l1_funnel')}
              >
                触发 L1 漏斗
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={triggeringJob === 'dc-candles_15m'}
                onClick={() => void handleTriggerDcJob('candles_15m')}
              >
                追平 15m
              </button>
            </div>
          </div>
          {dcStatus ? (
            <>
              <div className="grid-2">
                <div className="stat-card">
                  <span className="stat-label">在交易永续覆盖</span>
                  <span className="stat-value mono">{dcUniverse?.totalActiveCoins ?? '-'}</span>
                  <span className="stat-meta">
                    原生 {dcUniverse?.nativeActiveCount ?? 0} · HIP-3 {dcUniverse?.hip3ActiveCount ?? 0} · DEX {dcUniverse?.hip3DexCount ?? 0}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">WS 分片与实时落库</span>
                  <span className="stat-value mono">
                    {String(dcWs?.connectedShards ?? 0)} / {String(dcWs?.totalShards ?? 0)} 片
                  </span>
                  <span className="stat-meta">
                    收包 {formatNumber(Number(dcWs?.totalReceived ?? 0), 0)} · 落库 {formatNumber(Number(dcWs?.totalPersisted ?? 0), 0)}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">历史追平进度 (15m / 1h / 4h / Funding)</span>
                  <span className="mono" style={{ fontSize: 12 }}>
                    15m {dcBackfill?.candles15m?.completed ?? 0}/{dcBackfill?.candles15m?.total ?? 0} · 1h {dcBackfill?.candles1h?.completed ?? 0}/{dcBackfill?.candles1h?.total ?? 0}
                  </span>
                  <span className="stat-meta">
                    4h {dcBackfill?.candles4h?.completed ?? 0}/{dcBackfill?.candles4h?.total ?? 0} · Funding {dcBackfill?.funding95d?.completed ?? 0}/{dcBackfill?.funding95d?.total ?? 0}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">AIMD 限速器 / 候选池</span>
                  <span className="mono" style={{ fontSize: 12 }}>
                    {dcLimiter?.currentRequestsPerMinute ?? 0}/{dcLimiter?.maxRequestsPerMinute ?? 0} RPM · 429: {dcLimiter?.rateLimit429Count ?? 0}
                  </span>
                  <span className="stat-meta">
                    已回溯 {dcCandidates?.backfilled ?? 0} · 待处理 {dcCandidates?.discovered ?? 0} · 预过滤 {dcCandidates?.excluded_pre_filter ?? 0}
                  </span>
                </div>
              </div>
              {dcCh && (
                <pre className="code-box" style={{ maxHeight: 150, overflow: 'auto', marginTop: 8 }}>
                  {JSON.stringify(dcCh, null, 2)}
                </pre>
              )}
            </>
          ) : (
            <div className="empty-box">data-center-service (4108) 未响应 /v1/sync/status</div>
          )}
        </section>

        <section className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">多线程情报采集中心 (intel-service 4104)</h2>
              <div className="card-subtitle">4 线程 worker_threads 并发采集 RSS / 公告 / 宏观情绪</div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={triggeringJob === 'intel-all'}
              onClick={() => void handleTriggerIntelSync()}
            >
              {triggeringJob === 'intel-all' ? '同步中...' : '立即同步情报'}
            </button>
          </div>
          {intelStatus ? (
            <>
              <div className="grid-2">
                <div className="stat-card">
                  <span className="stat-label">线程池状态</span>
                  <span className="stat-value mono">
                    {String((intelWorkerPool?.activeWorkers as number) ?? 4)} 线程
                  </span>
                  <span className="stat-meta">
                    完成任务 {formatNumber(Number(intelWorkerPool?.completedTasks ?? intelStatus.completedTasks ?? 0), 0)} · 失败 {String(intelWorkerPool?.failedTasks ?? 0)}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">资产别名与分类展开表</span>
                  <span className="stat-value mono">
                    {formatNumber(Number(intelStatus.activeAliasesTotal ?? intelStatus.aliasCount ?? 0), 0)} 别名
                  </span>
                  <span className="stat-meta">
                    宏观指标行数: {intelMacros.map((m) => `${String(m.indexName)}=${String(m.totalRows)}`).join(' · ') || '-'}
                  </span>
                </div>
              </div>
              {intelScheduler?.jobs && (
                <div className="table-wrap" style={{ marginTop: 8 }}>
                  <table className="table">
                    <thead>
                      <tr>
                        <th>任务</th>
                        <th>执行次数</th>
                        <th>错误数</th>
                        <th>最近耗时</th>
                        <th>最近成功</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(intelScheduler.jobs).map(([name, job]) => (
                        <tr key={name}>
                          <td className="mono">{name}</td>
                          <td className="mono">{String(job.runCount ?? 0)}</td>
                          <td className="mono">{String(job.errorCount ?? 0)}</td>
                          <td className="mono">{String(job.lastDurationMs ?? '-')}ms</td>
                          <td className="mono">{formatTime(typeof job.lastSuccessAt === 'string' ? job.lastSuccessAt : null)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          ) : (
            <div className="empty-box">intel-service (4104) 未响应 /v1/intel/status</div>
          )}
        </section>
      </div>

      {/* WS 数据接入指标与市场情报快照 */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h2 className="card-title">数据接入 WS 引擎详情 (ingest-service 4101)</h2>
            <StatusBadge tone={ingestMetrics?.wsConnected ? 'ok' : 'err'}>
              {ingestMetrics?.wsConnected ? 'WS 已连接' : '未连接'}
            </StatusBadge>
          </div>
          {ingestMetrics ? (
            <div className="grid-2">
              <div className="stat-card">
                <span className="stat-label">数据源 / 网络</span>
                <span className="mono">
                  {ingestMetrics.provider} ({ingestMetrics.network})
                </span>
              </div>
              <div className="stat-card">
                <span className="stat-label">订阅币种 / 锦鲤数</span>
                <span className="mono">
                  {ingestMetrics.subscribedCoinCount} 币种 / {ingestMetrics.subscribedWhaleCount} 锦鲤
                </span>
              </div>
              <div className="stat-card">
                <span className="stat-label">最近成交时间</span>
                <span className="mono">{formatTime(ingestMetrics.lastFillAt)}</span>
              </div>
              <div className="stat-card">
                <span className="stat-label">断线重连次数</span>
                <span className="mono">{ingestMetrics.reconnectCount}</span>
              </div>
            </div>
          ) : (
            <div className="empty-box">ingest-service (4101) 未响应 /v1/metrics</div>
          )}
        </section>

        <section className="card">
          <div className="card-header">
            <h2 className="card-title">市场情报快照 (intel-service 4104)</h2>
            {globalRisk && (
              <StatusBadge tone={resolveTone(globalRisk.riskLevel)}>
                风险: {globalRisk.riskLevel} {globalRisk.inMacroEventWindow ? '· 宏观窗口期' : ''}
              </StatusBadge>
            )}
          </div>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>币种</th>
                  <th>标记价</th>
                  <th>资金费率</th>
                  <th>1h 波动率</th>
                  <th>市场状态</th>
                  <th>快照时间</th>
                </tr>
              </thead>
              <tbody>
                {!snapshotsRes || snapshotsRes.snapshots.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="empty-box">
                      暂无市场快照数据
                    </td>
                  </tr>
                ) : (
                  snapshotsRes.snapshots.slice(0, 12).map((snap) => (
                    <tr key={snap.coin}>
                      <td className="mono" style={{ fontWeight: 700 }}>
                        {snap.coin}
                      </td>
                      <td className="mono">{formatNumber(snap.markPx, 4)}</td>
                      <td className="mono">{(Number(snap.fundingRate) * 100).toFixed(4)}%</td>
                      <td className="mono">{formatPct(snap.volatility1h, 2)}</td>
                      <td>
                        <StatusBadge tone={snap.regime === 'extreme' ? 'err' : 'info'}>
                          {snap.regime}
                        </StatusBadge>
                      </td>
                      <td className="mono">{formatTime(snap.snapshotTime)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </>
  );
}
