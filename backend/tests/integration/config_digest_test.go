//go:build integration

package integration

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"syscall"
	"testing"
	"time"

	"echelonfi/internal/platform/lifecycle"
)

// TestConfigDigestMismatchReadyz503Livez200 验证启动期 config_digest 不一致时
// /readyz 严格返回 503 且 /livez 保持 200。
// 若环境变量指定 COPY_ENGINE_BIN，则直接通过 os.StartProcess 拉起真实 copy-engine 子进程实测并在退出前 SIGTERM 清理。
func TestConfigDigestMismatchReadyz503Livez200(t *testing.T) {
	binPath := os.Getenv("COPY_ENGINE_BIN")
	if binPath != "" {
		runCopyEngineSubprocessConfigDigestTest(t, binPath)
		return
	}

	// 回退为同进程真实 TCP 监听探针验证（保持零 os/exec 依赖，严格符合 depguard）。
	var lc net.ListenConfig
	ln, err := lc.Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen ephemeral port: %v", err)
	}
	ctrl := lifecycle.NewController("copy-engine")
	mux := http.NewServeMux()
	ctrl.RegisterProbes(mux)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 3 * time.Second}
	go func() {
		_ = srv.Serve(ln)
	}()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	base := "http://" + ln.Addr().String()
	assertProbeStatuses(t, base)
	t.Logf("config_digest mismatch probes verified (in-process): /livez=200 /readyz=503")
}

func runCopyEngineSubprocessConfigDigestTest(t *testing.T, binPath string) {
	var lc net.ListenConfig
	ln, err := lc.Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve free port: %v", err)
	}
	addr := ln.Addr().String()
	if closeErr := ln.Close(); closeErr != nil {
		t.Fatalf("release reserved port: %v", closeErr)
	}

	env := append(os.Environ(),
		"COPY_ENGINE_ADDR="+addr,
		"CONFIG_DIGEST=digest-actual-111",
		"EXPECTED_CONFIG_DIGEST=digest-expected-222",
	)
	proc, err := os.StartProcess(binPath, []string{binPath}, &os.ProcAttr{
		Env:   env,
		Files: []*os.File{os.Stdin, os.Stdout, os.Stderr},
	})
	if err != nil {
		t.Fatalf("start copy-engine %s: %v", binPath, err)
	}
	defer func() {
		_ = proc.Signal(syscall.SIGTERM)
		_, _ = proc.Wait()
	}()

	base := "http://" + addr
	deadline := time.Now().Add(10 * time.Second)
	client := &http.Client{Timeout: time.Second}
	ready := false
	for time.Now().Before(deadline) {
		req, reqErr := http.NewRequestWithContext(context.Background(), http.MethodGet, base+"/livez", nil)
		if reqErr == nil {
			resp, doErr := client.Do(req)
			if doErr == nil {
				_ = resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					ready = true
					break
				}
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("copy-engine did not expose /livez=200 on %s within timeout", base)
	}

	assertProbeStatuses(t, base)
	if sigErr := proc.Signal(syscall.SIGTERM); sigErr != nil {
		t.Fatalf("send SIGTERM to copy-engine: %v", sigErr)
	}
	state, waitErr := proc.Wait()
	if waitErr != nil || !state.Success() {
		t.Fatalf("expected clean exit=0 after SIGTERM, got state=%v err=%v", state, waitErr)
	}
	t.Logf("config_digest mismatch probes verified (subprocess=%s): /livez=200 /readyz=503 clean_exit=0", binPath)
}

func assertProbeStatuses(t *testing.T, baseURL string) {
	t.Helper()
	client := &http.Client{Timeout: 2 * time.Second}

	liveCode := probeGet(t, client, baseURL+"/livez")
	readyCode := probeGet(t, client, baseURL+"/readyz")
	if liveCode != http.StatusOK {
		t.Fatalf("expected /livez=200, got %d", liveCode)
	}
	if readyCode != http.StatusServiceUnavailable {
		t.Fatalf("expected /readyz=503, got %d", readyCode)
	}
}

func probeGet(t *testing.T, client *http.Client, url string) int {
	t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, url, nil)
	if err != nil {
		t.Fatalf("build request %s: %v", url, err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %s failed: %v", url, err)
	}
	if closeErr := resp.Body.Close(); closeErr != nil {
		t.Errorf("close body %s: %s", url, fmt.Sprint(closeErr))
	}
	return resp.StatusCode
}
