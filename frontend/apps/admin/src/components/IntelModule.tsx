import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { BookOpen, Database, Save, ShieldCheck, Tags } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  ConfirmDialogRequest,
  IntelSourceView,
  IntelTaxonomyView,
  RuntimeConfigView,
} from "../lib/adminTypes.js";
import {
  formatTimestamp,
  severityBadgeClass,
  shortenHash,
  summarizeJsonChanges,
  validateJsonObject,
} from "../lib/adminUtils.js";

export type IntelTab = "sources" | "taxonomy" | "aliases";

const TAB_NAMESPACE: Record<IntelTab, string> = {
  sources: "intel.source_registry",
  taxonomy: "intel.risk_taxonomy",
  aliases: "intel.asset_aliases",
};

export interface IntelModuleProps {
  readonly sources: readonly IntelSourceView[];
  readonly taxonomies: readonly IntelTaxonomyView[];
  readonly runtimeConfigs: readonly RuntimeConfigView[];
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
  onRequestConfirm,
  onSaveRuntimeConfig,
}: IntelModuleProps) {
  const [tab, setTab] = useState<IntelTab>("sources");
  const namespace = TAB_NAMESPACE[tab];
  const currentConfig = runtimeConfigs.find((c) => c.configNamespace === namespace);

  const [draftJson, setDraftJson] = useState(currentConfig?.payloadJson ?? "{}");
  const [changeReason, setChangeReason] = useState("");

  useEffect(() => {
    setDraftJson(currentConfig?.payloadJson ?? "{}");
    setChangeReason("");
  }, [currentConfig?.payloadJson]);

  const jsonCheck = validateJsonObject(draftJson);
  const diffSummary = currentConfig
    ? summarizeJsonChanges(currentConfig.payloadJson, draftJson)
    : "新增运行时热配置";

  const handleOpenSaveConfirm = () => {
    if (!currentConfig || !jsonCheck.valid) return;
    const summaryText = changeReason.trim() || "运维热更新情报治理配置";
    onRequestConfirm({
      title: `确认热更新 ${currentConfig.configNamespace}`,
      description:
        "本次变更通过 ops.runtime_configs 原子写入并下发 config_hot_reload 通知，严禁直改代码配置。",
      tone: "warning",
      confirmLabel: "确认热更新生效",
      expectedDigest: currentConfig.configDigest,
      digestLabel: "expected_config_digest 乐观并发校验",
      requireReason: true,
      defaultReason: summaryText,
      summaryLines: [
        { label: "配置命名空间", value: currentConfig.configNamespace },
        { label: "生效模式", value: "config_hot_reload" },
        { label: "变更摘要", value: diffSummary },
      ],
      onConfirm: async (reason) => {
        await onSaveRuntimeConfig({
          configNamespace: currentConfig.configNamespace,
          expectedConfigDigest: currentConfig.configDigest,
          payloadJson: draftJson,
          reason,
        });
        setChangeReason("");
      },
    });
  };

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
            数据源注册表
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
            风险分类字典
          </button>
          <button
            type="button"
            onClick={() => setTab("aliases")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              tab === "aliases"
                ? "bg-ops-teal/15 text-ops-teal border border-ops-teal/40"
                : "text-terminal-muted hover:text-terminal-text border border-transparent"
            }`}
          >
            <Tags className="h-3.5 w-3.5" />
            资产别名映射表
          </button>
        </div>
        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ops-ok">
          <ShieldCheck className="h-3.5 w-3.5" />
          仅经 ops.runtime_configs 热更新 · 禁直改代码
        </span>
      </div>

      {tab === "sources" && (
        <Card title="已注册情报采集源状态" className="border-ops-border bg-ops-panel">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-left font-mono text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
                <tr>
                  <th className="py-2 pr-4 font-medium">Source Key</th>
                  <th className="py-2 pr-4 font-medium">类别</th>
                  <th className="py-2 pr-4 font-medium">语言</th>
                  <th className="py-2 pr-4 text-right font-medium">轮询间隔</th>
                  <th className="py-2 pr-4 text-right font-medium">发布延迟</th>
                  <th className="py-2 pr-4 font-medium">状态</th>
                  <th className="py-2 text-right font-medium">最近抓取</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {sources.map((s) => (
                  <tr key={s.sourceKey} className="hover:bg-ops-panel-alt/60">
                    <td className="py-2.5 pr-4 font-semibold text-terminal-text">{s.sourceKey}</td>
                    <td className="py-2.5 pr-4 text-ops-p2">{s.sourceCategory}</td>
                    <td className="py-2.5 pr-4 uppercase text-terminal-muted">{s.lang}</td>
                    <td className="py-2.5 pr-4 text-right text-terminal-text">
                      {s.pollIntervalSec}s
                    </td>
                    <td className="py-2.5 pr-4 text-right text-terminal-muted">{s.pubLagMs}ms</td>
                    <td className="py-2.5 pr-4">
                      <StatusBadge
                        tone={s.enabled ? "online" : "degraded"}
                        label={s.enabled ? "启用" : "暂停"}
                      />
                    </td>
                    <td className="py-2.5 text-right text-terminal-muted">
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
        <Card title="情报风险分类字典" className="border-ops-border bg-ops-panel">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left font-mono text-xs ops-tabular">
              <thead className="border-b border-ops-border text-[11px] text-terminal-muted uppercase">
                <tr>
                  <th className="py-2 pr-4 font-medium">事件分类</th>
                  <th className="py-2 pr-4 font-medium">默认影响域</th>
                  <th className="py-2 pr-4 text-right font-medium">默认延迟</th>
                  <th className="py-2 pr-4 text-right font-medium">风险权重</th>
                  <th className="py-2 pr-4 font-medium">默认等级</th>
                  <th className="py-2 text-right font-medium">启用态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ops-border/60">
                {taxonomies.map((t) => {
                  const sev =
                    t.defaultSeverity === "P0" || t.defaultSeverity === "P1"
                      ? t.defaultSeverity
                      : "P2";
                  return (
                    <tr key={t.eventCategory} className="hover:bg-ops-panel-alt/60">
                      <td className="py-2.5 pr-4 font-semibold text-terminal-text">
                        {t.eventCategory}
                      </td>
                      <td className="py-2.5 pr-4 text-terminal-muted">{t.defaultImpactScope}</td>
                      <td className="py-2.5 pr-4 text-right text-terminal-muted">
                        {t.defaultPubLagMs}ms
                      </td>
                      <td className="py-2.5 pr-4 text-right font-semibold text-ops-teal">
                        {t.riskWeight}
                      </td>
                      <td className="py-2.5 pr-4">
                        <span
                          className={`rounded border px-2 py-0.5 text-[11px] font-medium ${severityBadgeClass(sev)}`}
                        >
                          {t.defaultSeverity}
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

      <Card
        title={`ops.runtime_configs 热更新表单 · ${namespace}`}
        action={
          currentConfig ? (
            <span className="font-mono text-[11px] text-terminal-muted">
              当前摘要：
              <strong className="text-ops-teal">
                {shortenHash(currentConfig.configDigest, 12, 6)}
              </strong>
            </span>
          ) : null
        }
        className="border-ops-border bg-ops-panel"
      >
        <div className="space-y-3 text-xs">
          {currentConfig && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-ops-border bg-ops-canvas px-3 py-2 text-terminal-muted">
              <span>{currentConfig.description}</span>
              <span className="font-mono text-[11px]">
                上次更新：{currentConfig.updatedBy} · {formatTimestamp(currentConfig.activatedAtMs)}
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="runtime-config-json" className="block font-medium text-terminal-text">
              配置 JSON 载荷（apply_mode = config_hot_reload）
            </label>
            <textarea
              id="runtime-config-json"
              rows={10}
              value={draftJson}
              onChange={(e) => setDraftJson(e.target.value)}
              spellCheck={false}
              className={`w-full rounded-md border bg-ops-canvas px-3 py-2.5 font-mono text-xs leading-relaxed text-terminal-text focus:outline-none ${
                jsonCheck.valid
                  ? "border-ops-border-strong focus:border-ops-teal"
                  : "border-ops-p0 focus:border-ops-p0"
              }`}
            />
            {!jsonCheck.valid && (
              <p className="font-mono text-[11px] text-ops-p0">JSON 校验失败：{jsonCheck.error}</p>
            )}
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <div className="md:col-span-2 space-y-1.5">
              <label
                htmlFor="runtime-config-reason"
                className="block font-medium text-terminal-text"
              >
                变更摘要与审计原因
              </label>
              <input
                id="runtime-config-reason"
                type="text"
                value={changeReason}
                onChange={(e) => setChangeReason(e.target.value)}
                placeholder="例如：补充 kPEPE 别名映射或调整轮询间隔"
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text placeholder:text-terminal-muted/60 focus:border-ops-teal focus:outline-none"
              />
            </div>
            <div className="flex flex-col justify-end">
              <div className="mb-1 text-[11px] text-terminal-muted truncate" title={diffSummary}>
                自动差异：{diffSummary}
              </div>
              <Button
                variant="primary"
                onClick={handleOpenSaveConfirm}
                disabled={!jsonCheck.valid || !currentConfig}
              >
                <Save className="h-3.5 w-3.5" />
                校验并提交热更新
              </Button>
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}
