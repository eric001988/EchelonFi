import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import type { HTMLAttributes, ReactNode } from "react";

export type MetricTrend = "up" | "down" | "neutral";

export interface MetricCardProps extends HTMLAttributes<HTMLDivElement> {
  /** 指标标题 */
  label: string;
  /** 主数值（建议使用已格式化的字符串或数字，自动等宽 tabular-nums 显示） */
  value: ReactNode;
  /** 涨跌或对比文案，例如 "+12.4%" */
  delta?: string;
  /** 涨跌语义色调 */
  deltaTone?: MetricTrend;
  /** 底部补充子标签 */
  sublabel?: ReactNode;
  /** 右上角图标或徽标槽位 */
  icon?: ReactNode;
  /** 紧凑模式 */
  compact?: boolean;
}

const TREND_STYLE: Record<MetricTrend, { text: string; bg: string }> = {
  up: {
    text: "text-terminal-up",
    bg: "bg-terminal-up/10 border-terminal-up/25",
  },
  down: {
    text: "text-terminal-down",
    bg: "bg-terminal-down/10 border-terminal-down/25",
  },
  neutral: {
    text: "text-terminal-muted",
    bg: "bg-terminal-panel border-terminal-border",
  },
};

function TrendIcon({ tone }: { tone: MetricTrend }) {
  if (tone === "up") {
    return <TrendingUp className="h-3 w-3" aria-hidden="true" />;
  }
  if (tone === "down") {
    return <TrendingDown className="h-3 w-3" aria-hidden="true" />;
  }
  return <Minus className="h-3 w-3" aria-hidden="true" />;
}

export function MetricCard({
  label,
  value,
  delta,
  deltaTone = "neutral",
  sublabel,
  icon,
  compact = false,
  className = "",
  ...rest
}: MetricCardProps) {
  const trendStyle = TREND_STYLE[deltaTone];
  const paddingClass = compact ? "px-3.5 py-2.5" : "px-4 py-3.5";
  const valueSizeClass = compact ? "text-lg" : "text-2xl";

  return (
    <div
      className={`rounded-lg border border-terminal-border bg-terminal-surface ${paddingClass} ${className}`.trim()}
      {...rest}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-xs font-medium tracking-wide text-terminal-muted">{label}</span>
        {icon ? <span className="shrink-0 text-terminal-muted">{icon}</span> : null}
      </div>

      <div className="mt-2 flex flex-wrap items-baseline gap-2">
        <span
          className={`font-mono ${valueSizeClass} leading-none font-semibold tracking-tight text-terminal-text tabular-nums`}
        >
          {value}
        </span>
        {delta ? (
          <span
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums ${trendStyle.bg} ${trendStyle.text}`}
          >
            <TrendIcon tone={deltaTone} />
            {delta}
          </span>
        ) : null}
      </div>

      {sublabel ? (
        <p className="mt-2 text-xs text-terminal-muted tabular-nums">{sublabel}</p>
      ) : null}
    </div>
  );
}
