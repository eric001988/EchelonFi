package main

import (
	"context"
	"net/http"
	"testing"
	"time"

	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/backtest-service/internal/backtest"
)

func TestBacktestServiceProbesAndGracefulDrain(t *testing.T) {
	if config.DefaultBacktestServicePort != 4207 {
		t.Fatalf("expected default backtest port 4207, got %d", config.DefaultBacktestServicePort)
	}
	logger := logging.NewLogger("backtest-service-test", "error")
	reg := metrics.NewRegistry("backtest-service-test")
	mux, err := buildMux(reg, nil, nil, time.Now)
	if err != nil {
		t.Fatalf("buildMux failed: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		errCh <- lifecycle.RunWithContext(ctx, lifecycle.Options{
			Service:      "backtest-service",
			Addr:         "127.0.0.1:14207",
			DrainTimeout: 5 * time.Second,
			Logger:       logger,
			Mux:          mux,
			OnStart: func(wCtx context.Context) error {
				go func() {
					_ = backtest.RunService(wCtx, nil, logger)
				}()
				return nil
			},
		})
	}()

	var ready bool
	for range 40 {
		resp, gErr := http.Get("http://127.0.0.1:14207/readyz")
		if gErr == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !ready {
		cancel()
		t.Fatalf("service did not become ready")
	}

	cancel()
	if runErr := <-errCh; runErr != nil {
		t.Fatalf("graceful drain failed: %v", runErr)
	}
}
