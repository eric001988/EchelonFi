import { Button, Card } from "@echelonfi/ui";
import { ChevronDown, ChevronUp, Plus, RotateCcw, Save, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  formatOperatorName,
  getRuntimeConfigMeta,
  summarizeRuntimeConfigChanges,
  type ConfigFieldSchema,
} from "../lib/adminLabels.js";
import type { ConfirmDialogRequest, RuntimeConfigView } from "../lib/adminTypes.js";
import { formatTimestamp, shortenHash } from "../lib/adminUtils.js";

export interface RuntimeConfigEditorProps {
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

function parseConfigObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 忽略异常格式，回退为空对象
  }
  return {};
}

function inferFieldSchema(key: string, value: unknown): ConfigFieldSchema {
  if (typeof value === "boolean") {
    return { key, label: key, description: "开关控制项", kind: "boolean" };
  }
  if (typeof value === "number") {
    return { key, label: key, description: "数值参数项", kind: "number" };
  }
  if (Array.isArray(value)) {
    return {
      key,
      label: key,
      description: "列表参数项",
      kind: "stringList",
      placeholder: "输入内容后点击添加",
    };
  }
  return { key, label: key, description: "文本参数项", kind: "text" };
}

export function RuntimeConfigEditor({
  runtimeConfigs,
  canMutate = true,
  onRequestConfirm,
  onSaveRuntimeConfig,
}: RuntimeConfigEditorProps) {
  const [selectedNs, setSelectedNs] = useState<string>(runtimeConfigs[0]?.configNamespace ?? "");
  const currentConfig =
    runtimeConfigs.find((c) => c.configNamespace === selectedNs) ?? runtimeConfigs[0] ?? null;
  const activeNamespace = currentConfig?.configNamespace ?? "";

  const [draft, setDraft] = useState<Record<string, unknown>>(() =>
    parseConfigObject(currentConfig?.payloadJson ?? "{}"),
  );
  const [changeReason, setChangeReason] = useState("");
  const [showRaw, setShowRaw] = useState(false);
  const [listInputs, setListInputs] = useState<Record<string, string>>({});
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(parseConfigObject(currentConfig?.payloadJson ?? "{}"));
    setChangeReason("");
    setListInputs({});
    setValidationError(null);
  }, [activeNamespace, currentConfig?.payloadJson]);

  const meta = getRuntimeConfigMeta(activeNamespace);

  const fields = useMemo<readonly ConfigFieldSchema[]>(() => {
    const knownKeys = new Set(meta.fields.map((f) => f.key));
    const extras = Object.keys(draft)
      .filter((k) => !knownKeys.has(k))
      .map((k) => inferFieldSchema(k, draft[k]));
    return [...meta.fields, ...extras];
  }, [meta.fields, draft]);

  const draftJson = useMemo(() => JSON.stringify(draft, null, 2), [draft]);
  const diffSummary = currentConfig
    ? summarizeRuntimeConfigChanges(activeNamespace, currentConfig.payloadJson, draftJson)
    : "暂无可编辑配置";
  const hasChanges = diffSummary !== "暂无参数变化";

  const setFieldValue = (key: string, value: unknown) => {
    setValidationError(null);
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const handleReset = () => {
    if (!currentConfig) return;
    setDraft(parseConfigObject(currentConfig.payloadJson));
    setChangeReason("");
    setValidationError(null);
  };

  const handleSubmit = () => {
    if (!canMutate || !currentConfig || !hasChanges) return;
    for (const f of fields) {
      if (f.kind !== "number") continue;
      const v = Number(draft[f.key]);
      if (!Number.isFinite(v)) {
        setValidationError(`参数「${f.label}」必须是有效数字。`);
        return;
      }
      if (f.min !== undefined && v < f.min) {
        setValidationError(`参数「${f.label}」不能小于 ${f.min}${f.unit ? ` ${f.unit}` : ""}。`);
        return;
      }
      if (f.max !== undefined && v > f.max) {
        setValidationError(`参数「${f.label}」不能大于 ${f.max}${f.unit ? ` ${f.unit}` : ""}。`);
        return;
      }
    }
    setValidationError(null);
    const summaryText = changeReason.trim() || `调整${meta.title}`;
    onRequestConfirm({
      title: `确认更新：${meta.title}`,
      description: "保存后参数将立即热生效，无需重启任何服务。",
      tone: "warning",
      confirmLabel: "确认保存并生效",
      expectedDigest: currentConfig.configDigest,
      digestLabel: "防并发冲突指纹核验",
      requireReason: true,
      reasonLabel: "调整原因（必填，记入操作审计）",
      defaultReason: summaryText,
      summaryLines: [
        { label: "参数分类", value: meta.title },
        { label: "变更明细", value: diffSummary },
      ],
      onConfirm: async (reason) => {
        await onSaveRuntimeConfig({
          configNamespace: currentConfig.configNamespace,
          expectedConfigDigest: currentConfig.configDigest,
          payloadJson: JSON.stringify(draft),
          reason,
        });
        setChangeReason("");
      },
    });
  };

  if (runtimeConfigs.length === 0) {
    return (
      <Card title="系统运行参数设置" className="border-ops-border bg-ops-panel">
        <p className="py-8 text-center text-xs text-terminal-muted">暂无可调整的运行参数。</p>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {runtimeConfigs.map((cfg) => {
          const itemMeta = getRuntimeConfigMeta(cfg.configNamespace);
          const selected = cfg.configNamespace === activeNamespace;
          return (
            <button
              key={cfg.configNamespace}
              type="button"
              onClick={() => setSelectedNs(cfg.configNamespace)}
              className={`rounded-lg border px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                selected
                  ? "border-ops-teal/60 bg-ops-teal/15 text-ops-teal"
                  : "border-ops-border bg-ops-panel text-terminal-muted hover:border-ops-border-strong hover:text-terminal-text"
              }`}
            >
              <div className="text-xs font-semibold truncate">{itemMeta.title}</div>
              <div className="mt-1 text-[10px] opacity-80 truncate">
                更新于 {formatTimestamp(cfg.activatedAtMs)}
              </div>
            </button>
          );
        })}
      </div>

      {currentConfig && (
        <Card
          title={meta.title}
          action={
            <span className="text-[11px] text-terminal-muted">
              上次修改：{formatOperatorName(currentConfig.updatedBy)} ·{" "}
              {formatTimestamp(currentConfig.activatedAtMs)}
            </span>
          }
          className="border-ops-border bg-ops-panel"
        >
          <div className="space-y-4 text-xs">
            <p className="rounded-lg border border-ops-border bg-ops-canvas px-3.5 py-2.5 text-terminal-muted leading-relaxed">
              {meta.summary}
            </p>

            <div className="grid gap-3.5 md:grid-cols-2">
              {fields.map((field) => {
                const rawVal = draft[field.key];
                const isWide = field.kind === "stringList" || field.kind === "multiSelect";
                return (
                  <div
                    key={field.key}
                    className={`rounded-lg border border-ops-border bg-ops-canvas p-3.5 space-y-2 ${
                      isWide ? "md:col-span-2" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={`cfg-field-${field.key}`}
                        className="font-medium text-terminal-text"
                      >
                        {field.label}
                      </label>
                      {field.kind === "boolean" && (
                        <button
                          id={`cfg-field-${field.key}`}
                          type="button"
                          role="switch"
                          aria-checked={Boolean(rawVal)}
                          onClick={() => setFieldValue(field.key, !rawVal)}
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                            rawVal
                              ? "border-ops-ok/50 bg-ops-ok/15 text-ops-ok"
                              : "border-ops-border-strong bg-ops-panel text-terminal-muted"
                          }`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${
                              rawVal ? "bg-ops-ok" : "bg-terminal-muted/50"
                            }`}
                          />
                          {rawVal ? "已开启" : "已关闭"}
                        </button>
                      )}
                    </div>

                    <p className="text-[11px] text-terminal-muted leading-relaxed">
                      {field.description}
                    </p>

                    {field.kind === "number" && (
                      <div className="flex items-center gap-2">
                        <input
                          id={`cfg-field-${field.key}`}
                          type="number"
                          min={field.min}
                          max={field.max}
                          step={field.step ?? 1}
                          value={rawVal === undefined || rawVal === null ? "" : String(rawVal)}
                          onChange={(e) => {
                            const num = Number(e.target.value);
                            setFieldValue(field.key, Number.isFinite(num) ? num : 0);
                          }}
                          className="w-36 rounded-md border border-ops-border-strong bg-ops-panel px-3 py-1.5 font-mono text-xs ops-tabular text-terminal-text focus:border-ops-teal focus:outline-none"
                        />
                        {field.unit && (
                          <span className="text-[11px] text-terminal-muted">{field.unit}</span>
                        )}
                      </div>
                    )}

                    {field.kind === "text" && (
                      <input
                        id={`cfg-field-${field.key}`}
                        type="text"
                        value={rawVal === undefined || rawVal === null ? "" : String(rawVal)}
                        onChange={(e) => setFieldValue(field.key, e.target.value)}
                        className="w-full rounded-md border border-ops-border-strong bg-ops-panel px-3 py-1.5 text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
                      />
                    )}

                    {field.kind === "multiSelect" && field.options && (
                      <div className="flex flex-wrap gap-2 pt-0.5">
                        {field.options.map((opt) => {
                          const list = Array.isArray(rawVal) ? rawVal.map(String) : [];
                          const checked = list.includes(opt.value);
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => {
                                const next = checked
                                  ? list.filter((v) => v !== opt.value)
                                  : [...list, opt.value];
                                setFieldValue(field.key, next);
                              }}
                              className={`rounded-md border px-3 py-1.5 text-xs transition-colors cursor-pointer ${
                                checked
                                  ? "border-ops-teal/55 bg-ops-teal/15 text-ops-teal font-medium"
                                  : "border-ops-border-strong bg-ops-panel text-terminal-muted hover:text-terminal-text"
                              }`}
                            >
                              {checked ? "✓ " : ""}
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {field.kind === "stringList" && (
                      <div className="space-y-2 pt-0.5">
                        {Array.isArray(rawVal) && rawVal.length > 0 ? (
                          <ul className="space-y-1.5">
                            {rawVal.map((item, idx) => (
                              <li
                                key={`${field.key}-${idx}`}
                                className="flex items-center justify-between gap-2 rounded border border-ops-border bg-ops-panel px-2.5 py-1.5 font-mono text-[11px] text-terminal-text"
                              >
                                <span className="truncate">{String(item)}</span>
                                <button
                                  type="button"
                                  aria-label="删除条目"
                                  onClick={() => {
                                    const next = rawVal.filter((_, i) => i !== idx);
                                    setFieldValue(field.key, next);
                                  }}
                                  className="text-terminal-muted hover:text-ops-p0 cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <div className="text-[11px] text-terminal-muted/80">
                            当前列表为空（使用系统默认直连方式）。
                          </div>
                        )}
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={listInputs[field.key] ?? ""}
                            onChange={(e) =>
                              setListInputs((prev) => ({ ...prev, [field.key]: e.target.value }))
                            }
                            placeholder={field.placeholder ?? "输入内容后点击添加"}
                            className="flex-1 rounded-md border border-ops-border-strong bg-ops-panel px-3 py-1.5 text-xs text-terminal-text placeholder:text-terminal-muted/60 focus:border-ops-teal focus:outline-none"
                          />
                          <Button
                            variant="secondary"
                            className="px-2.5 py-1.5 text-xs"
                            onClick={() => {
                              const val = (listInputs[field.key] ?? "").trim();
                              if (!val) return;
                              const prevList = Array.isArray(rawVal) ? rawVal.map(String) : [];
                              setFieldValue(field.key, [...prevList, val]);
                              setListInputs((prev) => ({ ...prev, [field.key]: "" }));
                            }}
                          >
                            <Plus className="h-3.5 w-3.5" />
                            添加
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="rounded-lg border border-ops-border bg-ops-canvas p-3.5 space-y-3">
              {validationError && (
                <div
                  role="alert"
                  className="rounded border border-ops-p0/45 bg-ops-p0/10 px-3 py-2 text-xs text-ops-p0"
                >
                  {validationError}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-terminal-muted">变更预览</span>
                <span
                  className={`text-xs ${hasChanges ? "text-ops-teal font-medium" : "text-terminal-muted"}`}
                >
                  {diffSummary}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={changeReason}
                  onChange={(e) => setChangeReason(e.target.value)}
                  placeholder="填写本次调整原因（例如：行情高峰期适当提高并发数）"
                  className="flex-1 min-w-[220px] rounded-md border border-ops-border-strong bg-ops-panel px-3 py-2 text-xs text-terminal-text placeholder:text-terminal-muted/60 focus:border-ops-teal focus:outline-none"
                />
                <Button variant="ghost" disabled={!hasChanges} onClick={handleReset}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  还原修改
                </Button>
                <Button
                  variant="primary"
                  disabled={!canMutate || !hasChanges}
                  onClick={handleSubmit}
                >
                  <Save className="h-3.5 w-3.5" />
                  {canMutate ? "保存并立即生效" : "登录后可保存"}
                </Button>
              </div>
            </div>

            <div className="border-t border-ops-border pt-3">
              <button
                type="button"
                onClick={() => setShowRaw((v) => !v)}
                className="inline-flex items-center gap-1.5 text-[11px] text-terminal-muted hover:text-terminal-text cursor-pointer"
              >
                {showRaw ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
                查看底层参数（高级排查）
              </button>
              {showRaw && (
                <div className="mt-2.5 space-y-1.5 rounded-lg border border-ops-border bg-ops-canvas p-3 font-mono text-[11px]">
                  <div className="flex flex-wrap justify-between gap-2 text-terminal-muted">
                    <span>参数标识：{currentConfig.configNamespace}</span>
                    <span>校验指纹：{shortenHash(currentConfig.configDigest, 12, 6)}</span>
                  </div>
                  <pre className="overflow-x-auto text-terminal-text leading-relaxed">
                    {draftJson}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
