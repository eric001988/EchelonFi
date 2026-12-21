package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/internal/services/vault"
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

	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)

	mux := http.NewServeMux()
	// /metrics 与 /livez /readyz /health 探针保留免 HMAC；仅 ConnectRPC 路由套用 HMAC 鉴权。
	mux.Handle("GET /metrics", reg.Handler())
	rpcPath, err := vault.MountRoutes(mux, rt.Service, rt.HMACSecret(), time.Now)
	if err != nil {
		logger.Error("failed to mount vault internal rpc routes", slog.String("error", err.Error()))
		os.Exit(1)
	}
	logger.Info("mounted vault internal rpc handler", slog.String("path", rpcPath))

	var wg sync.WaitGroup
	runErr := lifecycle.Run(lifecycle.Options{
		Service:      service,
		Addr:         cfg.Addr,
		DrainTimeout: cfg.DrainTimeout,
		Logger:       logger,
		Mux:          mux,
		OnStart: func(ctx context.Context) error {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if sErr := rt.Renewer.Run(ctx); sErr != nil {
					logger.Error("agent renewer stopped with error", slog.String("error", sErr.Error()))
				}
			}()
			return nil
		},
		OnDrain: func(ctx context.Context) error {
			done := make(chan struct{})
			go func() {
				wg.Wait()
				close(done)
			}()
			select {
			case <-done:
				rt.Clear()
				return nil
			case <-ctx.Done():
				rt.Clear()
				return fmt.Errorf("wait service drain: %w", ctx.Err())
			}
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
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
