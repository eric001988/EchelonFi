import { Card } from "@echelonfi/ui";
import { Activity, Database, Globe, HardDrive } from "lucide-react";
import { useState } from "react";
import { isBuilderFeeNamespace } from "../lib/adminApi.js";
import type {
  ConfirmDialogRequest,
  DiskWatermarkView,
  IntelSourceView,
  IntelTaxonomyView,
  PipelineProgressView,
  RuntimeConfigView,
  SyncWatermarkView,
  TableStorageView,
} from "../lib/adminTypes.js";
import {
  DISK_THRESHOLDS,
  evaluateDiskWatermark,
  formatBytes,
  formatNumber,
  formatTimestamp,
} from "../lib/adminUtils.js";
import { IntelModule } from "./IntelModule.js";
import { ProgressTrack } from "./ProgressTrack.js";

export type PipelineTab = "progress" | "intel" | "storage";

export interface PipelineModuleProps {
  readonly pipelines: readonly PipelineProgressView[];
  readonly watermarks: readonly SyncWatermarkView[];
  readonly disks: readonly DiskWatermarkView[];
  readonly tables: readonly TableStorageView[];
  readonly intelSources: readonly IntelSourceView[];
  readonly intelTaxonomies: readonly IntelTaxonomyView[];
  readonly runtimeConfigs: readonly RuntimeConfigView[];
  readonly canMutate?: boolean;
  readonly nowMs?: number;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onSaveRuntimeConfig: (params: {
    configNamespace: string;
    expectedConfigDigest: string;
    payloadJson: string;
    reason: string;
  }) => Promise<void>;
}

export function PipelineModule({
  pipelines,
  watermarks,
  disks,
  tables,
  intelSources,
  intelTaxonomies,
  runtimeConfigs,
  canMutate = true,
  nowMs = Date.now(),
  onRequestConfirm,
  onSaveRuntimeConfig,
}: PipelineModuleProps) {
  const [tab, setTab] = useState<PipelineTab>("progress");
  const safeConfigs = runtimeConfigs.filter((c) => !isBuilderFeeNamespace(c.configNamespace));
  const totalApproxRows = tables.reduce((sum, t) => sum + t.approxRows, 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-ops-border pb-3">
        {(
          [
            { id: "progress", label: "采集管线进度", icon: Activity },
            { id: "intel", label: "情报源与分类", icon: Globe },
            { id: "storage", label: "存储与磁盘水位", icon: HardDrive },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                active
                  ? "border-ops-teal/40 bg-ops-teal/15 text-ops-teal"
                  : "border-ops-border bg-ops-panel text-terminal-muted hover:text-terminal-text"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === "progress" && (
        <div className="space-y-4">
          <Card
            title="常驻数据采集管线进度"
            action={
              <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
                共 {pipelines.length} 条管线 · 真实聚合 PG 水位
              </span>
            }
            className="border-ops-border bg-ops-panel"
          >
            {pipelines.length === 0 ? (
              <p className="py-6 text-center text-xs text-terminal-muted">
                暂无采集管线进度数据，请登录后拉取实时状态。
              </p>
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {pipelines.map((p) => (
                  <ProgressTrack
                    key={p.pipelineKey}
                    label={p.label}
                    subtitle={p.serviceName}
                    completed={p.completed}
                    denominator={p.denominator}
                    hasDenominator={p.hasDenominator}
                    unit={p.unit}
                    status={p.status}
                    ratePerMin={p.ratePerMin}
                    etaSeconds={p.etaSeconds}
                    hasEta={p.hasEta}
                    backoffUntilMs={p.backoffUntilMs}
                    truncatedCount={p.truncatedCount}
                    failedCount={p.failedCount}
                    lastError={p.lastError}
                    nowMs={nowMs}
                  />
                ))}
              </div>
            )}
          </Card>

          <Card
            title="分片租约水位 (collector.sync_watermarks)"
            action={<Database className="h-4 w-4 text-ops-p2" />}
            className="border-ops-border bg-ops-panel"
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[700px] text-left font-mono text-xs ops-tabular">
                <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
                  <tr>
                    <th className="py-2 pr-4 font-medium">任务类型</th>
                    <th className="py-2 pr-4 font-medium">分片</th>
                    <th className="py-2 pr-4 font-medium">持有实例</th>
                    <th className="py-2 pr-4 text-right font-medium">水位时间</th>
                    <th className="py-2 text-right font-medium">更新时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ops-border/60">
                  {watermarks.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-xs text-terminal-muted">
                        暂无分片租约水位数据。
                      </td>
                    </tr>
                  )}
                  {watermarks.slice(0, 60).map((w) => (
                    <tr key={`${w.taskType}-${w.shardId}`} className="hover:bg-ops-panel-alt/60">
                      <td className="py-2 pr-4 font-semibold text-terminal-text">{w.taskType}</td>
                      <td className="py-2 pr-4 text-ops-p2">{w.shardId}</td>
                      <td className="py-2 pr-4 text-terminal-muted">{w.ownerInstanceId}</td>
                      <td className="py-2 pr-4 text-right text-terminal-text">
                        {formatTimestamp(w.watermarkTimeMs)}
                      </td>
                      <td className="py-2 text-right text-terminal-muted">
                        {formatTimestamp(w.updatedAtMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>
      )}

      {tab === "intel" && (
        <IntelModule
          sources={intelSources}
          taxonomies={intelTaxonomies}
          runtimeConfigs={safeConfigs}
          canMutate={canMutate}
          onRequestConfirm={onRequestConfirm}
          onSaveRuntimeConfig={onSaveRuntimeConfig}
        />
      )}

      {tab === "storage" && (
        <div className="space-y-4">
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
            className="border-ops-border bg-ops-panel"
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
            title="ClickHouse system.parts 表行数与压缩比"
            action={
              <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
                近似总行数 {formatNumber(totalApproxRows)} · 零 FINAL 元数据
              </span>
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
      )}
    </div>
  );
}
