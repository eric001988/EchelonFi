import { Button, StatusBadge } from "@echelonfi/ui";
import { Check, Clock, Copy, Database, X } from "lucide-react";
import { useState } from "react";
import { formatDateTimeShort, slippageBandLabel } from "../lib/format.js";
import type { DecisionDetailRecord } from "../types/terminal.js";

export interface DecisionDetailDrawerProps {
  readonly decision: DecisionDetailRecord | null;
  readonly onClose: () => void;
}

export function DecisionDetailDrawer({ decision, onClose }: DecisionDetailDrawerProps) {
  const [copiedField, setCopiedField] = useState<"prompt" | "json" | null>(null);

  if (!decision) {
    return null;
  }

  const handleCopy = async (field: "prompt" | "json", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      globalThis.setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // 忽略剪贴板权限拒绝
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/65 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="决策模型详情"
      data-testid="decision-detail-drawer"
    >
      <div className="flex h-full w-full max-w-xl flex-col border-l border-[#1f2937] bg-[#11161f] text-[#e6edf3] shadow-2xl">
        <header className="flex items-center justify-between border-b border-[#1f2937] px-5 py-3.5">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold">决策详情 · {decision.coin}</h2>
              <StatusBadge
                tone={decision.action === "follow" ? "online" : "degraded"}
                label={decision.action === "follow" ? "跟随开仓 (follow)" : "跳过信号 (skip)"}
              />
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#8b98a8]">
              ID: {decision.decisionId} · {formatDateTimeShort(decision.decidedAtMs)}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1.5 text-[#8b98a8] hover:bg-[#1a2230] hover:text-[#e6edf3] cursor-pointer"
            aria-label="关闭决策详情"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {decision.loading ? (
            <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-4 text-xs text-[#8b98a8]">
              正在从网关查询真实决策详情...
            </div>
          ) : null}

          {decision.error ? (
            <div className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 p-3 text-xs text-[#f43f5e]">
              {decision.error}
            </div>
          ) : null}

          {/* 关键元数据 */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <MetaBox
              label="追价档位"
              value={slippageBandLabel(decision.slippageBand)}
              valueClass="text-[#2dd4bf]"
            />
            <MetaBox
              label="缓存命中"
              value={decision.cacheHit ? "命中 (HIT)" : "未命中 (MISS)"}
              valueClass={decision.cacheHit ? "text-[#10b981]" : "text-[#e6edf3]"}
              icon={<Database className="h-3 w-3" aria-hidden="true" />}
            />
            <MetaBox
              label="推理耗时"
              value={decision.latencyMs !== null ? `${decision.latencyMs} ms` : "--"}
              valueClass="text-[#38bdf8]"
              icon={<Clock className="h-3 w-3" aria-hidden="true" />}
            />
            <MetaBox
              label="滑点上限"
              value={decision.action === "follow" ? `${decision.maxOpenSlippageBps} bps` : "0 bps"}
              valueClass="text-[#e6edf3]"
            />
          </div>

          <div className="flex items-center justify-between rounded border border-[#1f2937] bg-[#0b0e14] px-3 py-2 text-xs">
            <span className="text-[#8b98a8]">决策模型</span>
            <span className="font-mono text-[#e6edf3]">
              {decision.modelName || "--"}
              {decision.degradedToRuleLayer ? "（已显式降级至规则层）" : ""}
            </span>
          </div>

          {/* 真实 Prompt 原文 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium tracking-wider text-[#8b98a8] uppercase">
                真实提示词 (Prompt 原文)
              </h3>
              <Button
                variant="ghost"
                className="px-2 py-1 text-[11px]"
                disabled={!decision.promptText}
                onClick={() => void handleCopy("prompt", decision.promptText)}
              >
                {copiedField === "prompt" ? (
                  <>
                    <Check className="h-3 w-3 text-[#10b981]" aria-hidden="true" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    复制
                  </>
                )}
              </Button>
            </div>
            <pre
              className="max-h-56 overflow-auto whitespace-pre-wrap rounded border border-[#1f2937] bg-[#0b0e14] p-3 font-mono text-xs leading-relaxed text-[#e6edf3]"
              data-testid="decision-prompt-text"
            >
              {decision.promptText || "后端暂未返回该笔决策的 Prompt 原文。"}
            </pre>
          </section>

          {/* 模型 JSON 响应 */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium tracking-wider text-[#8b98a8] uppercase">
                模型反馈 (JSON 响应)
              </h3>
              <Button
                variant="ghost"
                className="px-2 py-1 text-[11px]"
                onClick={() => void handleCopy("json", decision.responseJson)}
              >
                {copiedField === "json" ? (
                  <>
                    <Check className="h-3 w-3 text-[#10b981]" aria-hidden="true" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    复制
                  </>
                )}
              </Button>
            </div>
            <pre
              className="max-h-72 overflow-auto rounded border border-[#1f2937] bg-[#0b0e14] p-3 font-mono text-xs leading-relaxed text-[#2dd4bf]"
              data-testid="decision-response-json"
            >
              {decision.responseJson || "{}"}
            </pre>
          </section>

          {decision.attributionJson ? (
            <section className="space-y-2">
              <h3 className="text-xs font-medium tracking-wider text-[#8b98a8] uppercase">
                归因摘要
              </h3>
              <pre className="max-h-40 overflow-auto rounded border border-[#1f2937] bg-[#0b0e14] p-3 font-mono text-xs leading-relaxed text-[#8b98a8]">
                {decision.attributionJson}
              </pre>
            </section>
          ) : null}
        </div>

        <footer className="border-t border-[#1f2937] px-5 py-3 flex justify-end">
          <Button variant="secondary" className="text-xs px-4 py-1.5" onClick={onClose}>
            关闭
          </Button>
        </footer>
      </div>
    </div>
  );
}

interface MetaBoxProps {
  readonly label: string;
  readonly value: string;
  readonly valueClass?: string;
  readonly icon?: React.ReactNode;
}

function MetaBox({ label, value, valueClass = "", icon }: MetaBoxProps) {
  return (
    <div className="rounded border border-[#1f2937] bg-[#0b0e14] p-2.5">
      <div className="flex items-center gap-1 text-[10px] text-[#8b98a8]">
        {icon}
        <span>{label}</span>
      </div>
      <div className={`mt-1 font-mono text-xs font-medium tabular-nums truncate ${valueClass}`}>
        {value}
      </div>
    </div>
  );
}
