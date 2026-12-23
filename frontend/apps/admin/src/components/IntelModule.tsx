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
  mapTaxonomySeverity,
  severityBadgeClass,
  shortenHash,
  summarizeJsonChanges,
  validateJsonObject,
} from "../lib/adminUtils.js";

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
  const [selectedNs, setSelectedNs] = useState<string>(runtimeConfigs[0]?.configNamespace ?? "");
  const currentConfig =
    runtimeConfigs.find((c) => c.configNamespace === selectedNs) ?? runtimeConfigs[0];
  const activeNamespace = currentConfig?.configNamespace ?? "";

  const [draftJson, setDraftJson] = useState(currentConfig?.payloadJson ?? "{}");
  const [changeReason, setChangeReason] = useState("");

  useEffect(() => {
    if (!activeNamespace) {
      setDraftJson("{}");
      setChangeReason("");
      return;
    }
    setDraftJson(currentConfig?.payloadJson ?? "{}");
    setChangeReason("");
  }, [activeNamespace, currentConfig?.payloadJson]);

  const jsonCheck = validateJsonObject(draftJson);
  const diffSummary = currentConfig
    ? summarizeJsonChanges(currentConfig.payloadJson, draftJson)
    : "暂无可编辑配置";

  const handleOpenSaveConfirm = () => {
    if (!canMutate || !currentConfig || !jsonCheck.valid) return;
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
            onClick={() => setTab("configs")}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              tab === "configs"
                ? "bg-ops-teal/15 text-ops-teal border border-ops-teal/40"
                : "text-terminal-muted hover:text-terminal-text border border-transparent"
            }`}
          >
            <Tags className="h-3.5 w-3.5" />
            运行时热配置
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
                {sources.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-xs text-terminal-muted">
                      暂无已注册情报采集源数据。
                    </td>
                  </tr>
                )}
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
                {taxonomies.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-6 text-center text-xs text-terminal-muted">
                      暂无情报风险分类字典数据。
                    </td>
                  </tr>
                )}
                {taxonomies.map((t) => {
                  const sevMeta = mapTaxonomySeverity(t.defaultSeverity);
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
        <Card
          title="已生效 ops.runtime_configs 命名空间"
          className="border-ops-border bg-ops-panel"
        >
          {runtimeConfigs.length === 0 ? (
            <p className="py-6 text-center text-xs text-terminal-muted">
              暂无活跃运行时热配置记录。
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {runtimeConfigs.map((cfg) => {
                const selected = cfg.configNamespace === activeNamespace;
                return (
                  <button
                    key={cfg.configNamespace}
                    type="button"
                    onClick={() => setSelectedNs(cfg.configNamespace)}
                    className={`rounded-md border px-3 py-2 text-left font-mono text-xs transition-colors cursor-pointer ${
                      selected
                        ? "border-ops-teal/60 bg-ops-teal/15 text-ops-teal"
                        : "border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
                    }`}
                  >
                    <div className="font-semibold">{cfg.configNamespace}</div>
                    <div className="mt-0.5 text-[10px] opacity-80">
                      {shortenHash(cfg.configDigest, 10, 4)} · {cfg.applyMode}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </Card>
      )}

      <Card
        title={
          activeNamespace
            ? `ops.runtime_configs 热更新表单 · ${activeNamespace}`
            : "ops.runtime_configs 热更新表单"
        }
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
          {runtimeConfigs.length > 0 && (
            <div className="space-y-1.5">
              <label
                htmlFor="runtime-config-namespace"
                className="block font-medium text-terminal-text"
              >
                目标命名空间（动态读取后端活跃配置）
              </label>
              <select
                id="runtime-config-namespace"
                value={activeNamespace}
                onChange={(e) => setSelectedNs(e.target.value)}
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
              >
                {runtimeConfigs.map((cfg) => (
                  <option key={cfg.configNamespace} value={cfg.configNamespace}>
                    {cfg.configNamespace} ({cfg.applyMode})
                  </option>
                ))}
              </select>
            </div>
          )}
          {currentConfig && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-ops-border bg-ops-canvas px-3 py-2 text-terminal-muted">
              <span>{currentConfig.description}</span>
              <span className="font-mono text-[11px]">
                上次更新：{currentConfig.updatedBy || "—"} ·{" "}
                {formatTimestamp(currentConfig.activatedAtMs)}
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
              disabled={!currentConfig}
              spellCheck={false}
              className={`w-full rounded-md border bg-ops-canvas px-3 py-2.5 font-mono text-xs leading-relaxed text-terminal-text focus:outline-none disabled:opacity-60 ${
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
                disabled={!currentConfig}
                placeholder="例如：调整采集并发度、重算周期或回补参数"
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text placeholder:text-terminal-muted/60 focus:border-ops-teal focus:outline-none disabled:opacity-60"
              />
            </div>
            <div className="flex flex-col justify-end">
              <div className="mb-1 text-[11px] text-terminal-muted truncate" title={diffSummary}>
                自动差异：{diffSummary}
              </div>
              <Button
                variant="primary"
                onClick={handleOpenSaveConfirm}
                disabled={!canMutate || !jsonCheck.valid || !currentConfig}
              >
                <Save className="h-3.5 w-3.5" />
                {canMutate ? "校验并提交热更新" : "登录后可提交热更新"}
              </Button>
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}
