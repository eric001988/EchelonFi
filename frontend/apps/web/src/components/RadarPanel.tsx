import { Button, Card } from "@echelonfi/ui";
import {
  AlertCircle,
  BarChart3,
  CheckSquare,
  Filter,
  RefreshCw,
  Search,
  ShieldCheck,
  Square,
  Zap,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  filterEligibleTraders,
  formatDateTimeShort,
  formatPct,
  formatProfitFactor,
  formatSignedPct,
  shortenAddress,
  styleLabel,
} from "../lib/format.js";
import type { DataSourceMode, TraderStyle, WhaleCandidate } from "../types/terminal.js";

export interface RadarPanelProps {
  readonly rawWhales: readonly WhaleCandidate[];
  readonly selectedAddresses: readonly string[];
  readonly maxSelection?: number;
  readonly dataMode?: DataSourceMode;
  readonly observedAtMs?: number;
  readonly loading?: boolean;
  readonly errorMessage?: string | null;
  readonly onRefresh?: () => void;
  readonly onToggleSelect: (address: string) => void;
  readonly onClearSelection: () => void;
  readonly onSendToCopy: () => void;
  readonly onSendToBacktest: () => void;
}

type SortKey = "score" | "return" | "drawdown" | "winRate" | "trades7d";

const STYLE_BADGE_CLASS: Record<TraderStyle, string> = {
  aggressive: "border-[#f43f5e]/35 bg-[#f43f5e]/10 text-[#f43f5e]",
  balanced: "border-[#38bdf8]/35 bg-[#38bdf8]/10 text-[#38bdf8]",
  conservative: "border-[#10b981]/35 bg-[#10b981]/10 text-[#10b981]",
};

