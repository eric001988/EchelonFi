package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/account-vault/internal/vault"
)

func main() {
	const service = "account-vault"
	cfg, err := config.LoadServiceConfig(service, config.DefaultAccountVaultPort, 40*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)

	// 非生产环境缺少独立密钥材料时生成临时随机密钥并记录告警；
	// 若用户已显式配置 AGENT_KEK 与 VAULT_MASTER_KEK，仍交由 vaultcore 强检二者不等。
	if err = ensureDevSecretsIfMissing(logger); err != nil {
		logger.Error("account-vault dev secret initialization failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	pgCfg := pg.LoadConfigFromEnv()
	initCtx, cancelInit := context.WithTimeout(context.Background(), 10*time.Second)
	store, err := pg.Open(initCtx, pgCfg)
	cancelInit()
	if err != nil {
		logger.Error("account-vault failed to connect postgres", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer store.Close()

	repo, err := vault.NewPGRepository(store)
	if err != nil {
		logger.Error("account-vault failed to init pg repository", slog.String("error", err.Error()))
		os.Exit(1)
	}

	rt, err := vault.BuildRuntimeFromEnv(logger, repo)
	if err != nil {
		logger.Error("account-vault startup security check failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer rt.Clear()
	syncCtx, cancelSync := context.WithTimeout(context.Background(), 5*time.Second)
	if sErr := rt.Service.SyncAdminWallets(syncCtx); sErr != nil {
		logger.Error("account-vault failed to sync declarative ADMIN_WALLETS", slog.String("error", sErr.Error()))
		cancelSync()
		os.Exit(1)
	}
	cancelSync()

	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)
	reg.Gauge("account_vault_renew_interval_sec", "Agent 自动续签巡检周期秒数").Set(int64(vault.DefaultRenewScanInterval.Seconds()))
	hbCtx, hbCancel := context.WithCancel(context.Background())
	defer hbCancel()
	valkey.StartHeartbeatLoop(hbCtx, service, "agent_renewer", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "180d Agent 到期巡检与非托管会话签发"}
	})

	ctrl := lifecycle.NewController(service)
	mux := http.NewServeMux()
	// /metrics 与 /livez /readyz /health 探针保留免 HMAC；仅 ConnectRPC 路由套用 HMAC 鉴权。
	ctrl.RegisterProbes(mux)
	mux.Handle("GET /metrics", reg.Handler())
	rpcPath, err := vault.MountRoutes(mux, rt.Service, rt.HMACSecret(), time.Now)
	if err != nil {
		logger.Error("failed to mount vault internal rpc routes", slog.String("error", err.Error()))
		os.Exit(1)
	}
	logger.Info("mounted vault internal rpc handler", slog.String("path", rpcPath))

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var lc net.ListenConfig
	ln, err := lc.Listen(ctx, "tcp", cfg.Addr)
	if err != nil {
		logger.Error("listen failed", slog.String("addr", cfg.Addr), slog.String("error", err.Error()))
		os.Exit(1)
	}
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		if serveErr := srv.Serve(ln); serveErr != nil && serveErr != http.ErrServerClosed {
			errCh <- fmt.Errorf("main http serve: %w", serveErr)
		}
	}()

	workCtx, cancelWork := context.WithCancel(ctx)
	defer cancelWork()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if sErr := rt.Renewer.Run(workCtx); sErr != nil {
			logger.Error("agent renewer stopped with error", slog.String("error", sErr.Error()))
		}
	}()

	// 纯非托管模式：仅需 Hyperliquid 链上 extraAgents 只读校验器就绪即进入 Ready/Running。
	if rt.Service.HasChainDependencies() {
		if trErr := ctrl.Transition(lifecycle.StateReady); trErr == nil {
			_ = ctrl.Transition(lifecycle.StateRunning) //nolint:errcheck // 正常启动态推进
		}
	} else {
		logger.Warn("account-vault missing chain agent reader; holding /readyz=503 (/livez=200)")
	}
	logger.Info("service running", slog.String("addr", ln.Addr().String()), slog.String("state", ctrl.State().String()))

	var runErr error
	select {
	case <-ctx.Done():
		logger.Info("shutdown signal received, entering draining")
	case runErr = <-errCh:
		logger.Error("http server exited unexpectedly", slog.String("error", runErr.Error()))
	}

	_ = ctrl.Transition(lifecycle.StateDraining) //nolint:errcheck // 进入排水态
	cancelWork()
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), cfg.DrainTimeout)
	defer cancelDrain()

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-drainCtx.Done():
		if runErr == nil {
			runErr = fmt.Errorf("wait service drain: %w", drainCtx.Err())
		}
	}
	rt.Clear()
	if shutErr := srv.Shutdown(drainCtx); shutErr != nil && runErr == nil {
		runErr = fmt.Errorf("shutdown main server: %w", shutErr)
	}
	_ = ctrl.Transition(lifecycle.StateExited) //nolint:errcheck // 收尾态
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
	logger.Info("service exited cleanly", slog.String("state", ctrl.State().String()))
}

func ensureDevSecretsIfMissing(logger *slog.Logger) error {
	if strings.EqualFold(config.String("APP_ENV", "development"), "production") {
		return nil
	}
	if strings.TrimSpace(os.Getenv("VAULT_MASTER_KEK")) == "" && strings.TrimSpace(os.Getenv("VAULT_MASTER_KEK_JSON")) == "" {
		val, err := randomKeyB64(32)
		if err != nil {
			return err
		}
		if err = os.Setenv("VAULT_MASTER_KEK", val); err != nil {
			return fmt.Errorf("set ephemeral VAULT_MASTER_KEK: %w", err)
		}
		logger.Warn("VAULT_MASTER_KEK not set, generated ephemeral development key")
	}
	if strings.TrimSpace(os.Getenv("AGENT_KEK")) == "" && strings.TrimSpace(os.Getenv("AGENT_KEK_JSON")) == "" {
		val, err := randomKeyB64(32)
		if err != nil {
			return err
		}
		if err = os.Setenv("AGENT_KEK", val); err != nil {
			return fmt.Errorf("set ephemeral AGENT_KEK: %w", err)
		}
		logger.Warn("AGENT_KEK not set, generated ephemeral development key")
	}
	if strings.TrimSpace(os.Getenv("VAULT_INTERNAL_HMAC_SECRET")) == "" {
		val, err := randomKeyB64(32)
		if err != nil {
			return err
		}
		if err = os.Setenv("VAULT_INTERNAL_HMAC_SECRET", val); err != nil {
			return fmt.Errorf("set ephemeral VAULT_INTERNAL_HMAC_SECRET: %w", err)
		}
		logger.Warn("VAULT_INTERNAL_HMAC_SECRET not set, generated ephemeral development secret")
	}
	return nil
}

func randomKeyB64(size int) (string, error) {
	buf := make([]byte, size)
	defer clear(buf)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate random secret bytes: %w", err)
	}
	return base64.StdEncoding.EncodeToString(buf), nil
}
