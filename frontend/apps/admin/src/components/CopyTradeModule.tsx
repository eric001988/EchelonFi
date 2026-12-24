import { Card, StatusBadge } from "@echelonfi/ui";
import {
  Activity,
  ArrowRightLeft,
  CheckCircle2,
  ListOrdered,
  Radio,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import {
  formatCopyMode,
  formatDispatchStatus,
  formatNetworkLabel,
  formatOrderError,
  formatOrderStatus,
  formatRiskPreference,
  formatSignalKind,
  formatSubscriptionStatus,
  formatTradeSide,
} from "../lib/adminLabels.js";
import type { CopyTradeOverviewView } from "../lib/adminTypes.js";
import { formatNumber, formatTimestamp, shortenHash } from "../lib/adminUtils.js";

export type CopyTradeTab = "subscriptions" | "signals" | "orders" | "executions";

export interface CopyTradeFilterState {
  readonly executionNetwork: "" | "mainnet" | "testnet";
  readonly statusFilter: string;
  readonly query: string;
}

export interface CopyTradeModuleProps {
  readonly overview: CopyTradeOverviewView | null;
  readonly filter: CopyTradeFilterState;
  readonly onFilterChange: (next: CopyTradeFilterState) => void;
}

function subStatusTone(raw: string): "online" | "pending" | "offline" | "degraded" {
  const s = raw.toLowerCase();
  if (s === "active") return "online";
  if (s === "paused") return "pending";
  if (s === "circuit_broken") return "offline";
  return "degraded";
}

function orderStatusTone(raw: string): "online" | "pending" | "offline" | "degraded" {
  const s = raw.toUpperCase();
  if (s === "FILLED") return "online";
  if (s === "PARTIAL" || s === "SUBMITTING" || s === "SUBMITTED_PENDING_VERIFY") return "degraded";
  if (s === "REJECTED" || s === "CANCELED" || s === "EXPIRED_SAFE") return "offline";
  return "pending";
}

export function CopyTradeModule({ overview, filter, onFilterChange }: CopyTradeModuleProps) {
  const [tab, setTab] = useState<CopyTradeTab>("subscriptions");
  const summary = overview?.summary ?? null;
  const subscriptions = overview?.subscriptions ?? [];
  const signals = overview?.signals ?? [];
  const orders = overview?.orders ?? [];
  const executions = overview?.executions ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ops-ok/35 bg-ops-ok/10 px-4 py-2.5 text-xs text-ops-ok">
        <span className="inline-flex items-center gap-2 font-medium">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          实盘与测试网跟单全链路记录永久留存，严禁跨版本丢弃，持续沉淀为后续 AI 自主进化资产。
        </span>
        {overview && (
          <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
            更新：{formatTimestamp(overview.observedAtMs)}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ops-border bg-ops-panel px-4 py-3 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { value: "", label: "全部网络" },
              { value: "testnet", label: "测试网（联调）" },
              { value: "mainnet", label: "正式主网" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value || "all"}
              type="button"
              onClick={() => onFilterChange({ ...filter, executionNetwork: opt.value })}
              className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                filter.executionNetwork === opt.value
                  ? "border-ops-teal/45 bg-ops-teal/15 text-ops-teal"
                  : "border-ops-border bg-ops-canvas text-terminal-muted hover:text-terminal-text"
              }`}
            >
              {opt.label}
            </button>
          ))}

          <select
            aria-label="按状态筛选"
            value={filter.statusFilter}
            onChange={(e) => onFilterChange({ ...filter, statusFilter: e.target.value })}
            className="ml-1 rounded-md border border-ops-border bg-ops-canvas px-2.5 py-1 text-xs text-terminal-text focus:border-ops-teal focus:outline-none"
          >
            <option value="">全部状态</option>
            <option value="active">订阅：运行中</option>
            <option value="paused">订阅：已暂停</option>
            <option value="stopped">订阅：已停止</option>
            <option value="circuit_broken">订阅：熔断暂停</option>
            <option value="FILLED">订单：已成交</option>
            <option value="PARTIAL">订单：部分成交</option>
            <option value="REJECTED">订单：已拒单</option>
            <option value="CANCELED">订单：已撤单</option>
          </select>
        </div>

        <label className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-terminal-muted" />
          <input
            type="text"
            value={filter.query}
            onChange={(e) => onFilterChange({ ...filter, query: e.target.value })}
            placeholder="搜索钱包地址或币种…"
            className="w-60 rounded-md border border-ops-border bg-ops-canvas py-1 pr-3 pl-8 text-xs text-terminal-text placeholder:text-terminal-muted focus:border-ops-teal focus:outline-none"
          />
        </label>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>全站跟单订阅</span>
            <Activity className="h-4 w-4 text-ops-teal" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
            {summary ? formatNumber(summary.activeSubscriptions) : "—"}
            <span className="ml-1.5 text-xs font-normal text-terminal-muted">
              活跃 / 累计 {summary ? formatNumber(summary.totalSubscriptions) : "—"}
            </span>
          </div>
          <div className="text-[11px] text-terminal-muted">
            含运行中、暂停与已停止历史记录
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>累计带单信号</span>
            <Radio className="h-4 w-4 text-ops-p2" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
            {summary ? formatNumber(summary.totalSignals) : "—"}
          </div>
          <div className="text-[11px] text-terminal-muted">已捕获的巨鲸与明灯操作信号</div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>下单指令流水</span>
            <ListOrdered className="h-4 w-4 text-ops-p1" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-terminal-text">
            {summary ? formatNumber(summary.filledOrders) : "—"}
            <span className="ml-1.5 text-xs font-normal text-terminal-muted">
              已成交 / 累计 {summary ? formatNumber(summary.totalOrders) : "—"}
            </span>
          </div>
          <div className="text-[11px] ops-tabular text-ops-p1">
            拒单或异常：{summary ? formatNumber(summary.failedOrRejectedOrders) : "—"} 笔
          </div>
        </div>

        <div className="rounded-lg border border-ops-border bg-ops-panel p-4 space-y-1.5">
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>真实成交回报</span>
            <CheckCircle2 className="h-4 w-4 text-ops-ok" />
          </div>
          <div className="font-mono text-2xl font-semibold ops-tabular text-ops-teal">
            {summary ? `${summary.totalVolumeUsdc}` : "—"}
            <span className="ml-1 text-xs font-normal text-terminal-muted">USDC</span>
          </div>
          <div className="text-[11px] ops-tabular text-terminal-muted">
            累计 {summary ? formatNumber(summary.totalExecutions) : "—"} 笔 · 服务费{" "}
            {summary ? `${summary.totalBuilderFeeUsdc}` : "0"} USDC
          </div>
        </div>
      </div>

      <Card
        title="全站跟单明细视图"
        action={
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-ops-border bg-ops-canvas p-0.5 text-xs">
            {(
              [
                { id: "subscriptions", label: `跟单订阅 (${subscriptions.length})` },
                { id: "signals", label: `带单信号 (${signals.length})` },
                { id: "orders", label: `跟单订单 (${orders.length})` },
                { id: "executions", label: `成交回报 (${executions.length})` },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                  tab === item.id
                    ? "bg-ops-teal/15 text-ops-teal"
                    : "text-terminal-muted hover:text-terminal-text"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        }
        className="border-ops-border bg-ops-panel"
      >
        {tab === "subscriptions" &&
          (subscriptions.length === 0 ? (
            <div className="py-10 text-center text-xs text-terminal-muted space-y-1">
              <ArrowRightLeft className="mx-auto h-6 w-6 text-terminal-muted/60" />
              <p>当前筛选下暂无跟单订阅记录。</p>
              <p className="text-[11px]">
                当用户在客户端发起真实或测试网跟单后，订阅配置与状态将实时留存并在此展示。
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs ops-tabular">
                <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">用户钱包</th>
                    <th className="py-2 pr-3 font-medium">跟随目标地址</th>
                    <th className="py-2 pr-3 font-medium">方向 / 网络</th>
                    <th className="py-2 pr-3 font-medium">模式与保证金</th>
                    <th className="py-2 pr-3 font-medium">杠杆 / 风格</th>
                    <th className="py-2 pr-3 font-medium">AI 辅助</th>
                    <th className="py-2 pr-3 font-medium">状态</th>
                    <th className="py-2 text-right font-medium">更新时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ops-border/60">
                  {subscriptions.map((s) => (
                    <tr key={s.id} className="hover:bg-ops-canvas/50">
                      <td className="py-2.5 pr-3 font-mono text-[11px]" title={s.userWallet}>
                        {s.userWallet ? shortenHash(s.userWallet, 6, 4) : shortenHash(s.copyAccountAddress, 6, 4)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px] text-ops-teal" title={s.whaleAddress}>
                        {shortenHash(s.whaleAddress, 6, 4)}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px]">
                        <span>{s.followDirection === "reverse" ? "反向（明灯）" : "正向（锦鲤）"}</span>
                        <span className="ml-1.5 text-terminal-muted">
                          {formatNetworkLabel(s.executionNetwork)}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 text-[11px]">
                        {formatCopyMode(s.copyMode)} ·{" "}
                        {s.copyMode === "proportional"
                          ? `${s.proportionalRatio} 倍`
                          : `${s.fixedMarginUsdc} USDC`}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px]">
                        {s.maxLeverage}x · {formatRiskPreference(s.riskPreference)}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px]">
                        {s.decisionEnabled ? (
                          <span className="text-ops-ok">已启用</span>
                        ) : (
                          <span className="text-terminal-muted">盲跟模式</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge
                          tone={subStatusTone(s.status)}
                          label={formatSubscriptionStatus(s.status)}
                        />
                      </td>
                      <td className="py-2.5 text-right font-mono text-[11px] text-terminal-muted">
                        {formatTimestamp(s.updatedAtMs)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

        {tab === "signals" &&
          (signals.length === 0 ? (
            <div className="py-10 text-center text-xs text-terminal-muted">
              当前筛选下暂无带单信号流水。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs ops-tabular">
                <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">信号时间</th>
                    <th className="py-2 pr-3 font-medium">来源目标地址</th>
                    <th className="py-2 pr-3 font-medium">币种</th>
                    <th className="py-2 pr-3 font-medium">动作与方向</th>
                    <th className="py-2 pr-3 font-medium text-right">信号价格 / 数量</th>
                    <th className="py-2 pr-3 font-medium">网络</th>
                    <th className="py-2 text-right font-medium">派发状态</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ops-border/60">
                  {signals.map((sig) => (
                    <tr key={sig.id} className="hover:bg-ops-canvas/50">
                      <td className="py-2.5 pr-3 font-mono text-[11px] text-terminal-muted">
                        {formatTimestamp(sig.signalTimeMs)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px]" title={sig.whaleAddress}>
                        {shortenHash(sig.whaleAddress, 6, 4)}
                      </td>
                      <td className="py-2.5 pr-3 font-semibold text-terminal-text">{sig.coin}</td>
                      <td className="py-2.5 pr-3 text-[11px]">
                        {formatSignalKind(sig.signalKind)} · {formatTradeSide(sig.side)}
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono text-[11px]">
                        {sig.whalePx} / {sig.whaleSz}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px] text-terminal-muted">
                        {formatNetworkLabel(sig.signalNetwork)}
                      </td>
                      <td className="py-2.5 text-right text-[11px]">
                        {formatDispatchStatus(sig.dispatchStatus)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

        {tab === "orders" &&
          (orders.length === 0 ? (
            <div className="py-10 text-center text-xs text-terminal-muted">
              当前筛选下暂无跟单下单记录。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs ops-tabular">
                <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">下单时间</th>
                    <th className="py-2 pr-3 font-medium">用户钱包</th>
                    <th className="py-2 pr-3 font-medium">币种 / 动作</th>
                    <th className="py-2 pr-3 font-medium text-right">限价 / 申请量</th>
                    <th className="py-2 pr-3 font-medium text-right">成交量 / 均价</th>
                    <th className="py-2 pr-3 font-medium">状态</th>
                    <th className="py-2 font-medium">说明或拒单原因</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ops-border/60">
                  {orders.map((o) => (
                    <tr key={o.id} className="hover:bg-ops-canvas/50">
                      <td className="py-2.5 pr-3 font-mono text-[11px] text-terminal-muted">
                        {formatTimestamp(o.createdAtMs)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px]" title={o.userWallet || o.accountAddr}>
                        {shortenHash(o.userWallet || o.accountAddr, 6, 4)}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px]">
                        <span className="font-semibold text-terminal-text">{o.coin}</span>{" "}
                        <span className="text-terminal-muted">
                          {formatSignalKind(o.leg)} · {o.side === "buy" ? "买入" : "卖出"}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono text-[11px]">
                        {o.limitPx} / {o.requestedSz}
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono text-[11px]">
                        {o.filledSz} / {o.avgFillPx || "—"}
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusBadge
                          tone={orderStatusTone(o.status)}
                          label={formatOrderStatus(o.status)}
                        />
                      </td>
                      <td className="py-2.5 text-[11px] text-terminal-muted max-w-[220px] truncate">
                        {formatOrderError(o.errorCode, o.errorMessage)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

        {tab === "executions" &&
          (executions.length === 0 ? (
            <div className="py-10 text-center text-xs text-terminal-muted">
              当前筛选下暂无真实成交回报记录。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs ops-tabular">
                <thead className="border-b border-ops-border text-[11px] text-terminal-muted">
                  <tr>
                    <th className="py-2 pr-3 font-medium">成交时间</th>
                    <th className="py-2 pr-3 font-medium">跟单账户</th>
                    <th className="py-2 pr-3 font-medium">币种 / 方向</th>
                    <th className="py-2 pr-3 font-medium text-right">成交价 / 数量</th>
                    <th className="py-2 pr-3 font-medium text-right">交易手续费</th>
                    <th className="py-2 pr-3 font-medium text-right">平台服务费</th>
                    <th className="py-2 text-right font-medium">网络</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ops-border/60">
                  {executions.map((e) => (
                    <tr key={e.id} className="hover:bg-ops-canvas/50">
                      <td className="py-2.5 pr-3 font-mono text-[11px] text-terminal-muted">
                        {formatTimestamp(e.executedAtMs)}
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px]" title={e.accountAddr}>
                        {shortenHash(e.accountAddr, 6, 4)}
                      </td>
                      <td className="py-2.5 pr-3 text-[11px]">
                        <span className="font-semibold text-terminal-text">{e.coin}</span>{" "}
                        <span className={e.side === "buy" ? "text-ops-ok" : "text-ops-p0"}>
                          {e.side === "buy" ? "买入" : "卖出"}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono text-[11px]">
                        {e.px} / {e.sz}
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono text-[11px] text-terminal-muted">
                        {e.feeUsdc} USDC
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono text-[11px] font-semibold text-ops-teal">
                        {e.builderFeeUsdc} USDC
                      </td>
                      <td className="py-2.5 text-right text-[11px] text-terminal-muted">
                        {formatNetworkLabel(e.executionNetwork)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
      </Card>
    </div>
  );
}
