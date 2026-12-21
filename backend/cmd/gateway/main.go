package main

import (
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"time"

	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
)

func main() {
	const service = "gateway"
	cfg, err := config.LoadServiceConfig(service, config.DefaultGatewayPort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	internalAddr := config.String("GATEWAY_INTERNAL_ADDR", fmt.Sprintf("127.0.0.1:%d", config.DefaultGatewayInternalPort))
	metricsAddr := config.String("GATEWAY_METRICS_ADDR", fmt.Sprintf("127.0.0.1:%d", config.DefaultGatewayMetricsPort))

	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	mux := http.NewServeMux()
	internalMux := http.NewServeMux()
	internalMux.HandleFunc("GET /internal/ping", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	metricsMux := http.NewServeMux()
	metricsMux.Handle("GET /metrics", reg.Handler())

	runErr := lifecycle.Run(lifecycle.Options{
		Service:      service,
		Addr:         cfg.Addr,
		DrainTimeout: cfg.DrainTimeout,
		Logger:       logger,
		Mux:          mux,
		ExtraServers: []*http.Server{
			{Addr: internalAddr, Handler: internalMux, ReadHeaderTimeout: 5 * time.Second},
			{Addr: metricsAddr, Handler: metricsMux, ReadHeaderTimeout: 5 * time.Second},
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}
