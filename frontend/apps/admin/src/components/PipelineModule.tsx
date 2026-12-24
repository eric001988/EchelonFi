import { Card } from "@echelonfi/ui";
import { Activity, Database, Globe, HardDrive } from "lucide-react";
import { useState } from "react";
import { isBuilderFeeNamespace } from "../lib/adminApi.js";
import {
  formatClickHouseTable,
  formatPipelineUnit,
  formatServiceName,
  formatSyncTaskType,
} from "../lib/adminLabels.js";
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
            { id: "progress", label: "数据采集进度", icon: Activity },
            { id: "intel", label: "情报源与运行参数", icon: Globe },
            { id: "storage", label: "数据库与磁盘空间", icon: HardDrive },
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
            title="后台数据采集实时进度"
            action={
              <span className="text-[11px] ops-tabular text-terminal-muted">
                共 {pipelines.length} 项持续采集任务
              </span>
            }
            className="border-ops-border bg-ops-panel"
          >
            {pipelines.length === 0 ? (
              <p className="py-6 text-center text-xs text-terminal-muted">
                暂无采集进度数据，登录后将自动展示实时状态。
              </p>
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {pipelines.map((p) => (
                  <ProgressTrack
                    key={p.pipelineKey}
                    label={p.label}
                    subtitle={formatServiceName(p.serviceName)}
                    completed={p.completed}
                    denominator={p.denominator}
                    hasDenominator={p.hasDenominator}
                    unit={formatPipelineUnit(p.unit)}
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
            title="各分片同步时间进度"
            action={<Database className="h-4 w-4 text-ops-p2" />}
            className="border-ops-border bg-ops-panel"
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[700px] text-left text-xs ops-tabular">
                <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                  <tr>
                    <th className="py-2 pr-4 font-medium">同步数据类型</th>
                    <th className="py-2 pr-4 font-medium">分片标识</th>
                    <th className="py-2 pr-4 font-medium">执行节点</th>
                    <th className="py-2 pr-4 text-right font-medium">数据已追平至</th>
                    <th className="py-2 text-right font-medium">最近更新时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ops-border/60">
                  {watermarks.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-xs text-terminal-muted">
                        暂无分片同步记录。
                      </td>
                    </tr>
                  )}
                  {watermarks.slice(0, 60).map((w) => (
                    <tr key={`${w.taskType}-${w.shardId}`} className="hover:bg-ops-panel-alt/60">
                      <td className="py-2 pr-4 font-medium text-terminal-text">
                        {formatSyncTaskType(w.taskType)}
                      </td>
                      <td className="py-2 pr-4 font-mono text-ops-p2">{w.shardId}</td>
                      <td className="py-2 pr-4 font-mono text-terminal-muted">
                        {w.ownerInstanceId}
                      </td>
                      <td className="py-2 pr-4 text-right font-mono text-[11px] text-terminal-text">
                        {formatTimestamp(w.watermarkTimeMs)}
                      </td>
                      <td className="py-2 text-right font-mono text-[11px] text-terminal-muted">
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
            title="服务器磁盘剩余空间监控"
            action={
              <div className="flex flex-wrap items-center gap-2 text-[10px]">
                <span className="rounded border border-ops-p1/40 bg-ops-p1/10 px-1.5 py-0.5 text-ops-p1">
                  低于 25% 预警
                </span>
                <span className="rounded border border-orange-500/40 bg-orange-500/10 px-1.5 py-0.5 text-orange-400">
                  低于 15% 低水位
                </span>
                <span className="rounded border border-ops-p0/40 bg-ops-p0/10 px-1.5 py-0.5 text-ops-p0">
                  低于 8% 熔断
                </span>
              </div>
            }
            className="border-ops-border bg-ops-panel"
          >
            <div className="space-y-3.5">
              {disks.length === 0 && (
                <p className="py-6 text-center text-xs text-terminal-muted">暂无磁盘空间数据。</p>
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
                      <div className="flex items-center gap-2 text-xs">
                        <span className="font-semibold text-terminal-text">{disk.diskName}</span>
                        <span className="font-mono text-terminal-muted">{disk.mountPath}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span
                          className={`font-mono text-xs font-semibold ops-tabular ${ev.textClass}`}
                        >
                          可用空间 {ev.effectiveFreePct.toFixed(2)}%
                        </span>
                        <span
                          className={`rounded border px-2 py-0.5 text-[11px] font-medium ${ev.badgeClass}`}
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

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] ops-tabular text-terminal-muted">
                      <div className="flex flex-wrap gap-4">
                        <span>
                          数据库视角可用：
                          <strong className="font-mono text-terminal-text">
                            {disk.chFreePct.toFixed(2)}%
                          </strong>
                        </span>
                        <span>
                          宿主机视角可用：
                          <strong className="font-mono text-terminal-text">
                            {disk.hostFreePct === null ? "暂未采集" : `${disk.hostFreePct.toFixed(2)}%`}
                          </strong>
                        </span>
                      </div>
                      <span className="font-mono">
                        剩余 {formatBytes(disk.freeBytes)} / 总量 {formatBytes(disk.totalBytes)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>

          <Card
            title="行情分析数据库各表占用统计"
            action={
              <span className="text-[11px] ops-tabular text-terminal-muted">
                总计约 {formatNumber(totalApproxRows)} 行数据
              </span>
            }
            className="border-ops-border bg-ops-panel"
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-left text-xs ops-tabular">
                <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                  <tr>
                    <th className="py-2 pr-4 font-medium">数据表说明</th>
                    <th className="py-2 pr-4 text-right font-medium">大约行数</th>
                    <th className="py-2 pr-4 text-right font-medium">实际占用</th>
                    <th className="py-2 pr-4 text-right font-medium">原始大小</th>
                    <th className="py-2 pr-4 text-right font-medium">压缩倍率</th>
                    <th className="py-2 pr-4 text-right font-medium">存储分片数</th>
                    <th className="py-2 text-right font-medium">最近写入时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ops-border/60">
                  {tables.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-xs text-terminal-muted">
                        暂无数据库存储统计。
                      </td>
                    </tr>
                  )}
                  {tables.map((t) => (
                    <tr key={`${t.database}.${t.tableName}`} className="hover:bg-ops-panel-alt/60">
                      <td className="py-2.5 pr-4">
                        <div className="font-medium text-terminal-text">
                          {formatClickHouseTable(t.tableName)}
                        </div>
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono text-terminal-text">
                        {formatNumber(t.approxRows)}
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono text-ops-teal">
                        {formatBytes(t.bytesOnDisk)}
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono text-terminal-muted">
                        {formatBytes(t.bytesUncompressed)}
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono font-semibold text-ops-ok">
                        {t.compressRatio}x
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono text-terminal-text">
                        {t.activeParts}
                      </td>
                      <td className="py-2.5 text-right font-mono text-[11px] text-terminal-muted">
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
