import { Card, StatusBadge } from "@echelonfi/ui";
import { Activity, Database, HardDrive, RefreshCw, Server } from "lucide-react";
import type {
  CoinSyncSummary,
  DiskWatermarkView,
  ServiceStatusView,
  SyncWatermarkView,
  TableStorageView,
} from "../lib/adminTypes.js";
import {
  DISK_THRESHOLDS,
  evaluateDiskWatermark,
  formatBytes,
  formatNumber,
  formatTimestamp,
  serviceHealthLabel,
  serviceHealthToTone,
  shortenHash,
} from "../lib/adminUtils.js";

export interface OverviewModuleProps {
  readonly services: readonly ServiceStatusView[];
  readonly disks: readonly DiskWatermarkView[];
  readonly tables: readonly TableStorageView[];
  readonly watermarks: readonly SyncWatermarkView[];
  readonly coinSync: CoinSyncSummary | null;
  readonly observedAtMs: number;
}

export function OverviewModule({
  services,
  disks,
  tables,
  watermarks,
  coinSync,
  observedAtMs,
}: OverviewModuleProps) {
  const healthyCount = services.filter((s) => s.status === "healthy").length;
  const criticalDisks = disks.filter(
    (d) => evaluateDiskWatermark(d.chFreePct, d.hostFreePct).alertLevel === "circuit_break",
  ).length;
  const syncPct =
    coinSync && coinSync.targetCoins > 0
      ? Math.min(100, (coinSync.syncedCoins / coinSync.targetCoins) * 100)
      : 0;
  const totalApproxRows = tables.reduce((sum, t) => sum + t.approxRows, 0);

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-ops-border bg-ops-panel p-4">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>核心服务健康</span>
            <Server className="h-4 w-4 text-ops-teal" />
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono ops-tabular">
            <span className="text-2xl font-semibold text-terminal-text">
              {healthyCount}/{services.length}
            </span>
            <span className="text-xs text-terminal-muted">实例健康</span>
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>磁盘熔断告警 (&lt;8%)</span>
            <HardDrive className={`h-4 w-4 ${criticalDisks > 0 ? "text-ops-p0" : "text-ops-ok"}`} />
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono ops-tabular">
            <span
              className={`text-2xl font-semibold ${criticalDisks > 0 ? "text-ops-p0" : "text-ops-ok"}`}
            >
              {criticalDisks}
            </span>
            <span className="text-xs text-terminal-muted">个卷触发熔断</span>
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>全量币种同步进度</span>
            <RefreshCw className="h-4 w-4 text-ops-p2" />
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono ops-tabular">
            {coinSync ? (
              <>
                <span className="text-2xl font-semibold text-terminal-text">
                  {coinSync.syncedCoins}/{coinSync.targetCoins}
                </span>
                <span className="text-xs text-ops-p2">{syncPct.toFixed(1)}%</span>
              </>
            ) : (
              <span className="text-sm text-terminal-muted">待接入</span>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>ClickHouse 近似总行数</span>
            <Database className="h-4 w-4 text-ops-p1" />
          </div>
          <div className="mt-2 flex items-baseline gap-2 font-mono ops-tabular">
            <span className="text-2xl font-semibold text-terminal-text">
              {formatNumber(totalApproxRows)}
            </span>
          </div>
        </div>
      </div>

      <Card
        title="各层服务健康矩阵"
        action={
          <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
            观测时间：{formatTimestamp(observedAtMs)}
          </span>
        }
        className="border-ops-border bg-ops-panel"
      >
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
          {services.length === 0 && (
            <p className="col-span-full py-6 text-center text-xs text-terminal-muted">
              暂无服务健康实例数据。
            </p>
          )}
          {services.map((svc) => (
            <div
              key={`${svc.serviceName}-${svc.instanceId}`}
              className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs font-semibold text-terminal-text truncate">
                  {svc.serviceName}
                </span>
                <StatusBadge
                  tone={serviceHealthToTone(svc.status)}
                  label={serviceHealthLabel(svc.status)}
                />
              </div>
              <dl className="space-y-1 font-mono text-[11px] ops-tabular">
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">实例</dt>
                  <dd className="text-terminal-text truncate">{svc.instanceId}</dd>
                </div>
                {svc.version && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-terminal-muted">版本</dt>
                    <dd className="text-ops-ok font-semibold">{svc.version}</dd>
                  </div>
                )}
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">Build SHA</dt>
                  <dd className="text-ops-teal">{shortenHash(svc.buildSha, 7, 4)}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-terminal-muted">配置摘要</dt>
                  <dd className="text-terminal-muted">{shortenHash(svc.configDigest, 10, 4)}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>
      </Card>

      <div className="grid gap-4 xl:grid-cols-5">
        <Card
          title="system.disks 双口径磁盘水位监控"
          action={
            <div className="flex flex-wrap items-center gap-2 font-mono text-[10px]">
              <span className="rounded border border-ops-p1/40 bg-ops-p1/10 px-1.5 py-0.5 text-ops-p1">
                &lt;25% 预警
              </span>
              <span className="rounded border border-orange-500/40 bg-orange-500/10 px-1.5 py-0.5 text-orange-400">
                &lt;15% 低水位
              </span>
              <span className="rounded border border-ops-p0/40 bg-ops-p0/10 px-1.5 py-0.5 text-ops-p0">
                &lt;8% 熔断
              </span>
            </div>
          }
          className="xl:col-span-3 border-ops-border bg-ops-panel"
        >
          <div className="space-y-3.5">
            {disks.length === 0 && (
              <p className="py-6 text-center text-xs text-terminal-muted">暂无磁盘水位数据。</p>
            )}
            {disks.map((disk) => {
              const ev = evaluateDiskWatermark(disk.chFreePct, disk.hostFreePct);
              return (
                <div
                  key={`${disk.diskName}-${disk.mountPath}`}
                  data-disk-level={ev.alertLevel}
                  className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-mono text-xs">
                      <span className="font-semibold text-terminal-text">{disk.diskName}</span>
                      <span className="text-terminal-muted">{disk.mountPath}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`font-mono text-xs font-semibold ops-tabular ${ev.textClass}`}
                      >
                        有效可用 {ev.effectiveFreePct.toFixed(2)}%
                      </span>
                      <span
                        className={`rounded border px-2 py-0.5 font-mono text-[11px] font-medium ${ev.badgeClass}`}
                      >
                        {ev.severity !== "OK" ? `${ev.severity} · ` : ""}
                        {ev.label}
                      </span>
                    </div>
                  </div>

                  <div className="relative h-3 w-full overflow-hidden rounded-full bg-ops-panel-alt">
                    <div
                      className={`h-full transition-all ${ev.barClass}`}
                      style={{ width: `${Math.min(100, Math.max(2, ev.effectiveFreePct))}%` }}
                    />
                    <span
                      className="absolute top-0 bottom-0 w-px bg-ops-p0/80"
                      style={{ left: `${DISK_THRESHOLDS.circuitBreak}%` }}
                      title="熔断阈值 8%"
                    />
                    <span
                      className="absolute top-0 bottom-0 w-px bg-orange-400/80"
                      style={{ left: `${DISK_THRESHOLDS.lowWatermark}%` }}
                      title="低水位阈值 15%"
                    />
                    <span
                      className="absolute top-0 bottom-0 w-px bg-ops-p1/80"
                      style={{ left: `${DISK_THRESHOLDS.warning}%` }}
                      title="预警阈值 25%"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] ops-tabular text-terminal-muted">
                    <div className="flex flex-wrap gap-4">
                      <span>
                        ClickHouse 视角：
                        <strong className="text-terminal-text">{disk.chFreePct.toFixed(2)}%</strong>
                      </span>
                      <span>
                        宿主机 statfs：
                        <strong className="text-terminal-text">
                          {disk.hostFreePct === null ? "未采集" : `${disk.hostFreePct.toFixed(2)}%`}
                        </strong>
                      </span>
                    </div>
                    <span>
                      剩余 {formatBytes(disk.freeBytes)} / 总量 {formatBytes(disk.totalBytes)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        <Card
          title="371 币全量同步监控"
          action={<Activity className="h-4 w-4 text-ops-p2" />}
          className="xl:col-span-2 border-ops-border bg-ops-panel flex flex-col gap-3"
        >
          {coinSync ? (
            <div className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-terminal-muted">全量目标币种覆盖率</span>
                <span className="font-mono font-semibold ops-tabular text-ops-teal">
                  {coinSync.syncedCoins} / {coinSync.targetCoins} ({syncPct.toFixed(2)}%)
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-ops-panel-alt">
                <div
                  className="h-full bg-ops-teal transition-all"
                  style={{ width: `${syncPct}%` }}
                />
              </div>
              <div className="grid grid-cols-3 gap-2 pt-1 font-mono text-xs ops-tabular">
                <div className="rounded border border-ops-border bg-ops-panel p-2 text-center">
                  <div className="text-[10px] text-terminal-muted">已同步</div>
                  <div className="mt-0.5 font-semibold text-ops-ok">{coinSync.syncedCoins}</div>
                </div>
                <div className="rounded border border-ops-border bg-ops-panel p-2 text-center">
                  <div className="text-[10px] text-terminal-muted">滞后中</div>
                  <div className="mt-0.5 font-semibold text-ops-p1">{coinSync.laggingCoins}</div>
                </div>
                <div className="rounded border border-ops-border bg-ops-panel p-2 text-center">
                  <div className="text-[10px] text-terminal-muted">失败待补</div>
                  <div className="mt-0.5 font-semibold text-ops-p0">{coinSync.failedCoins}</div>
                </div>
              </div>
              <div className="flex flex-wrap justify-between gap-2 font-mono text-[11px] ops-tabular text-terminal-muted">
                <span>回补速率：{coinSync.activeBackfillRatePerMin} 币/分</span>
                <span>上次全量：{formatTimestamp(coinSync.lastFullSyncAtMs)}</span>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-ops-border bg-ops-canvas px-3 py-5 text-center text-xs text-terminal-muted">
              暂无后端数据 / 待接入全量币种同步汇总接口
            </div>
          )}

          <div className="space-y-2">
            <div className="text-[11px] font-medium text-terminal-muted uppercase tracking-wider">
              分片租约水位 (collector.sync_watermarks)
            </div>
            <div className="space-y-1.5">
              {watermarks.length === 0 && (
                <p className="py-3 text-center text-xs text-terminal-muted">
                  暂无分片租约水位数据。
                </p>
              )}
              {watermarks.map((w) => (
                <div
                  key={`${w.taskType}-${w.shardId}`}
                  className="rounded border border-ops-border bg-ops-canvas px-2.5 py-2 font-mono text-[11px] ops-tabular"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-terminal-text">{w.taskType}</span>
                    <span className="text-ops-p2">{w.shardId}</span>
                  </div>
                  <div className="mt-1 flex items-center justify-between text-terminal-muted">
                    <span>{w.ownerInstanceId}</span>
                    <span>{formatTimestamp(w.watermarkTimeMs)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </Card>
      </div>

      <Card
        title="ClickHouse system.parts 表行数与压缩比"
        action={
          <span className="font-mono text-[11px] text-terminal-muted">零 FINAL 元数据近似统计</span>
        }
        className="border-ops-border bg-ops-panel"
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left font-mono text-xs ops-tabular">
            <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
              <tr>
                <th className="py-2 pr-4 font-medium">库.表</th>
                <th className="py-2 pr-4 text-right font-medium">近似行数</th>
                <th className="py-2 pr-4 text-right font-medium">落盘体积</th>
                <th className="py-2 pr-4 text-right font-medium">未压缩体积</th>
                <th className="py-2 pr-4 text-right font-medium">压缩比</th>
                <th className="py-2 pr-4 text-right font-medium">活跃 Parts</th>
                <th className="py-2 text-right font-medium">最近修改时间</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ops-border/60">
              {tables.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-xs text-terminal-muted">
                    暂无 ClickHouse 表存储元数据。
                  </td>
                </tr>
              )}
              {tables.map((t) => (
                <tr key={`${t.database}.${t.tableName}`} className="hover:bg-ops-panel-alt/60">
                  <td className="py-2.5 pr-4 font-semibold text-terminal-text">
                    <span className="text-terminal-muted">{t.database}.</span>
                    {t.tableName}
                  </td>
                  <td className="py-2.5 pr-4 text-right text-terminal-text">
                    {formatNumber(t.approxRows)}
                  </td>
                  <td className="py-2.5 pr-4 text-right text-ops-teal">
                    {formatBytes(t.bytesOnDisk)}
                  </td>
                  <td className="py-2.5 pr-4 text-right text-terminal-muted">
                    {formatBytes(t.bytesUncompressed)}
                  </td>
                  <td className="py-2.5 pr-4 text-right font-semibold text-ops-ok">
                    {t.compressRatio}
                  </td>
                  <td className="py-2.5 pr-4 text-right text-terminal-text">{t.activeParts}</td>
                  <td className="py-2.5 text-right text-terminal-muted">
                    {formatTimestamp(t.lastModifiedAtMs)}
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
