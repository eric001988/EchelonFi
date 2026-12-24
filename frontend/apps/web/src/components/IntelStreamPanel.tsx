import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { AlertCircle, Radio, RefreshCw, ShieldCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { formatDateTimeShort, formatTimeShort } from "../lib/format.js";
import type {
  IntelEventRecord,
  MacroIndexItem,
  StreamConnectionState,
  StreamNotification,
} from "../types/terminal.js";

export interface IntelStreamPanelProps {
  readonly macroIndices: readonly MacroIndexItem[];
  readonly events: readonly IntelEventRecord[];
  readonly streamState: StreamConnectionState;
  readonly notifications: readonly StreamNotification[];
  readonly loading?: boolean;
  readonly errorMessage?: string | null;
  readonly onRefresh?: () => void;
}

const CATEGORIES = ["全部", "链上资金", "宏观利率", "交易所动态", "行业研报", "监管政策"] as const;
const SEVERITY_OPTIONS = [
  { id: "all", label: "全部严重度" },
  { id: "high", label: "高" },
  { id: "medium", label: "中" },
  { id: "low", label: "低" },
] as const;

function changeColorClass(raw: string): string {
  const trimmed = raw.trim();
  const num = Number(trimmed.replace(/[%$,+\s]/g, ""));
  if (Number.isFinite(num) && num === 0) {
    return "text-[#8b98a8]";
  }
  if (trimmed.startsWith("+") || (Number.isFinite(num) && num > 0 && !trimmed.startsWith("-"))) {
    return "text-[#10b981]";
  }
  if (trimmed.startsWith("-") || (Number.isFinite(num) && num < 0)) {
    return "text-[#f43f5e]";
  }
  return "text-[#8b98a8]";
}

export function IntelStreamPanel({
  macroIndices,
  events,
  streamState,
  notifications,
  loading = false,
  errorMessage = null,
  onRefresh,
}: IntelStreamPanelProps) {
  const [selectedCategory, setSelectedCategory] = useState<(typeof CATEGORIES)[number]>("全部");
  const [selectedSeverity, setSelectedSeverity] = useState<"all" | "high" | "medium" | "low">(
    "all",
  );

  const filteredEvents = useMemo(() => {
    return events.filter((ev) => {
      if (selectedCategory !== "全部" && ev.category !== selectedCategory) {
        return false;
      }
      if (selectedSeverity !== "all" && ev.severity !== selectedSeverity) {
        return false;
      }
      return true;
    });
  }, [events, selectedCategory, selectedSeverity]);

  const streamTone =
    streamState === "connected"
      ? "online"
      : streamState === "degraded"
        ? "degraded"
        : streamState === "connecting"
          ? "pending"
          : "offline";

  const streamLabel =
    streamState === "connected"
      ? "WS 已连接"
      : streamState === "degraded"
        ? "连接降级"
        : streamState === "connecting"
          ? "握手中"
          : "等待认证连接";

  const dedupedMacroIndices = useMemo(() => {
    const seen = new Set<string>();
    return macroIndices.filter((idx) => {
      if (seen.has(idx.indexKey)) {
        return false;
      }
      seen.add(idx.indexKey);
      return true;
    });
  }, [macroIndices]);

  const formatMacroVal = (raw: string): string => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return raw;
    return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, "");
  };

  return (
    <div className="space-y-4">
      {errorMessage ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3.5 py-2 text-xs text-[#f43f5e]"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            情报加载失败：{errorMessage}
          </span>
          {onRefresh ? (
            <Button variant="ghost" className="px-2 py-0.5 text-[11px]" onClick={onRefresh}>
              重试
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 脱敏宏观指数条 */}
      {dedupedMacroIndices.length === 0 ? (
        <div className="rounded-lg border border-[#1f2937] bg-[#11161f] px-4 py-3 text-xs text-[#8b98a8]">
          后端暂未返回脱敏宏观指数数据点。
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {dedupedMacroIndices.map((idx) => (
            <div
              key={idx.indexKey}
              className="rounded-lg border border-[#1f2937] bg-[#11161f] p-3.5"
            >
              <div className="text-[11px] text-[#8b98a8]">{idx.displayName}</div>
              <div className="mt-1.5 flex items-baseline justify-between gap-2">
                <span className="font-mono text-lg font-semibold tabular-nums text-[#e6edf3]">
                  {formatMacroVal(idx.value)}
                </span>
                <span
                  className={`font-mono text-xs tabular-nums ${changeColorClass(idx.changeValue)}`}
                >
                  {idx.changeValue}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* 脱敏行业/媒体资讯列表 */}
        <Card
          title="市场情报与脱敏资讯"
          className="lg:col-span-8 !bg-[#11161f] !border-[#1f2937]"
          action={
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap gap-1">
                {CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    className={[
                      "rounded border px-2 py-0.5 text-[11px] transition-colors cursor-pointer",
                      selectedCategory === cat
                        ? "border-[#2dd4bf]/45 bg-[#2dd4bf]/12 text-[#2dd4bf]"
                        : "border-[#1f2937] bg-[#0b0e14] text-[#8b98a8] hover:text-[#e6edf3]",
                    ].join(" ")}
                  >
                    {cat}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 rounded border border-[#1f2937] bg-[#0b0e14] p-0.5 text-[11px]">
                {SEVERITY_OPTIONS.map((sev) => (
                  <button
                    key={sev.id}
                    type="button"
                    onClick={() => setSelectedSeverity(sev.id)}
                    className={[
                      "rounded px-1.5 py-0.5 transition-colors cursor-pointer",
                      selectedSeverity === sev.id
                        ? "bg-[#1c2635] text-[#f59e0b]"
                        : "text-[#8b98a8] hover:text-[#e6edf3]",
                    ].join(" ")}
                  >
                    {sev.label}
                  </button>
                ))}
              </div>
              {onRefresh ? (
                <Button
                  variant="secondary"
                  className="px-2 py-0.5 text-[11px]"
                  disabled={loading}
                  onClick={onRefresh}
                >
                  <RefreshCw
                    className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  刷新
                </Button>
              ) : null}
            </div>
          }
        >
          {filteredEvents.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#8b98a8]">
              {loading
                ? "正在加载脱敏市场情报..."
                : selectedCategory === "全部"
                  ? "当前暂无有效风险情报事件。"
                  : `「${selectedCategory}」分类下暂无脱敏情报事件。`}
            </div>
          ) : (
            <div className="divide-y divide-[#1f2937]">
              {filteredEvents.map((ev) => (
                <article key={ev.eventId} className="py-3.5 first:pt-1 last:pb-1 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span
                        className={[
                          "rounded border px-1.5 py-0.5 text-[10px]",
                          ev.severity === "high"
                            ? "border-[#f43f5e]/40 bg-[#f43f5e]/10 text-[#f43f5e]"
                            : ev.severity === "medium"
                              ? "border-[#f59e0b]/40 bg-[#f59e0b]/10 text-[#f59e0b]"
                              : "border-[#38bdf8]/40 bg-[#38bdf8]/10 text-[#38bdf8]",
                        ].join(" ")}
                      >
                        {ev.category}
                      </span>
                      <span className="text-[11px] text-[#8b98a8]">{ev.source}</span>
                    </div>
                    <span className="font-mono text-[11px] tabular-nums text-[#8b98a8]">
                      {formatDateTimeShort(ev.publishedAtMs)}
                    </span>
                  </div>
                  <h3 className="text-sm font-medium text-[#e6edf3]">{ev.title}</h3>
                  <p className="text-xs leading-relaxed text-[#8b98a8]">{ev.summary}</p>
                  {ev.coins.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {ev.coins.map((coin) => (
                        <span
                          key={coin}
                          className="rounded border border-[#1f2937] bg-[#0b0e14] px-2 py-0.5 font-mono text-[10px] text-[#2dd4bf]"
                        >
                          ${coin}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          )}
        </Card>

        {/* 实时流状态与推送通知 */}
        <Card
          title="实时行情与状态推送"
          className="lg:col-span-4 !bg-[#11161f] !border-[#1f2937]"
          action={<StatusBadge tone={streamTone} label={streamLabel} />}
        >
          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded border border-[#1f2937] bg-[#0b0e14] p-3 text-[11px] text-[#8b98a8]">
              <ShieldCheck
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#2dd4bf]"
                aria-hidden="true"
              />
              <span>
                登录后自动建立加密实时推送连接，即时同步信号提醒、回测进度与订单状态变更。
              </span>
            </div>

            <div className="space-y-2">
              {notifications.length === 0 ? (
                <div className="py-8 text-center text-xs text-[#8b98a8]">暂无实时推送事件</div>
              ) : (
                notifications.map((item) => (
                  <div
                    key={item.eventId}
                    className="rounded border border-[#1f2937] bg-[#0b0e14] p-3 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#2dd4bf]">
                        <Radio className="h-3 w-3" aria-hidden="true" />
                        {item.topic}
                      </span>
                      <span className="font-mono text-[10px] tabular-nums text-[#8b98a8]">
                        {formatTimeShort(item.emittedAtMs)}
                      </span>
                    </div>
                    <p className="leading-relaxed text-[#e6edf3]">{item.message}</p>
                  </div>
                ))
              )}
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