export function RadarPanel({
  rawWhales,
  selectedAddresses,
  maxSelection = 8,
  dataMode = "live",
  observedAtMs = 0,
  loading = false,
  errorMessage = null,
  onRefresh,
  onToggleSelect,
  onClearSelection,
  onSendToCopy,
  onSendToBacktest,
}: RadarPanelProps) {
  const [searchText, setSearchText] = useState("");
  const [styleFilter, setStyleFilter] = useState<TraderStyle | "all">("all");
  const [sortKey, setSortKey] = useState<SortKey>("score");

  const eligibleTraders = useMemo(() => filterEligibleTraders(rawWhales), [rawWhales]);
  const eliminatedCount = useMemo(
    () => rawWhales.filter((w) => w.status === "eliminated" || !w.antiCheatPassed).length,
    [rawWhales],
  );

  const visibleTraders = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    const filtered = eligibleTraders.filter((item) => {
      if (styleFilter !== "all" && item.style !== styleFilter) {
        return false;
      }
      if (!query) {
        return true;
      }
      return (
        item.address.toLowerCase().includes(query) ||
        item.activeCoins.some((coin) => coin.toLowerCase().includes(query))
      );
    });

    return [...filtered].sort((a, b) => {
      switch (sortKey) {
        case "return":
          return (b.returnRatio ?? -Infinity) - (a.returnRatio ?? -Infinity);
        case "drawdown":
          return (a.maxDrawdownRatio ?? Infinity) - (b.maxDrawdownRatio ?? Infinity);
        case "winRate":
          return (b.winRate ?? -Infinity) - (a.winRate ?? -Infinity);
        case "trades7d":
          return (b.trades7d ?? -Infinity) - (a.trades7d ?? -Infinity);
        default:
          return (b.copyabilityScore ?? -Infinity) - (a.copyabilityScore ?? -Infinity);
      }
    });
  }, [eligibleTraders, searchText, styleFilter, sortKey]);

  const atLimit = selectedAddresses.length >= maxSelection;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#1f2937] bg-[#11161f] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded border border-[#10b981]/30 bg-[#10b981]/10 px-2.5 py-1 font-medium text-[#10b981]">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />近 7 天交易 ≥ 20 笔
          </span>
          <span className="text-[#8b98a8]">
            已自动剔除反作弊淘汰异常账号
            {eliminatedCount > 0 ? `（隐藏 ${eliminatedCount} 个异常样本，零展示淘汰账户）` : ""}
          </span>
          {dataMode === "demo" ? (
            <span className="rounded border border-[#38bdf8]/40 bg-[#38bdf8]/10 px-2 py-0.5 text-[11px] text-[#38bdf8]">
              演示数据
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          {observedAtMs > 0 ? (
            <span className="font-mono text-[11px] tabular-nums text-[#8b98a8]">
              更新于 {formatDateTimeShort(observedAtMs)}
            </span>
          ) : null}
          {onRefresh ? (
            <Button
              variant="secondary"
              className="px-2.5 py-1 text-[11px]"
              disabled={loading}
              onClick={onRefresh}
            >
              <RefreshCw
                className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {loading ? "刷新中..." : "刷新榜单"}
            </Button>
          ) : null}
          <span className="h-3.5 w-px bg-[#1f2937]" aria-hidden="true" />
          <span className="font-mono tabular-nums text-[#8b98a8]">
            合格锦鲤 <strong className="text-[#e6edf3]">{eligibleTraders.length}</strong> 位
          </span>
          <span className="h-3.5 w-px bg-[#1f2937]" aria-hidden="true" />
          <span className="font-mono tabular-nums text-[#8b98a8]">
            已选{" "}
            <strong className="text-[#2dd4bf]">
              {selectedAddresses.length}/{maxSelection}
            </strong>
          </span>
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3.5 py-2 text-xs text-[#f43f5e]"
        >
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>榜单加载失败：{errorMessage}</span>
        </div>
      ) : null}

      <Card
        title="锦鲤池雷达"
        className="!bg-[#11161f] !border-[#1f2937]"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8b98a8]"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="筛选地址或币种..."
                className="w-44 rounded border border-[#1f2937] bg-[#0b0e14] py-1 pl-8 pr-2.5 text-xs text-[#e6edf3] placeholder-[#6b7280] outline-none focus:border-[#2dd4bf]"
              />
            </div>

            <div className="flex items-center gap-1 rounded border border-[#1f2937] bg-[#0b0e14] p-0.5 text-xs">
              {(
                [
                  ["all", "全部"],
                  ["aggressive", "激进"],
                  ["balanced", "均衡"],
                  ["conservative", "保守"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setStyleFilter(key)}
                  className={[
                    "rounded px-2 py-0.5 transition-colors cursor-pointer",
                    styleFilter === key
                      ? "bg-[#1c2635] text-[#2dd4bf]"
                      : "text-[#8b98a8] hover:text-[#e6edf3]",
                  ].join(" ")}
                >
                  {label}
                </button>
              ))}
            </div>

            <label className="inline-flex items-center gap-1.5 text-xs text-[#8b98a8]">
              <Filter className="h-3.5 w-3.5" aria-hidden="true" />
              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as SortKey)}
                className="rounded border border-[#1f2937] bg-[#0b0e14] px-2 py-1 text-xs text-[#e6edf3] outline-none focus:border-[#2dd4bf]"
              >
                <option value="score">按可跟单评分</option>
                <option value="return">按区间收益</option>
                <option value="drawdown">按最大回撤</option>
                <option value="winRate">按胜率</option>
                <option value="trades7d">按操作频率</option>
              </select>
            </label>
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[880px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#1f2937] text-[11px] font-medium text-[#8b98a8]">
                <th className="w-10 py-2.5 pl-2 pr-1">选择</th>
                <th className="py-2.5 px-2">锦鲤地址</th>
                <th className="py-2.5 px-2">评级</th>
                <th className="py-2.5 px-2">风格标签</th>
                <th className="py-2.5 px-2 text-right">操作频率 (近7天)</th>
                <th className="py-2.5 px-2 text-right">胜率 (样本量)</th>
                <th className="py-2.5 px-2 text-right">有限盈亏比</th>
                <th className="py-2.5 px-2 text-right">区间收益</th>
                <th className="py-2.5 px-2 text-right">最大回撤</th>
                <th className="py-2.5 px-2 text-right">综合评分</th>
                <th className="py-2.5 pl-2 pr-2">活跃币种</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1f2937]/70">
              {loading && visibleTraders.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-10 text-center text-[#8b98a8]">
                    正在从后端网关拉取最新锦鲤榜单...
                  </td>
                </tr>
              ) : visibleTraders.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-10 text-center text-[#8b98a8]">
                    {errorMessage
                      ? "榜单接口异常，暂无法展示数据，请点击右上角「刷新榜单」重试。"
                      : "当前后端暂未返回活跃合格锦鲤数据。"}
                  </td>
                </tr>
              ) : (
                visibleTraders.map((trader) => {
                  const selected = selectedAddresses.includes(trader.address);
                  const disabled = !selected && atLimit;
                  const pfText = formatProfitFactor(trader.profitFactor);
                  return (
                    <tr
                      key={trader.address}
                      data-testid="radar-trader-row"
                      className={[
                        "transition-colors hover:bg-[#171e2b]",
                        selected ? "bg-[#2dd4bf]/[0.05]" : "",
                      ].join(" ")}
                    >
                      <td className="py-2.5 pl-2 pr-1">
                        <button
                          type="button"
                          onClick={() => onToggleSelect(trader.address)}
                          disabled={disabled}
                          aria-label={`选择锦鲤 ${shortenAddress(trader.address)}`}
                          aria-pressed={selected}
                          className="inline-flex items-center justify-center text-[#8b98a8] hover:text-[#2dd4bf] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                        >
                          {selected ? (
                            <CheckSquare className="h-4 w-4 text-[#2dd4bf]" />
                          ) : (
                            <Square className="h-4 w-4" />
                          )}
                        </button>
                      </td>
                      <td className="py-2.5 px-2 font-mono text-[#e6edf3]">
                        <span className="inline-flex items-center gap-1.5">
                          <span>{shortenAddress(trader.address)}</span>
                          {trader.isMaskedAddress ? (
                            <span
                              title="未登录公开视图仅返回脱敏地址，登录钱包后可解锁完整地址与实盘跟单"
                              className="rounded border border-[#2f3d52] bg-[#0b0e14] px-1 py-0 text-[10px] text-[#8b98a8]"
                            >
                              脱敏
                            </span>
                          ) : null}
                        </span>
                      </td>
                      <td className="py-2.5 px-2">
                        <span className="inline-flex h-5 w-5 items-center justify-center rounded border border-[#2f3d52] bg-[#0b0e14] font-mono text-[11px] font-semibold text-[#e6edf3]">
                          {trader.tier}
                        </span>
                      </td>
                      <td className="py-2.5 px-2">
                        <span
                          className={`inline-flex rounded border px-2 py-0.5 text-[11px] ${STYLE_BADGE_CLASS[trader.style]}`}
                        >
                          {styleLabel(trader.style)}
                        </span>
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#e6edf3]">
                        {trader.trades7d !== null ? (
                          <>
                            {trader.trades7d} 笔
                            {trader.tradesPerDay !== null ? (
                              <span className="ml-1 text-[10px] text-[#8b98a8]">
                                ({trader.tradesPerDay}/天)
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <span className="text-[#8b98a8]">--</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#e6edf3]">
                        {trader.winRate !== null ? (
                          <>
                            {formatPct(trader.winRate, true, 1)}
                            {trader.sampleTrades !== null ? (
                              <span className="ml-1 text-[10px] text-[#8b98a8]">
                                ({trader.sampleTrades})
                              </span>
                            ) : null}
                          </>
                        ) : trader.sampleTrades !== null ? (
                          <span className="text-[#8b98a8]">-- ({trader.sampleTrades})</span>
                        ) : (
                          <span className="text-[#8b98a8]">--</span>
                        )}
                      </td>
                      <td
                        className="py-2.5 px-2 text-right font-mono tabular-nums text-[#e6edf3]"
                        data-testid="radar-profit-factor"
                      >
                        {pfText}
                      </td>
                      <td
                        className={[
                          "py-2.5 px-2 text-right font-mono tabular-nums font-medium",
                          trader.returnRatio === null
                            ? "text-[#8b98a8]"
                            : trader.returnRatio >= 0
                              ? "text-[#10b981]"
                              : "text-[#f43f5e]",
                        ].join(" ")}
                      >
                        {formatSignedPct(trader.returnRatio, true, 1)}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums text-[#f59e0b]">
                        {trader.maxDrawdownRatio === null
                          ? "--"
                          : `-${formatPct(trader.maxDrawdownRatio, true, 1)}`}
                      </td>
                      <td className="py-2.5 px-2 text-right font-mono tabular-nums font-semibold text-[#2dd4bf]">
                        {trader.copyabilityScore === null
                          ? "--"
                          : trader.copyabilityScore.toFixed(1)}
                      </td>
                      <td className="py-2.5 pl-2 pr-2">
                        {trader.activeCoins.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {trader.activeCoins.map((coin) => (
                              <span
                                key={coin}
                                className="rounded border border-[#1f2937] bg-[#0b0e14] px-1.5 py-0.5 font-mono text-[10px] text-[#8b98a8]"
                              >
                                {coin}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[#8b98a8]">--</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* 多选操作栏 */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded border border-[#1f2937] bg-[#0b0e14] px-3.5 py-2.5">
          <div className="text-xs text-[#8b98a8]">
            {selectedAddresses.length > 0 ? (
              <span>
                已勾选{" "}
                <strong className="font-mono text-[#2dd4bf]">{selectedAddresses.length}</strong>{" "}
                位锦鲤（上限 {maxSelection} 位），可一键加入智能跟单或组合历史回测。
              </span>
            ) : (
              <span>勾选最多 {maxSelection} 位活跃锦鲤，一键推送至跟单控制台或组合回测看板。</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectedAddresses.length > 0 ? (
              <Button variant="ghost" className="text-xs px-2.5 py-1.5" onClick={onClearSelection}>
                清空选择
              </Button>
            ) : null}
            <Button
              variant="secondary"
              className="text-xs px-3 py-1.5"
              disabled={selectedAddresses.length === 0}
              onClick={onSendToBacktest}
            >
              <BarChart3 className="h-3.5 w-3.5 text-[#38bdf8]" aria-hidden="true" />
              加入历史回测
            </Button>
            <Button
              variant="primary"
              className="text-xs px-3 py-1.5"
              disabled={selectedAddresses.length === 0}
              onClick={onSendToCopy}
            >
              <Zap className="h-3.5 w-3.5" aria-hidden="true" />
              加入智能跟单
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
