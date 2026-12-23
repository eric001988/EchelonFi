export type PulseState = "ok" | "running" | "backoff" | "error" | "idle";

export interface PulseDotProps {
  readonly state: PulseState;
  readonly label?: string;
  readonly size?: "sm" | "md";
}

const STATE_DOT_CLASS: Record<PulseState, string> = {
  ok: "bg-ops-ok",
  running: "bg-ops-teal",
  backoff: "bg-ops-p1",
  error: "bg-ops-p0",
  idle: "bg-terminal-muted/50",
};

const STATE_RING_CLASS: Record<PulseState, string> = {
  ok: "",
  running: "bg-ops-teal/60 animate-ping motion-reduce:animate-none",
  backoff: "bg-ops-p1/55 animate-pulse motion-reduce:animate-none",
  error: "bg-ops-p0/65 animate-ping motion-reduce:animate-none",
  idle: "",
};

const STATE_TEXT_CLASS: Record<PulseState, string> = {
  ok: "text-ops-ok",
  running: "text-ops-teal",
  backoff: "text-ops-p1",
  error: "text-ops-p0",
  idle: "text-terminal-muted",
};

export function PulseDot({ state, label, size = "sm" }: PulseDotProps) {
  const dim = size === "md" ? "h-2.5 w-2.5" : "h-2 w-2";
  const ring = STATE_RING_CLASS[state];
  return (
    <span className="inline-flex items-center gap-1.5" data-pulse-state={state}>
      <span className={`relative inline-flex shrink-0 ${dim}`}>
        {ring && <span className={`absolute inline-flex h-full w-full rounded-full ${ring}`} />}
        <span className={`relative inline-flex rounded-full ${dim} ${STATE_DOT_CLASS[state]}`} />
      </span>
      {label && <span className={`font-mono text-[11px] ${STATE_TEXT_CLASS[state]}`}>{label}</span>}
    </span>
  );
}
