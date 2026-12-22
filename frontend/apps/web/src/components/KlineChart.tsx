import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
} from "lightweight-charts";
import { useEffect, useRef } from "react";
import type { KlineCandle, TradeMarkerPoint } from "../types/terminal.js";

export interface KlineChartProps {
  readonly candles: readonly KlineCandle[];
  readonly markers: readonly TradeMarkerPoint[];
  readonly height?: number;
}

export function KlineChart({ candles, markers, height = 340 }: KlineChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick", Time> | null>(null);
  const markerApiRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const chart = createChart(container, {
      layout: {
        background: { type: ColorType.Solid, color: "#0b0e14" },
        textColor: "#8b98a8",
        fontFamily: "JetBrains Mono, ui-monospace, monospace",
      },
      grid: {
        vertLines: { color: "#17202e" },
        horzLines: { color: "#17202e" },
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
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: "#10b981",
      downColor: "#f43f5e",
      borderUpColor: "#10b981",
      borderDownColor: "#f43f5e",
      wickUpColor: "#10b981",
      wickDownColor: "#f43f5e",
    });

    const markerApi = createSeriesMarkers(candleSeries, []);
    seriesRef.current = candleSeries;
    markerApiRef.current = markerApi;

    const handleResize = () => {
      if (container.clientWidth > 0) {
        chart.applyOptions({ width: container.clientWidth });
      }
    };
    window.addEventListener("resize", handleResize);
    handleResize();

    return () => {
      window.removeEventListener("resize", handleResize);
      markerApiRef.current = null;
      seriesRef.current = null;
      chart.remove();
    };
  }, [height]);

  useEffect(() => {
    const series = seriesRef.current;
    if (!series) {
      return;
    }
    const sorted = [...candles].sort((a, b) => a.time - b.time);
    const deduped = new Map<number, (typeof sorted)[number]>();
    for (const c of sorted) {
      deduped.set(Math.floor(c.time), c);
    }
    const data = Array.from(deduped.values()).map((c) => ({
      time: Math.floor(c.time) as Time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    series.setData(data);
  }, [candles]);

  useEffect(() => {
    const markerApi = markerApiRef.current;
    if (!markerApi) {
      return;
    }
    const sorted: SeriesMarker<Time>[] = [...markers]
      .sort((a, b) => a.time - b.time)
      .map((m) => ({
        time: m.time as Time,
        position: m.side === "BUY" ? "belowBar" : "aboveBar",
        color: m.skipped ? "#f59e0b" : m.side === "BUY" ? "#10b981" : "#f43f5e",
        shape: m.skipped ? "circle" : m.side === "BUY" ? "arrowUp" : "arrowDown",
        text: m.label,
      }));
    markerApi.setMarkers(sorted);
  }, [markers]);

  return (
    <div
      ref={containerRef}
      role="img"
      aria-label="K 线与回测买卖点标记图"
      className="w-full overflow-hidden rounded border border-[#1f2937] bg-[#0b0e14]"
      style={{ height }}
    />
  );
}
