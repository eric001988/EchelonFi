package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"echelonfi/services/gateway/internal/controller"
	"echelonfi/services/gateway/internal/controller/streamcore"
	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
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

	startupCtx, cancelStartup := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelStartup()

	var (
		pgStore *pg.Store
		chCli   *ch.Client
		vkCli   *valkey.Client
		mqCli   *mq.Client
	)
	if store, openErr := pg.Open(startupCtx, pg.LoadConfigFromEnv()); openErr != nil {
		logger.Warn("postgres unavailable at startup, running degraded", slog.String("error", openErr.Error()))
	} else {
		pgStore = store
		defer pgStore.Close()
	}
	if cli, openErr := ch.Open(startupCtx, ch.LoadConfigFromEnv()); openErr != nil {
		logger.Warn("clickhouse unavailable at startup, running degraded", slog.String("error", openErr.Error()))
	} else {
		chCli = cli
		defer func() {
			if closeErr := chCli.Close(); closeErr != nil {
				logger.Warn("close clickhouse failed", slog.String("error", closeErr.Error()))
			}
		}()
	}
	if cli, openErr := valkey.Open(startupCtx, valkey.LoadConfigFromEnv()); openErr != nil {
		logger.Warn("valkey unavailable at startup, running degraded", slog.String("error", openErr.Error()))
	} else {
		vkCli = cli
		defer vkCli.Close()
	}
	if cli, openErr := mq.Open(startupCtx, mq.LoadConfigFromEnv()); openErr != nil {
		logger.Warn("nats unavailable at startup, running degraded", slog.String("error", openErr.Error()))
	} else {
		mqCli = cli
		defer mqCli.Close()
	}

	hmacSecret := []byte(config.String("INTERNAL_HMAC_SECRET", ""))
	clients := controller.NewInternalClients(controller.InternalEndpoints{
		VaultURL:    config.String("VAULT_RPC_URL", fmt.Sprintf("http://127.0.0.1:%d", config.DefaultAccountVaultPort)),
		BacktestURL: config.String("BACKTEST_RPC_URL", fmt.Sprintf("http://127.0.0.1:%d", config.DefaultBacktestServicePort)),
		ResearchURL: config.String("RESEARCH_RPC_URL", fmt.Sprintf("http://127.0.0.1:%d", config.DefaultAIResearchServicePort)),
		EngineURL:   config.String("ENGINE_RPC_URL", fmt.Sprintf("http://127.0.0.1:%d", config.DefaultCopyEnginePort)),
		HMACSecret:  hmacSecret,
		Caller:      service,
	})

	alerter := controller.NewAlerter(controller.AlerterConfig{
		TelegramBotToken: config.String("TELEGRAM_BOT_TOKEN", ""),
		TelegramChatID:   config.String("TELEGRAM_CHAT_ID", ""),
		FeishuWebhookURL: config.String("FEISHU_WEBHOOK_URL", ""),
		FeishuSecret:     config.String("FEISHU_SECRET", ""),
		Dedup:            vkCli,
		Events:           pgStore,
		Logger:           logger,
	})

	var allowedOrigins []string
	if raw := config.String("GATEWAY_ALLOWED_ORIGINS", ""); raw != "" {
		allowedOrigins = strings.Split(raw, ",")
	}
	var webOrigins []string
	if raw := config.String("GATEWAY_WEB_ORIGINS", ""); raw != "" {
		webOrigins = strings.Split(raw, ",")
	}

	wikiDir := resolveWikiDir(config.String("WIKI_DIR", ""))
	gw := controller.NewGateway(controller.Dependencies{
		PG:             pgStore,
		CH:             chCli,
		Valkey:         vkCli,
		MQ:             mqCli,
		Clients:        clients,
		Alerter:        alerter,
		Logger:         logger,
		Metrics:        reg,
		Revocations:    vkCli,
		Revoker:        vkCli,
		AllowedOrigins: allowedOrigins,
		WebOrigins:     webOrigins,
		WikiDir:        wikiDir,
		JWTIssuer:               config.String("VAULT_JWT_ISSUER", "echelonfi-account-vault"),
		JWTAudience:             config.String("VAULT_JWT_AUDIENCE", "echelonfi-gateway"),
		DefaultSignalNetwork:    config.String("SIGNAL_NETWORK", "mainnet"),
		DefaultExecutionNetwork: config.String("EXECUTION_NETWORK", "testnet"),
	})

	// 内层 ServeMux 挂载全部 14 个 ConnectRPC Service、/.well-known/jwks.json、/ws/stream。
	apiMux := http.NewServeMux()
	gw.Mount(apiMux)

	// 外层 ServeMux 套用统一安全响应头与 CORS 白名单（探针单独由 lifecycle 注册）。
	mux := http.NewServeMux()
	mux.Handle("/", gw.WrapHTTPMiddleware(apiMux))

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
		OnStart: func(workCtx context.Context) error {
			gw.StartBuilderFeeReconcileLoop(workCtx)
			if mqCli == nil {
				return nil
			}
			// 使用固定 durable 名（可按实例覆盖），避免重启不断泄漏孤儿 JetStream consumer。
			durable := config.String("GATEWAY_STREAM_DURABLE", "gateway-stream-default")
			cons, consErr := mqCli.NewPullConsumer(workCtx, mq.ConsumerConfig{
				Stream:        mq.StreamEvtDomain,
				Durable:       durable,
				FilterSubject: "evt.>",
				BatchSize:     32,
				FetchTimeout:  500 * time.Millisecond,
			})
			if consErr != nil {
				logger.Warn("evt_domain consumer setup skipped", slog.String("error", consErr.Error()))
				return nil
			}
			go func() {
				drainCtx := context.WithoutCancel(workCtx)
				if runConsErr := cons.Run(workCtx, drainCtx, func(msgCtx context.Context, msg mq.Message) error {
					subject := msg.Subject()
					rawPayload := msg.Payload()
					if subject == "evt.backtest.progress" {
						routeBacktestProgress(msgCtx, pgStore, gw.Hub(), msg.ID(), rawPayload)
						return nil
					}
					gw.Hub().Publish(streamcore.Event{
						EventID:   msg.ID(),
						Topic:     subject,
						AdminOnly: true,
						Payload:   rawPayload,
					})
					return nil
				}); runConsErr != nil {
					logger.Warn("evt_domain consumer stopped", slog.String("error", runConsErr.Error()))
				}
			}()
			return nil
		},
		OnDrain: func(drainCtx context.Context) error {
			return gw.Drain(drainCtx)
		},
	})
	if runErr != nil {
		logger.Error("service terminated with error", slog.String("error", runErr.Error()))
		os.Exit(1)
	}
}

