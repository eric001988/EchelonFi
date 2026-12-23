package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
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

	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/logging"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/copy-engine/internal/copy_engine"
)

func main() {
	const service = "copy-engine"
	cfg, err := config.LoadServiceConfig(service, config.DefaultCopyEnginePort, 30*time.Second)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s config error: %v\n", service, err)
		os.Exit(1)
	}
	logger := logging.NewLogger(service, cfg.LogLevel)
	reg := metrics.NewRegistry(service)
	reg.Gauge("echelon_service_up", "服务运行状态").Set(1)
	hbCtx, hbCancel := context.WithCancel(context.Background())
	defer hbCancel()
	valkey.StartHeartbeatLoop(hbCtx, service, "dual_lane_exec", 15*time.Second, func() valkey.TaskHeartbeat {
		return valkey.TaskHeartbeat{State: "running", CurrentBatch: "快慢双轨监听 (urgent:16 / open:8) 与止损自愈"}
	})

	instanceID := config.String("COPY_ENGINE_INSTANCE_ID", service+"-1")
	configDigest := config.String("CONFIG_DIGEST", "")
	expectedDigest := config.String("EXPECTED_CONFIG_DIGEST", "")
	hmacSecret, err := loadHMACSecret(logger)
	if err != nil {
		logger.Error("load hmac secret failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer clear(hmacSecret)

	// 启动期校验 config_digest：不一致时保持 /livez=200、/readyz=503，拒绝承接实盘流量。
	if isConfigDigestMismatch(expectedDigest, configDigest) {
		logger.Error("config_digest mismatch, serving not-ready probes",
			slog.String("expected_config_digest", expectedDigest),
			slog.String("actual_config_digest", configDigest),
		)
		if serveErr := serveNotReadyUntilSignal(service, cfg.Addr, cfg.DrainTimeout, reg, logger); serveErr != nil {
			logger.Error("not-ready server exited with error", slog.String("error", serveErr.Error()))
			os.Exit(1)
		}
		return
	}

	initCtx, cancelInit := context.WithTimeout(context.Background(), 15*time.Second)
	pgStore, err := pg.Open(initCtx, pg.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect postgres failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer pgStore.Close()

	mqClient, err := mq.Open(initCtx, mq.LoadConfigFromEnv())
	if err != nil {
		cancelInit()
		logger.Error("connect nats jetstream failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer mqClient.Close()

	if err = mqClient.EnsureStreams(initCtx); err != nil {
		cancelInit()
		logger.Error("ensure jetstream streams failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	urgentConsumer, err := mqClient.NewPullConsumer(initCtx, mq.ConsumerConfig{
		Stream:        copy_engine.StreamExecFast,
		Durable:       copy_engine.ConsumerNameUrgent,
		FilterSubject: copy_engine.LaneUrgent,
	})
	if err != nil {
		cancelInit()
		logger.Error("create urgent pull consumer failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	openConsumer, err := mqClient.NewPullConsumer(initCtx, mq.ConsumerConfig{
		Stream:        copy_engine.StreamExecFast,
		Durable:       copy_engine.ConsumerNameOpen,
		FilterSubject: copy_engine.LaneOpen,
	})
	cancelInit()
	if err != nil {
		logger.Error("create open pull consumer failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	schemaFP, err := envelope.MessageSchemaFingerprint(&internalpb.MessageEnvelope{})
	if err != nil {
		logger.Error("compute schema fingerprint failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	adapters := newPGEngineAdapters(pgStore, configDigest, schemaFP)

	// 接线纯 Go Hyperliquid 盘口与资产元数据提供器（主网/测试网解耦）。
	hlCfg := copy_engine.HLSignerConfig{
		MainnetAPIURL: config.String("HL_MAINNET_API_URL", ""),
		TestnetAPIURL: config.String("HL_TESTNET_API_URL", ""),
		Now:           time.Now,
	}
	prices := copy_engine.NewHLPriceProvider(hlCfg)

	// 可选加载独立 AGENT_KEK 构造纯 Go 本地直签客户端（退出时擦除全部密钥字节）。
	var signer copy_engine.LocalAgentSigner
	if os.Getenv("AGENT_KEK") != "" || os.Getenv("AGENT_KEK_JSON") != "" {
		kr, krErr := copy_engine.LoadAgentKeyringFromEnv()
		if krErr != nil {
			logger.Error("load agent keyring failed", slog.String("error", krErr.Error()))
			os.Exit(1)
		}
		defer kr.Clear()
		signer = copy_engine.NewHLSignerClient(adapters, kr, hlCfg)
	} else {
		logger.Warn("AGENT_KEK not configured; copy-engine running without local order signer (/readyz=503)")
	}

	engCfg := copy_engine.Config{
		InstanceID:   instanceID,
		ConfigDigest: configDigest,
		DrainTimeout: cfg.DrainTimeout,
	}
	builderFeeProvider := newPGBuilderFeeProvider(pgStore, hlCfg.MainnetAPIURL, hlCfg.TestnetAPIURL)
	engDeps := copy_engine.Dependencies{
		UoW:            pgStore,
		Epochs:         adapters,
		Orders:         adapters,
		Subscriptions:  adapters,
		Allocations:    adapters,
		Repairs:        adapters,
		Reclaims:       adapters,
		Outbox:         adapters,
		Signer:         signer,
		Prices:         prices,
		BuilderFee:     builderFeeProvider,
		Executions:     adapters,
		UrgentConsumer: urgentConsumer,
		OpenConsumer:   openConsumer,
		Metrics:        reg,
		Now:            time.Now,
	}
	engine := copy_engine.NewEngine(engCfg, engDeps, logger)

	// /metrics、/livez、/readyz、/health 保持免 HMAC；EngineInternalService 强制套用 hmacauth.Middleware。
	ctrl := lifecycle.NewController(service)
	mux := http.NewServeMux()
	ctrl.RegisterProbes(mux)
	mux.Handle("GET /metrics", reg.Handler())
	rpcHandler := copy_engine.NewInternalRPCHandler(
		service,
		instanceID,
		configDigest,
		engine,
		engDeps.Epochs,
		engDeps.Repairs,
		ctrl,
		time.Now,
	)
	copy_engine.RegisterInternalRPC(mux, rpcHandler, hmacSecret, time.Now)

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
		if sErr := srv.Serve(ln); sErr != nil && !errors.Is(sErr, http.ErrServerClosed) {
			errCh <- fmt.Errorf("main http serve: %w", sErr)
		}
	}()

	workCtx, cancelWork := context.WithCancel(ctx)
	defer cancelWork()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if wErr := engine.Run(workCtx); wErr != nil {
			logger.Error("worker stopped with error", slog.String("error", wErr.Error()))
		}
	}()

	// 关键执行依赖（signer / prices）缺失时保持 /livez=200、/readyz=503，拒绝假就绪。
	if signer != nil && prices != nil {
		if trErr := ctrl.Transition(lifecycle.StateReady); trErr == nil {
			_ = ctrl.Transition(lifecycle.StateRunning) //nolint:errcheck // 正常启动态推进
		}
	} else {
		logger.Warn("copy-engine missing signer or price provider; holding /readyz=503 (/livez=200)")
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
	engine.RequestDrain("service shutdown")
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
			runErr = fmt.Errorf("wait worker drain: %w", drainCtx.Err())
		}
	}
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

func isConfigDigestMismatch(expected, actual string) bool {
	exp := strings.TrimSpace(expected)
	if exp == "" {
		return false
	}
	return strings.TrimSpace(actual) != exp
}

func serveNotReadyUntilSignal(service, addr string, drainTimeout time.Duration, reg *metrics.Registry, logger *slog.Logger) error {
	ctrl := lifecycle.NewController(service)
	mux := http.NewServeMux()
	ctrl.RegisterProbes(mux)
	mux.Handle("GET /metrics", reg.Handler())

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var lc net.ListenConfig
	ln, err := lc.Listen(ctx, "tcp", addr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", addr, err)
	}
	srv := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		if sErr := srv.Serve(ln); sErr != nil && !errors.Is(sErr, http.ErrServerClosed) {
			errCh <- fmt.Errorf("serve not-ready probes: %w", sErr)
		}
	}()
	logger.Warn("copy-engine holding /readyz=503 (/livez=200) due to config_digest mismatch", slog.String("addr", ln.Addr().String()))

	var runErr error
	select {
	case <-ctx.Done():
	case runErr = <-errCh:
	}

	shutCtx, cancel := context.WithTimeout(context.Background(), drainTimeout)
	defer cancel()
	if sErr := srv.Shutdown(shutCtx); sErr != nil && runErr == nil {
		runErr = fmt.Errorf("shutdown not-ready server: %w", sErr)
	}
	_ = ctrl.Transition(lifecycle.StateExited) //nolint:errcheck // 退出态收尾尽力转换
	return runErr
}

func loadHMACSecret(logger *slog.Logger) ([]byte, error) {
	raw := config.String("COPY_ENGINE_INTERNAL_HMAC_SECRET", config.String("INTERNAL_HMAC_SECRET", ""))
	if raw != "" {
		return []byte(raw), nil
	}
	if strings.EqualFold(config.String("APP_ENV", "development"), "production") {
		return nil, errors.New("COPY_ENGINE_INTERNAL_HMAC_SECRET is required in production")
	}
	buf := make([]byte, 32)
	defer clear(buf)
	if _, err := rand.Read(buf); err != nil {
		return nil, fmt.Errorf("generate ephemeral hmac secret: %w", err)
	}
	logger.Warn("COPY_ENGINE_INTERNAL_HMAC_SECRET not set, generated ephemeral development secret")
	return []byte(base64.StdEncoding.EncodeToString(buf)), nil
}
