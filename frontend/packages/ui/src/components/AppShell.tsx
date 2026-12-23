import type { ReactNode } from "react";

export interface AppShellNavItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly active?: boolean;
  readonly badge?: ReactNode;
  readonly disabled?: boolean;
  readonly onClick?: () => void;
}

export interface AppShellProps {
  /** 左上角品牌标识区 */
  brand: ReactNode;
  /** 侧边导航菜单项 */
  navItems: readonly AppShellNavItem[];
  /** 顶栏左侧副标题或面包屑（可选） */
  topBarTitle?: ReactNode;
  /** 顶栏右侧状态徽标槽位（如在线/实时流状态） */
  statusBadge?: ReactNode;
  /** 顶栏右侧操作槽位（如钱包连接、资金余额） */
  topBarActions?: ReactNode;
  /** 侧边栏底部补充信息（如节点模式说明） */
  sidebarFooter?: ReactNode;
  /** 主内容区 */
  children: ReactNode;
  /** 主内容区额外样式 */
  contentClassName?: string;
}

export function AppShell({
  brand,
  navItems,
  topBarTitle,
  statusBadge,
  topBarActions,
  sidebarFooter,
  children,
  contentClassName = "",
}: AppShellProps) {
  return (
    <div className="flex min-h-screen bg-terminal-bg text-terminal-text">
      <aside
        aria-label="主导航"
        className="flex w-56 shrink-0 flex-col border-r border-terminal-border bg-terminal-surface"
      >
        <div className="flex h-14 items-center border-b border-terminal-border px-4">{brand}</div>
        <nav className="flex-1 space-y-1 overflow-y-auto px-2.5 py-3">
          {navItems.map((item) => {
            const stateClasses = item.active
              ? "border-terminal-accent/35 bg-terminal-accent/10 text-terminal-accent"
              : "border-transparent text-terminal-muted hover:bg-terminal-panel hover:text-terminal-text";

            return (
              <button
                key={item.id}
                type="button"
                disabled={item.disabled}
                aria-current={item.active ? "page" : undefined}
                onClick={item.onClick}
                className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-sm transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${stateClasses}`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {item.icon ? <span className="shrink-0">{item.icon}</span> : null}
                  <span className="truncate font-medium">{item.label}</span>
                </span>
                {item.badge ? <span className="shrink-0">{item.badge}</span> : null}
              </button>
            );
          })}
        </nav>
        {sidebarFooter ? (
          <div className="border-t border-terminal-border px-3 py-3 text-xs text-terminal-muted">
            {sidebarFooter}
          </div>
        ) : null}
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-terminal-border bg-terminal-surface/95 px-5 backdrop-blur">
          <div className="flex min-w-0 items-center gap-3">
            {topBarTitle ? (
              <div className="truncate text-sm font-medium text-terminal-text">{topBarTitle}</div>
            ) : null}
            {statusBadge ? <div className="shrink-0">{statusBadge}</div> : null}
          </div>
          <div className="flex shrink-0 items-center gap-2.5">{topBarActions}</div>
        </header>

        <main className={`min-w-0 flex-1 p-5 ${contentClassName}`.trim()}>{children}</main>
      </div>
    </div>
  );
}
