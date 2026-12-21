export type StatusTone = "online" | "degraded" | "offline" | "pending";

export interface StatusBadgeProps {
  tone: StatusTone;
  label: string;
}

const TONE_STYLES: Record<StatusTone, { wrapper: string; dot: string }> = {
  online: {
    wrapper: "border-terminal-up/35 bg-terminal-up/10 text-terminal-up",
    dot: "bg-terminal-up",
  },
  degraded: {
    wrapper: "border-terminal-warn/35 bg-terminal-warn/10 text-terminal-warn",
    dot: "bg-terminal-warn",
  },
  offline: {
    wrapper: "border-terminal-down/35 bg-terminal-down/10 text-terminal-down",
    dot: "bg-terminal-down",
  },
  pending: {
    wrapper: "border-terminal-info/35 bg-terminal-info/10 text-terminal-info",
    dot: "bg-terminal-info",
  },
};

export function StatusBadge({ tone, label }: StatusBadgeProps) {
  const style = TONE_STYLES[tone];

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-xs tabular-nums ${style.wrapper}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
      {label}
    </span>
  );
}
