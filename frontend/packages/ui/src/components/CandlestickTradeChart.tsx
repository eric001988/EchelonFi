import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { type ReactNode, useEffect, useRef } from "react";

export interface CandlestickBar {
  /** 秒级 UTC 时间戳（推荐）或日期字符串 `YYYY-MM-DD` */
  readonly time: number | string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export type TradeMarkerSide = "buy" | "sell" | "close_long" | "close_short";

export interface TradeMarkerPoint {
  readonly time: number | string;
  readonly side: TradeMarkerSide;
  readonly text?: string;
}

export interface CandlestickTradeChartProps {
  readonly bars: readonly CandlestickBar[];
  readonly markers?: readonly TradeMarkerPoint[];
  /** 图表高度（像素），默认 340 */
  readonly height?: number;
  /** 左上角标题（如 `BTC-PERP · 15m`） */
  readonly title?: ReactNode;
  /** 右上角附加操作槽位 */
  readonly extra?: ReactNode;
  /** 空数据占位提示 */
  readonly emptyText?: string;
  readonly className?: string;
}

function toChartTime(value: number | string): Time {
  return (typeof value === "number" ? Math.floor(value) : value) as UTCTimestamp;
}

/**
 * 将业务买卖点转换为 `lightweight-charts` v5 `SeriesMarker` 列表，并按时间升序排列。
 */
export function buildTradeSeriesMarkers(
  markers: readonly TradeMarkerPoint[],
): SeriesMarker<Time>[] {
  const sorted = [...markers].sort((a, b) => {
    const av = typeof a.time === "number" ? a.time : Date.parse(a.time);
    const bv = typeof b.time === "number" ? b.time : Date.parse(b.time);
    return av - bv;
  });

  return sorted.map((m) => {
    const isBuy = m.side === "buy" || m.side === "close_short";
    return {
      time: toChartTime(m.time),
      position: isBuy ? "belowBar" : "aboveBar",
      shape: isBuy ? "arrowUp" : "arrowDown",
      color: isBuy ? "#10b981" : "#f43f5e",
      text: m.text ?? (isBuy ? "买入" : "卖出"),
    };
  });
}

export function CandlestickTradeChart({
  bars,
  markers = [],
  height = 340,
  title,
  extra,
  emptyText = "暂无 K 线数据",
  className = "",
}: CandlestickTradeChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const chart = createChart(container, {
      layout: {
        background: { type: ColorType.Solid, color: "#11161f" },
        textColor: "#8b98a8",
        fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "#1a2230" },
        horzLines: { color: "#1a2230" },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: "#324055", labelBackgroundColor: "#1b2433" },
        horzLine: { color: "#324055", labelBackgroundColor: "#1b2433" },
      },
      rightPriceScale: {
        borderColor: "#1f2937",
      },
      timeScale: {
        borderColor: "#1f2937",
        timeVisible: true,
        secondsVisible: false,
      },
      height,
      width: Math.max(container.clientWidth, 1),
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#10b981",
      downColor: "#f43f5e",
      borderUpColor: "#10b981",
      borderDownColor: "#f43f5e",
      wickUpColor: "#10b981",
      wickDownColor: "#f43f5e",
    });

    const plugin = createSeriesMarkers(candleSeries, []);
    chartRef.current = chart;
    seriesRef.current = candleSeries;
    markersPluginRef.current = plugin;

    const resize = () => {
      if (container.clientWidth > 0) {
        chart.applyOptions({ width: container.clientWidth });
      }
    };

    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => resize()) : null;
    observer?.observe(container);
    window.addEventListener("resize", resize);
    resize();

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", resize);
      plugin.detach();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      markersPluginRef.current = null;
    };
  }, [height]);

  useEffect(() => {
    const series = seriesRef.current;
    const plugin = markersPluginRef.current;
    if (!series || !plugin) {
      return;
    }

    const sortedBars = [...bars]
      .sort((a, b) => {
        const av = typeof a.time === "number" ? a.time : Date.parse(a.time);
        const bv = typeof b.time === "number" ? b.time : Date.parse(b.time);
        return av - bv;
      })
      .map((bar) => ({
        time: toChartTime(bar.time),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
      }));

    // lightweight-charts 要求时间严格升序且唯一，同时间戳保留最后一条。
    const dedupedByTime = new Map<string, (typeof sortedBars)[number]>();
    for (const bar of sortedBars) {
      dedupedByTime.set(String(bar.time), bar);
    }
    const formattedBars = Array.from(dedupedByTime.values());

    series.setData(formattedBars);
    plugin.setMarkers(buildTradeSeriesMarkers(markers));
    if (formattedBars.length > 0) {
      chartRef.current?.timeScale().fitContent();
    }
  }, [bars, markers]);

  const hasData = bars.length > 0;

  return (
    <div
      className={`overflow-hidden rounded-lg border border-terminal-border bg-terminal-surface ${className}`.trim()}
    >
      {title || extra ? (
        <div className="flex items-center justify-between gap-3 border-b border-terminal-border px-4 py-2.5">
          <div className="flex items-center gap-3 text-xs font-medium text-terminal-text">
            {title}
          </div>
          <div className="flex items-center gap-3 text-xs text-terminal-muted">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-terminal-up" aria-hidden="true" />
              买入
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-terminal-down" aria-hidden="true" />
              卖出
            </span>
            {extra}
          </div>
        </div>
      ) : null}

      <div className="relative w-full" style={{ height }}>
        <div
          ref={containerRef}
          role="img"
          aria-label="K 线与买卖点标记图表"
          className="h-full w-full"
        />
        {!hasData ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-terminal-surface/85 text-xs text-terminal-muted">
            {emptyText}
          </div>
        ) : null}
      </div>
    </div>
  );
}
