export type TraderStyle = "aggressive" | "balanced" | "conservative";

export interface StyleBadgeProps {
  style: TraderStyle;
  label?: string;
  className?: string;
}

const STYLE_CONFIG: Record<TraderStyle, { label: string; classes: string }> = {
  aggressive: {
    label: "激进",
    classes: "border-terminal-down/35 bg-terminal-down/10 text-terminal-down",
  },
  balanced: {
    label: "均衡",
    classes: "border-terminal-warn/35 bg-terminal-warn/10 text-terminal-warn",
  },
  conservative: {
    label: "保守",
    classes: "border-terminal-up/35 bg-terminal-up/10 text-terminal-up",
  },
};

export function StyleBadge({ style, label, className = "" }: StyleBadgeProps) {
  const cfg = STYLE_CONFIG[style];
  return (
    <span
      className={`inline-flex items-center rounded border px-2 py-0.5 text-xs font-medium tracking-wide ${cfg.classes} ${className}`.trim()}
    >
      {label ?? cfg.label}
    </span>
  );
}

export type RiskLevel = "P0" | "P1" | "P2";

export interface RiskBadgeProps {
  level: RiskLevel;
  label?: string;
  className?: string;
}

const RISK_CONFIG: Record<RiskLevel, { label: string; dot: string; classes: string }> = {
  P0: {
    label: "P0 熔断",
    dot: "bg-terminal-down",
    classes: "border-terminal-down/45 bg-terminal-down/15 text-terminal-down",
  },
  P1: {
    label: "P1 高危",
    dot: "bg-terminal-warn",
    classes: "border-terminal-warn/40 bg-terminal-warn/12 text-terminal-warn",
  },
  P2: {
    label: "P2 提示",
    dot: "bg-terminal-info",
    classes: "border-terminal-info/35 bg-terminal-info/10 text-terminal-info",
  },
};

export function RiskBadge({ level, label, className = "" }: RiskBadgeProps) {
  const cfg = RISK_CONFIG[level];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-xs font-medium tabular-nums ${cfg.classes} ${className}`.trim()}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${cfg.dot}`} aria-hidden="true" />
      {label ?? cfg.label}
    </span>
  );
}
