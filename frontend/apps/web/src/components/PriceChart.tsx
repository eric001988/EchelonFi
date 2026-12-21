import { AreaSeries, ColorType, createChart } from "lightweight-charts";
import { useEffect, useRef } from "react";

export function PriceChart() {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const chart = createChart(container, {
      layout: {
        background: { type: ColorType.Solid, color: "#0f141b" },
        textColor: "#8b98a8",
      },
      grid: {
        vertLines: { color: "#1c2430" },
        horzLines: { color: "#1c2430" },
      },
      rightPriceScale: {
        borderColor: "#232c3b",
      },
      timeScale: {
        borderColor: "#232c3b",
      },
      height: 280,
    });

    const series = chart.addSeries(AreaSeries, {
      lineColor: "#2dd4bf",
      topColor: "rgba(45, 212, 191, 0.28)",
      bottomColor: "rgba(45, 212, 191, 0.02)",
      lineWidth: 2,
    });

    series.setData([]);

    const handleResize = () => {
      chart.applyOptions({ width: container.clientWidth });
    };
    window.addEventListener("resize", handleResize);
    handleResize();

    return () => {
      window.removeEventListener("resize", handleResize);
      chart.remove();
    };
  }, []);

  return (
    <div
      ref={containerRef}
      role="img"
      className="h-[280px] w-full overflow-hidden rounded border border-terminal-border bg-terminal-surface"
      aria-label="权益曲线图表容器"
    />
  );
}
