import type { HTMLAttributes, ReactNode } from "react";

export interface CardProps extends HTMLAttributes<HTMLElement> {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
}

export function Card({ title, action, children, className = "", ...rest }: CardProps) {
  const classes = ["rounded-lg border border-terminal-border bg-terminal-surface p-4", className]
    .filter(Boolean)
    .join(" ");

  return (
    <section className={classes} {...rest}>
      {(title || action) && (
        <header className="mb-3 flex items-center justify-between gap-3 border-b border-terminal-border pb-2.5">
          {title ? (
            <h2 className="text-xs font-medium tracking-wider text-terminal-muted uppercase">
              {title}
            </h2>
          ) : (
            <span />
          )}
          {action}
        </header>
      )}
      {children}
    </section>
  );
}
