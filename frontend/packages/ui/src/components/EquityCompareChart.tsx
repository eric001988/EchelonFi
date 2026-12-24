import {
  ColorType,
  CrosshairMode,
  createChart,
  type IChartApi,
  type ISeriesApi,
  LineSeries,
  LineStyle,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { useEffect, useRef } from "react";

export interface EquityPoint {
  readonly time: number | string;
  readonly value: number;
}

export interface EquityCompareChartProps {
  /** 无模型盲跟权益曲线 */
  readonly baseline: readonly EquityPoint[];
  /** 带快速决策模型权益曲线 */
  readonly modelAssisted: readonly EquityPoint[];
  /** 基准线图例文案 */
  readonly baselineLabel?: string;
  /** 模型线图例文案 */
  readonly modelLabel?: string;
  /** 高度（像素），默认 280 */
  readonly height?: number;
  /** 空数据占位提示 */
  readonly emptyText?: string;
  readonly className?: string;
}

function toChartTime(value: number | string): Time {
  return (typeof value === "number" ? Math.floor(value) : value) as UTCTimestamp;
}

function sortPoints(points: readonly EquityPoint[]) {
  const sorted = [...points]
    .sort((a, b) => {
      const av = typeof a.time === "number" ? a.time : Date.parse(a.time);
      const bv = typeof b.time === "number" ? b.time : Date.parse(b.time);
      return av - bv;
    })
    .map((p) => ({
      time: toChartTime(p.time),
      value: p.value,
    }));

  // lightweight-charts 要求时间严格升序且唯一，同时间戳保留最后一条。
  const deduped = new Map<string, (typeof sorted)[number]>();
  for (const pt of sorted) {
    deduped.set(String(pt.time), pt);
  }
  return Array.from(deduped.values());
}

/**
 * 计算两条权益曲线末值之间的 Alpha 差值（百分比或绝对值）。
 */
export function computeEquitySpread(
  baseline: readonly EquityPoint[],
  modelAssisted: readonly EquityPoint[],
): {
  baselineEnd: number | null;
  modelEnd: number | null;
  diff: number | null;
  diffPct: number | null;
} {
  const bLast = baseline.at(-1)?.value;
  const mLast = modelAssisted.at(-1)?.value;
  if (
    bLast === undefined ||
    mLast === undefined ||
    !Number.isFinite(bLast) ||
    !Number.isFinite(mLast)
  ) {
    return {
      baselineEnd: bLast !== undefined && Number.isFinite(bLast) ? bLast : null,
      modelEnd: mLast !== undefined && Number.isFinite(mLast) ? mLast : null,
      diff: null,
      diffPct: null,
    };
  }
  const diff = mLast - bLast;
  const diffPct = bLast !== 0 ? (diff / Math.abs(bLast)) * 100 : null;
  return { baselineEnd: bLast, modelEnd: mLast, diff, diffPct };
}

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "--";
  }
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function EquityCompareChart({
  baseline,
  modelAssisted,
  baselineLabel = "无模型盲跟",
  modelLabel = "带快速决策模型",
  height = 280,
  emptyText = "暂无权益对比数据，启动回测后实时绘制",
  className = "",
}: EquityCompareChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const baselineSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const modelSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);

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

    const baselineSeries = chart.addSeries(LineSeries, {
      color: "#8b98a8",
      lineWidth: 2,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
    });

    const modelSeries = chart.addSeries(LineSeries, {
      color: "#2dd4bf",
      lineWidth: 2,
      priceLineVisible: false,
    });

    chartRef.current = chart;
    baselineSeriesRef.current = baselineSeries;
    modelSeriesRef.current = modelSeries;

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
      chart.remove();
      chartRef.current = null;
      baselineSeriesRef.current = null;
      modelSeriesRef.current = null;
    };
  }, [height]);

  useEffect(() => {
    const bSeries = baselineSeriesRef.current;
    const mSeries = modelSeriesRef.current;
    if (!bSeries || !mSeries) {
      return;
    }

    const sortedB = sortPoints(baseline);
    const sortedM = sortPoints(modelAssisted);
    bSeries.setData(sortedB);
    mSeries.setData(sortedM);
    if (sortedB.length > 0 || sortedM.length > 0) {
      chartRef.current?.timeScale().fitContent();
    }
  }, [baseline, modelAssisted]);

  const spread = computeEquitySpread(baseline, modelAssisted);
  const hasData = baseline.length > 0 || modelAssisted.length > 0;
  const alphaClass =
    spread.diff === null
      ? "text-terminal-muted"
      : spread.diff >= 0
        ? "text-terminal-up"
        : "text-terminal-down";

  return (
    <div
      className={`overflow-hidden rounded-lg border border-terminal-border bg-terminal-surface ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-terminal-border px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-4">
          <span className="inline-flex items-center gap-1.5 text-terminal-muted">
            <span
              className="h-0.5 w-4 border-t-2 border-dashed border-terminal-muted"
              aria-hidden="true"
            />
            <span>{baselineLabel}</span>
            <span className="font-mono text-terminal-text tabular-nums">
              {formatUsd(spread.baselineEnd)}
            </span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-terminal-accent">
            <span className="h-0.5 w-4 rounded bg-terminal-accent" aria-hidden="true" />
            <span>{modelLabel}</span>
            <span className="font-mono text-terminal-text tabular-nums">
              {formatUsd(spread.modelEnd)}
            </span>
          </span>
        </div>

        <div className="flex items-center gap-1.5 font-mono tabular-nums">
          <span className="text-terminal-muted">权益终值差（相对盲跟）</span>
          <span className={`font-semibold ${alphaClass}`}>
            {spread.diff === null
              ? "--"
              : `${spread.diff >= 0 ? "+" : ""}${formatUsd(spread.diff)}${
                  spread.diffPct !== null
                    ? ` (${spread.diffPct >= 0 ? "+" : ""}${spread.diffPct.toFixed(2)}%)`
                    : ""
                }`}
          </span>
        </div>
      </div>

      <div className="relative w-full" style={{ height }}>
        <div
          ref={containerRef}
          role="img"
          aria-label="无模型盲跟与带快速决策模型双线权益对比图"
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
