package lifecycle

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestFiveStateTransitionsAndDrainProbes(t *testing.T) {
	ctrl := NewController("test-svc")
	mux := http.NewServeMux()
	ctrl.RegisterProbes(mux)

	check := func(path string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("state=%s GET %s status=%d, want %d", ctrl.State(), path, rec.Code, want)
		}
	}

	// Starting: 存活 200，未就绪 503。
	check("/livez", http.StatusOK)
	check("/readyz", http.StatusServiceUnavailable)

	// 非法回退拒绝。
	if err := ctrl.Transition(StateRunning); err == nil {
		t.Fatalf("expected Starting -> Running to fail")
	}

	if err := ctrl.Transition(StateReady); err != nil {
		t.Fatalf("Starting -> Ready failed: %v", err)
	}
	check("/livez", http.StatusOK)
	check("/readyz", http.StatusOK)

	if err := ctrl.Transition(StateRunning); err != nil {
		t.Fatalf("Ready -> Running failed: %v", err)
	}
	check("/livez", http.StatusOK)
	check("/readyz", http.StatusOK)

	// Draining: /livez 必须保持 200，/readyz 立即 503。
	if err := ctrl.Transition(StateDraining); err != nil {
		t.Fatalf("Running -> Draining failed: %v", err)
	}
	check("/livez", http.StatusOK)
	check("/readyz", http.StatusServiceUnavailable)

	if err := ctrl.Transition(StateExited); err != nil {
		t.Fatalf("Draining -> Exited failed: %v", err)
	}
	check("/livez", http.StatusServiceUnavailable)
	check("/readyz", http.StatusServiceUnavailable)

	// Exited 不可逆。
	if err := ctrl.Transition(StateRunning); err == nil {
		t.Fatalf("expected Exited -> Running to fail")
	}
}

func TestRunWithContextGracefulShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{})
	drained := make(chan struct{})

	errCh := make(chan error, 1)
	go func() {
		errCh <- RunWithContext(ctx, Options{
			Service:      "drain-test",
			Addr:         "127.0.0.1:0",
			DrainTimeout: 2 * time.Second,
			OnStart: func(_ context.Context) error {
				close(started)
				return nil
			},
			OnDrain: func(_ context.Context) error {
				close(drained)
				return nil
			},
		})
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatalf("service did not start in time")
	}

	cancel()

	select {
	case <-drained:
	case <-time.After(2 * time.Second):
		t.Fatalf("service did not run OnDrain in time")
	}

	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("RunWithContext returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("RunWithContext did not exit in time")
	}
}
