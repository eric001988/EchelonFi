import { Card, StatusBadge } from "@echelonfi/ui";
import { BookOpen, Database, ShieldCheck, Tags } from "lucide-react";
import { useState } from "react";
import {
  formatImpactScope,
  formatIntelCategory,
  formatIntelSourceCategory,
  formatIntelSourceName,
  formatLanguageLabel,
} from "../lib/adminLabels.js";
import type {
  ConfirmDialogRequest,
  IntelSourceView,
  IntelTaxonomyView,
  RuntimeConfigView,
} from "../lib/adminTypes.js";
import {
  formatDurationMs,
  formatTimestamp,
  mapTaxonomySeverity,
  severityBadgeClass,
} from "../lib/adminUtils.js";
import { RuntimeConfigEditor } from "./RuntimeConfigEditor.js";

export type IntelTab = "sources" | "taxonomy" | "configs";

export interface IntelModuleProps {
  readonly sources: readonly IntelSourceView[];
  readonly taxonomies: readonly IntelTaxonomyView[];
  readonly runtimeConfigs: readonly RuntimeConfigView[];
  readonly canMutate?: boolean;
  readonly onRequestConfirm: (req: ConfirmDialogRequest) => void;
  readonly onSaveRuntimeConfig: (params: {
    configNamespace: string;
    expectedConfigDigest: string;
    payloadJson: string;
    reason: string;
  }) => Promise<void>;
}

export function IntelModule({
  sources,
  taxonomies,
  runtimeConfigs,
  canMutate = true,
  onRequestConfirm,
  onSaveRuntimeConfig,
}: IntelModuleProps) {
  const [tab, setTab] = useState<IntelTab>("sources");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ops-border bg-ops-panel px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setTab("sources")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              tab === "sources"
                ? "bg-ops-teal/15 text-ops-teal border border-ops-teal/40"
                : "text-terminal-muted hover:text-terminal-text border border-transparent"
            }`}
          >
            <Database className="h-3.5 w-3.5" />
            资讯数据源列表
          </button>
          <button
            type="button"
            onClick={() => setTab("taxonomy")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              tab === "taxonomy"
                ? "bg-ops-teal/15 text-ops-teal border border-ops-teal/40"
                : "text-terminal-muted hover:text-terminal-text border border-transparent"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5" />
            风险事件分类
          </button>
          <button
            type="button"
            onClick={() => setTab("configs")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              tab === "configs"
                ? "bg-ops-teal/15 text-ops-teal border border-ops-teal/40"
                : "text-terminal-muted hover:text-terminal-text border border-transparent"
            }`}
          >
            <Tags className="h-3.5 w-3.5" />
            系统运行参数
          </button>
        </div>
        <span className="inline-flex items-center gap-1.5 text-[11px] text-ops-ok">
          <ShieldCheck className="h-3.5 w-3.5" />
          修改后自动热生效，无需重启服务
        </span>
      </div>

      {tab === "sources" && (
        <Card title="已接入的市场情报源" className="border-ops-border bg-ops-panel">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                <tr>
                  <th className="py-2 pr-4 font-medium">情报源名称</th>
                  <th className="py-2 pr-4 font-medium">所属类别</th>
                  <th className="py-2 pr-4 font-medium">语言</th>
                  <th className="py-2 pr-4 text-right font-medium">抓取频率</th>
                  <th className="py-2 pr-4 text-right font-medium">发布延迟</th>
                  <th className="py-2 pr-4 font-medium">运行状态</th>
                  <th className="py-2 text-right font-medium">最近抓取时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {sources.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-xs text-terminal-muted">
                      暂无已接入情报源数据。
                    </td>
                  </tr>
                )}
                {sources.map((s) => (
                  <tr key={s.sourceKey} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2.5 pr-4 font-medium text-terminal-text">
                      {formatIntelSourceName(s.sourceKey)}
                    </td>
                    <td className="py-2.5 pr-4 text-ops-p2">
                      {formatIntelSourceCategory(s.sourceCategory)}
                    </td>
                    <td className="py-2.5 pr-4 text-terminal-muted">
                      {formatLanguageLabel(s.lang)}
                    </td>
                    <td className="py-2.5 pr-4 text-right font-mono text-terminal-text">
                      每 {s.pollIntervalSec} 秒
                    </td>
                    <td className="py-2.5 pr-4 text-right font-mono text-terminal-muted">
                      {formatDurationMs(s.pubLagMs)}
                    </td>
                    <td className="py-2.5 pr-4">
                      <StatusBadge
                        tone={s.enabled ? "online" : "degraded"}
                        label={s.enabled ? "启用中" : "已暂停"}
                      />
                    </td>
                    <td className="py-2.5 text-right font-mono text-[11px] text-terminal-muted">
                      {formatTimestamp(s.lastFetchedAtMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {tab === "taxonomy" && (
        <Card title="市场风险事件分类与权重" className="border-ops-border bg-ops-panel">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                <tr>
                  <th className="py-2 pr-4 font-medium">风险事件类型</th>
                  <th className="py-2 pr-4 font-medium">影响范围</th>
                  <th className="py-2 pr-4 text-right font-medium">默认延迟</th>
                  <th className="py-2 pr-4 text-right font-medium">风险权重</th>
                  <th className="py-2 pr-4 font-medium">重要等级</th>
                  <th className="py-2 text-right font-medium">启用状态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {taxonomies.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-xs text-terminal-muted">
                      暂无风险事件分类数据。
                    </td>
                  </tr>
                )}
                {taxonomies.map((t) => {
                  const sevMeta = mapTaxonomySeverity(t.defaultSeverity);
                  return (
                    <tr key={t.eventCategory} className="hover:bg-ops-panel-alt/60">
                      <td className="py-2.5 pr-4 font-medium text-terminal-text">
                        {formatIntelCategory(t.eventCategory)}
                      </td>
                      <td className="py-2.5 pr-4 text-terminal-muted">
                        {formatImpactScope(t.defaultImpactScope)}
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono text-terminal-muted">
                        {formatDurationMs(t.defaultPubLagMs)}
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono font-semibold text-ops-teal">
                        {t.riskWeight}
                      </td>
                      <td className="py-2.5 pr-4">
                        <span
                          className={`rounded border px-2 py-0.5 text-[11px] font-medium ${severityBadgeClass(sevMeta.severity)}`}
                        >
                          {sevMeta.label}
                        </span>
                      </td>
                      <td className="py-2.5 text-right">
                        <StatusBadge
                          tone={t.isActive ? "online" : "offline"}
                          label={t.isActive ? "生效中" : "停用"}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {tab === "configs" && (
        <RuntimeConfigEditor
          runtimeConfigs={runtimeConfigs}
          canMutate={canMutate}
          onRequestConfirm={onRequestConfirm}
          onSaveRuntimeConfig={onSaveRuntimeConfig}
        />
      )}
    </div>
  );
}