func resolveWikiDir(configured string) string {
	candidates := make([]string, 0, 4)
	if strings.TrimSpace(configured) != "" {
		candidates = append(candidates, configured)
	}
	candidates = append(candidates, "../docs/llm-wiki", "docs/llm-wiki")
	for _, c := range candidates {
		abs, err := filepath.Abs(c)
		if err != nil {
			continue
		}
		if info, statErr := os.Stat(abs); statErr == nil && info.IsDir() {
			return abs
		}
	}
	if strings.TrimSpace(configured) != "" {
		return configured
	}
	return "../docs/llm-wiki"
}

func routeBacktestProgress(ctx context.Context, pgStore *pg.Store, hub *streamcore.Hub, msgID string, raw []byte) {
	payload := raw
	if len(bytesTrimSpace(raw)) > 0 && bytesTrimSpace(raw)[0] != '{' {
		if envMsg, err := envelope.Unmarshal(raw); err == nil {
			payload = envMsg.GetPayload()
		}
	}
	var body struct {
		JobID  string `json:"job_id"`
		UserID string `json:"user_id"`
	}
	if err := json.Unmarshal(payload, &body); err != nil || strings.TrimSpace(body.JobID) == "" {
		return
	}
	targetUser := strings.TrimSpace(body.UserID)
	if targetUser == "" && pgStore != nil {
		if job, err := pgStore.GetBacktestJob(ctx, body.JobID); err == nil {
			targetUser = job.UserID
		}
	}
	hub.Publish(streamcore.Event{
		EventID:         msgID,
		Topic:           "backtest." + body.JobID,
		TargetSubjectID: targetUser,
		AdminOnly:       targetUser == "",
		Payload:         payload,
	})
}

func bytesTrimSpace(b []byte) []byte {
	return []byte(strings.TrimSpace(string(b)))
}
