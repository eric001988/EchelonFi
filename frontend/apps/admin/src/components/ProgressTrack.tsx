import { formatNumber } from "../lib/adminUtils.js";
import { PulseDot, type PulseState } from "./PulseDot.js";

export interface ProgressTrackProps {
  readonly label: string;
  readonly completed: number;
  readonly denominator: number;
  readonly hasDenominator: boolean;
  readonly unit?: string;
  readonly status?: string;
  readonly ratePerMin?: number;
  readonly etaSeconds?: number;
  readonly hasEta?: boolean;
  readonly backoffUntilMs?: number;
  readonly truncatedCount?: number;
  readonly failedCount?: number;
  readonly lastError?: string;
  readonly subtitle?: string;
  readonly compact?: boolean;
  readonly nowMs?: number;
}

function statusToPulse(status: string): { readonly pulse: PulseState; readonly text: string } {
  const s = status.toLowerCase();
  if (s === "throttled" || s === "backoff") return { pulse: "backoff", text: "限流退避" };
  if (s === "retrying") return { pulse: "running", text: "运行中（零星重试）" };
  if (s === "degraded" || s === "error" || s === "failed") return { pulse: "error", text: "异常" };
  if (s === "running" || s === "active" || s === "ok") return { pulse: "running", text: "运行中" };
  if (s === "completed" || s === "done" || s === "healthy") return { pulse: "ok", text: "已完成" };
  return { pulse: "idle", text: "空闲" };
}

function formatEta(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "—";
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

function formatFriendlyUpstreamError(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes("malformed http response")) {
    return "上游行情接口协议异常（HTTP/2 帧不兼容），正在自动重试切换";
  }
  if (lower.includes("status=429") || lower.includes("rate-limit cooldown")) {
    return "上游接口触发限流保护，正在自动冷却退避中";
  }
  if (lower.includes("eof") || lower.includes("connection reset")) {
    return "与上游接口的连接意外断开，将自动重试";
  }
  if (lower.includes("deadline exceeded") || lower.includes("timeout")) {
    return "请求上游接口超时，将自动重试";
  }
  return raw.length > 140 ? `${raw.slice(0, 140)}...` : raw;
}

export function ProgressTrack({
  label,
  completed,
  denominator,
  hasDenominator,
  unit = "",
  status = "idle",
  ratePerMin = 0,
  etaSeconds = 0,
  hasEta = false,
  backoffUntilMs = 0,
  truncatedCount = 0,
  failedCount = 0,
  lastError = "",
  subtitle,
  compact = false,
  nowMs = Date.now(),
}: ProgressTrackProps) {
  const st = statusToPulse(status);
  const isRetrying = status.toLowerCase() === "retrying";
  const pct =
    hasDenominator && denominator > 0
      ? Math.min(100, Math.max(0, (completed / denominator) * 100))
      : null;

  const barColor =
    st.pulse === "error"
      ? "bg-ops-p0"
      : st.pulse === "backoff"
        ? "bg-ops-p1"
        : pct !== null && pct >= 99.9
          ? "bg-ops-ok"
          : "bg-ops-teal";

  const backoffRemainingSec =
    backoffUntilMs > nowMs ? Math.ceil((backoffUntilMs - nowMs) / 1000) : 0;

  return (
    <div
      data-progress-bounded={pct !== null ? "true" : "false"}
      className={`min-w-0 max-w-full overflow-hidden rounded-lg border border-ops-border bg-ops-canvas ${compact ? "p-2.5 space-y-1.5" : "p-3.5 space-y-2"}`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex items-center gap-2">
          <PulseDot state={st.pulse} />
          <span className="text-xs font-medium text-terminal-text truncate">{label}</span>
          {subtitle && (
            <span className="shrink-0 rounded border border-ops-border bg-ops-panel px-1.5 py-0.5 font-mono text-[10px] text-terminal-muted">
              {subtitle}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-xs ops-tabular">
          {pct !== null ? (
            <>
              <span className="text-terminal-muted">
                {formatNumber(completed)} / {formatNumber(denominator)} {unit}
              </span>
              <span
                className={`font-semibold ${
                  st.pulse === "error"
                    ? "text-ops-p0"
                    : st.pulse === "backoff"
                      ? "text-ops-p1"
                      : "text-ops-teal"
                }`}
              >
                {pct.toFixed(1)}%
              </span>
            </>
          ) : (
            <>
              <span className="text-terminal-text">
                累计 {formatNumber(completed)} {unit}
              </span>
              <span className="rounded border border-ops-p2/35 bg-ops-p2/10 px-1.5 py-0.5 text-[10px] text-ops-p2">
                {completed === 0 && !hasDenominator ? "暂无待处理项" : "持续流式任务"}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="relative h-2 w-full overflow-hidden rounded-full bg-ops-panel-alt">
        {pct !== null ? (
          <div
            className={`h-full transition-all duration-300 ${barColor}`}
            style={{ width: `${Math.max(pct > 0 ? 1.5 : 0, pct)}%` }}
          />
        ) : (
          <div className="ops-shimmer-bar h-full w-2/5 rounded-full bg-gradient-to-r from-transparent via-ops-teal/70 to-transparent" />
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] ops-tabular text-terminal-muted">
        <div className="flex flex-wrap items-center gap-3">
          <span>状态：{st.text}</span>
          {ratePerMin > 0 && <span>速率：{ratePerMin.toFixed(1)}/分</span>}
          {hasEta && etaSeconds > 0 && <span>预计剩余：{formatEta(etaSeconds)}</span>}
          {backoffRemainingSec > 0 && (
            <span className="text-ops-p1">退避倒计时：{backoffRemainingSec}s</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {truncatedCount > 0 && (
            <span
              title="表示该地址近期成交已达交易所单次接口返回上限（2000 笔），属于超高频大户正常提示，并非系统报错"
              className="rounded border border-ops-p1/35 bg-ops-p1/10 px-1.5 py-0.5 text-[10px] text-ops-p1 cursor-help"
            >
              达上限 {truncatedCount}
            </span>
          )}
          {failedCount > 0 && (
            <span
              title={
                lastError
                  ? `最近异常：${lastError}`
                  : isRetrying
                    ? "存在零星失败项，系统已排到队首优先自动重试"
                    : "存在失败项，系统会按指数退避自动重试"
              }
              className={
                isRetrying
                  ? "rounded border border-ops-p1/35 bg-ops-p1/10 px-1.5 py-0.5 text-[10px] text-ops-p1 cursor-help"
                  : "rounded border border-ops-p0/35 bg-ops-p0/10 px-1.5 py-0.5 text-[10px] text-ops-p0 cursor-help"
              }
            >
              {isRetrying ? `重试中 ${failedCount}` : `失败 ${failedCount}`}
            </span>
          )}
        </div>
      </div>

      {lastError && (
        <div
          title={lastError}
          className={
            isRetrying
              ? "min-w-0 max-w-full overflow-hidden break-all rounded border border-ops-p1/30 bg-ops-p1/10 px-2 py-1 text-[10px] text-ops-p1"
              : "min-w-0 max-w-full overflow-hidden break-all rounded border border-ops-p0/30 bg-ops-p0/10 px-2 py-1 text-[10px] text-ops-p0"
          }
        >
          {isRetrying ? "偶发波动，优先重试中：" : ""}
          {formatFriendlyUpstreamError(lastError)}
        </div>
      )}
    </div>
  );
}
