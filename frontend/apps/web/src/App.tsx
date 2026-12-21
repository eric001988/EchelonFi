import { APP_COPY_ROUTES } from "@echelonfi/proto-client/app";
import { PUBLIC_AUTH_ROUTES } from "@echelonfi/proto-client/public";
import { Button, Card, StatusBadge } from "@echelonfi/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { PriceChart } from "./components/PriceChart.js";

const queryClient = new QueryClient();

export function TerminalHome() {
  return (
    <div className="min-h-screen bg-terminal-bg text-terminal-text">
      <header className="border-b border-terminal-border bg-terminal-surface/80 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-3.5">
          <div className="flex items-center gap-3">
            <span className="h-2.5 w-2.5 rounded-full bg-terminal-accent" aria-hidden="true" />
            <h1 className="font-mono text-sm font-semibold tracking-wider uppercase">
              EchelonFi Terminal
            </h1>
            <StatusBadge tone="pending" label="待接入网关" />
          </div>
          <Button variant="primary">连接钱包 (SIWE)</Button>
        </div>
      </header>

      <main className="mx-auto grid max-w-6xl gap-4 px-6 py-6 lg:grid-cols-3">
        <Card
          title="策略权益曲线"
          className="lg:col-span-2"
          action={<span className="font-mono text-xs text-terminal-muted">LIGHTWEIGHT CHARTS</span>}
        >
          <PriceChart />
        </Card>

        <Card title="契约接入就绪">
          <ul className="space-y-2.5 font-mono text-xs text-terminal-muted">
            <li className="rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <div className="text-terminal-text">鉴权入口</div>
              <div className="truncate">{PUBLIC_AUTH_ROUTES.issueSiweNonce}</div>
            </li>
            <li className="rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <div className="text-terminal-text">跟单订阅</div>
              <div className="truncate">{APP_COPY_ROUTES.listSubscriptions}</div>
            </li>
            <li className="rounded border border-terminal-border bg-terminal-panel px-3 py-2">
              <div className="text-terminal-text">本地开发端口</div>
              <div className="tabular-nums text-terminal-accent">127.0.0.1:5280</div>
            </li>
          </ul>
        </Card>

        <Card title="核心指标占位" className="lg:col-span-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded border border-terminal-border bg-terminal-panel p-3">
              <div className="text-xs text-terminal-muted">活跃跟单订阅</div>
              <div className="mt-1 font-mono text-xl tabular-nums text-terminal-text">0</div>
            </div>
            <div className="rounded border border-terminal-border bg-terminal-panel p-3">
              <div className="text-xs text-terminal-muted">默认滑点上限</div>
              <div className="mt-1 font-mono text-xl tabular-nums text-terminal-text">-- bps</div>
            </div>
            <div className="rounded border border-terminal-border bg-terminal-panel p-3">
              <div className="text-xs text-terminal-muted">实时流状态</div>
              <div className="mt-1 font-mono text-xl tabular-nums text-terminal-info">IDLE</div>
            </div>
          </div>
        </Card>
      </main>
    </div>
  );
}

const rootRoute = createRootRoute({
  component: () => <Outlet />,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: TerminalHome,
});

const routeTree = rootRoute.addChildren([indexRoute]);
const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}
