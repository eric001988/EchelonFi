import type { ButtonHTMLAttributes } from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-terminal-accent text-terminal-bg font-medium hover:bg-terminal-accent-hover border border-transparent",
  secondary:
    "bg-terminal-panel text-terminal-text hover:bg-terminal-surface border border-terminal-border-strong",
  ghost:
    "bg-transparent text-terminal-muted hover:text-terminal-text hover:bg-terminal-panel border border-transparent",
  danger:
    "bg-terminal-down/15 text-terminal-down hover:bg-terminal-down/25 border border-terminal-down/40",
};

export function Button({
  variant = "secondary",
  type = "button",
  className = "",
  ...rest
}: ButtonProps) {
  const classes = [
    "inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
    VARIANT_CLASSES[variant],
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return <button type={type} className={classes} {...rest} />;
}
