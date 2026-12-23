import { Check, Clock, Copy, Database, Gauge, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

export type SlippageBandLabel = "tight" | "normal" | "wide" | "extended" | "reject";

export interface PromptDetailData {
  /** 抽屉主标题，如 "BTC 开多决策详情" */
  readonly title: string;
  /** 副标题（可选，如订单/信号 ID 或时间） */
  readonly subtitle?: string;
  /** 真实提示词 Prompt 原文 */
  readonly prompt: string;
  /** 模型原始 JSON 反馈（对象或字符串） */
  readonly rawResponse: string | Record<string, unknown>;
  /** 是否命中决策提示词缓存 */
  readonly cacheHit: boolean;
  /** 推理耗时（毫秒） */
  readonly latencyMs: number;
  /** 追价档位（枚举或自定义文案） */
  readonly slippageBand?: SlippageBandLabel | string;
  /** 追价容忍基点（可选，如 50 表示 0.50%） */
  readonly slippageBps?: number;
  /** 模型标识（可选） */
  readonly modelName?: string;
}

export interface PromptDetailDrawerProps {
  readonly open: boolean;
  readonly detail: PromptDetailData | null;
  readonly onClose: () => void;
  /** 底部扩展槽位（可选） */
  readonly footer?: ReactNode;
}

const SLIPPAGE_BAND_TEXT: Record<SlippageBandLabel, string> = {
  tight: "紧凑 (<0.3%)",
  normal: "标准 (<0.5%)",
  wide: "宽松 (<1.0%)",
  extended: "扩展 (<1.5%)",
  reject: "拒绝追价",
};

/**
 * 格式化模型原始反馈 JSON 字符串，若非合法 JSON 则保持原文显示。
 */
export function formatPromptResponseJson(raw: string | Record<string, unknown>): string {
  if (typeof raw !== "string") {
    return JSON.stringify(raw, null, 2);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return "{}";
  }
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

/**
 * 格式化追价档位中文标签。
 */
export function formatSlippageBandLabel(band?: string, bps?: number): string {
  if (band && band in SLIPPAGE_BAND_TEXT) {
    const base = SLIPPAGE_BAND_TEXT[band as SlippageBandLabel];
    return bps !== undefined ? `${base} · ${bps} bps` : base;
  }
  if (band) {
    return bps !== undefined ? `${band} · ${bps} bps` : band;
  }
  if (bps !== undefined) {
    return `${(bps / 100).toFixed(2)}% (${bps} bps)`;
  }
  return "未记录";
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="inline-flex items-center gap-1 rounded border border-terminal-border bg-terminal-panel px-2 py-1 text-[11px] text-terminal-muted transition-colors hover:border-terminal-border-strong hover:text-terminal-text cursor-pointer"
    >
      {copied ? (
        <>
          <Check className="h-3 w-3 text-terminal-up" aria-hidden="true" />
          已复制
        </>
      ) : (
        <>
          <Copy className="h-3 w-3" aria-hidden="true" />
          {label}
        </>
      )}
    </button>
  );
}

export function PromptDetailDrawer({ open, detail, onClose, footer }: PromptDetailDrawerProps) {
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !detail) {
    return null;
  }

  const formattedJson = formatPromptResponseJson(detail.rawResponse);
  const slippageText = formatSlippageBandLabel(detail.slippageBand, detail.slippageBps);

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={detail.title}
    >
      <button
        type="button"
        aria-label="关闭详情抽屉"
        className="absolute inset-0 bg-black/60 backdrop-blur-[1px] cursor-pointer"
        onClick={onClose}
      />

      <aside className="relative z-10 flex h-full w-full max-w-2xl flex-col border-l border-terminal-border bg-terminal-surface shadow-2xl">
        <header className="flex items-start justify-between gap-4 border-b border-terminal-border px-5 py-4">
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold text-terminal-text">{detail.title}</h2>
            {detail.subtitle ? (
              <p className="mt-1 truncate font-mono text-xs text-terminal-muted tabular-nums">
                {detail.subtitle}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md border border-terminal-border bg-terminal-panel p-1.5 text-terminal-muted transition-colors hover:border-terminal-border-strong hover:text-terminal-text cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-md border border-terminal-border bg-terminal-panel px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-[11px] text-terminal-muted">
                <Database className="h-3.5 w-3.5" aria-hidden="true" />
                缓存状态
              </div>
              <div
                className={`mt-1 font-mono text-xs font-semibold ${
                  detail.cacheHit ? "text-terminal-up" : "text-terminal-info"
                }`}
              >
                {detail.cacheHit ? "命中缓存" : "实时推理"}
              </div>
            </div>

            <div className="rounded-md border border-terminal-border bg-terminal-panel px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-[11px] text-terminal-muted">
                <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                决策耗时
              </div>
              <div className="mt-1 font-mono text-xs font-semibold text-terminal-text tabular-nums">
                {detail.latencyMs} ms
              </div>
            </div>

            <div className="rounded-md border border-terminal-border bg-terminal-panel px-3 py-2.5">
              <div className="flex items-center gap-1.5 text-[11px] text-terminal-muted">
                <Gauge className="h-3.5 w-3.5" aria-hidden="true" />
                追价档位
              </div>
              <div className="mt-1 font-mono text-xs font-semibold text-terminal-warn tabular-nums">
                {slippageText}
              </div>
            </div>
          </section>

          {detail.modelName ? (
            <div className="flex items-center justify-between rounded-md border border-terminal-border-subtle bg-terminal-bg px-3 py-2 text-xs">
              <span className="text-terminal-muted">调用模型</span>
              <span className="font-mono text-terminal-text">{detail.modelName}</span>
            </div>
          ) : null}

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium tracking-wider text-terminal-muted">
                真实提示词（Prompt 原文）
              </h3>
              <CopyButton text={detail.prompt} label="复制提示词" />
            </div>
            <pre className="max-h-72 overflow-auto rounded-md border border-terminal-border bg-terminal-bg p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-terminal-text-secondary">
              {detail.prompt || "暂无提示词记录"}
            </pre>
          </section>

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium tracking-wider text-terminal-muted">
                模型原始 JSON 反馈
              </h3>
              <CopyButton text={formattedJson} label="复制响应" />
            </div>
            <pre className="max-h-80 overflow-auto rounded-md border border-terminal-border bg-terminal-bg p-3.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-terminal-up">
              {formattedJson}
            </pre>
          </section>
        </div>

        {footer ? (
          <footer className="border-t border-terminal-border bg-terminal-panel/60 px-5 py-3">
            {footer}
          </footer>
        ) : null}
      </aside>
    </div>
  );
}
