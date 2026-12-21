import { ADMIN_OPS_ROUTES } from "@echelonfi/proto-client/admin";
import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const queryClient = new QueryClient();

export function AdminConsole() {
  return (
    <div className="min-h-screen bg-terminal-bg text-terminal-text">
      <header className="border-b border-terminal-border bg-terminal-surface/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-3.5">
          <div className="flex items-center gap-3">
            <span className="h-2.5 w-2.5 rounded-full bg-terminal-warn" aria-hidden="true" />
            <h1 className="font-mono text-sm font-semibold tracking-wider uppercase">
              EchelonFi Admin Console
            </h1>
            <StatusBadge tone="pending" label="治理模式" />
          </div>
          <Button variant="secondary">刷新状态</Button>
        </div>
      </header>

      <main className="mx-auto grid max-w-6xl gap-4 px-6 py-6 md:grid-cols-2">
        <Card title="治理服务接口">
          <ul className="space-y-2.5 font-mono text-xs text-terminal-muted">
            <li className="rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <div className="text-terminal-text">系统健康总览</div>
              <div className="truncate">{ADMIN_OPS_ROUTES.getSystemStatus}</div>
            </li>
            <li className="rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <div className="text-terminal-text">提案审批</div>
              <div className="truncate">{ADMIN_OPS_ROUTES.approveProposal}</div>
            </li>
            <li className="rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <div className="text-terminal-text">运行时配置</div>
              <div className="truncate">{ADMIN_OPS_ROUTES.updateRuntimeConfig}</div>
            </li>
          </ul>
        </Card>

        <Card title="隔离与运行边界">
          <dl className="space-y-2.5 font-mono text-xs">
            <div className="flex items-center justify-between rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <dt className="text-terminal-muted">本地开发端口</dt>
              <dd className="tabular-nums text-terminal-accent">127.0.0.1:5281</dd>
            </div>
            <div className="flex items-center justify-between rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <dt className="text-terminal-muted">默认网关代理</dt>
              <dd className="tabular-nums text-terminal-text">http://127.0.0.1:4200</dd>
            </div>
            <div className="flex items-center justify-between rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <dt className="text-terminal-muted">内部服务直连</dt>
              <dd className="text-terminal-down">已阻断</dd>
            </div>
          </dl>
        </Card>
      </main>
    </div>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AdminConsole />
    </QueryClientProvider>
  );
}
