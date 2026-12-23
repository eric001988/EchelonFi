// Package decisionworker 为开发聚合入口 worker-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package decisionworker

import (
	"context"
	"fmt"
	"log/slog"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/model/valkey"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/decision-worker/internal/adapter"
	"echelonfi/services/decision-worker/internal/decision_worker"
)

// BuildBundleRunner 构造 decision-worker 在开发聚合容器内的运行闭包。
func BuildBundleRunner(
	ctx context.Context,
	pgStore *pg.Store,
	chClient *ch.Client,
	vkClient *valkey.Client,
	mqClient *mq.Client,
	reg *metrics.Registry,
	logger *slog.Logger,
) (func(ctx context.Context, logger *slog.Logger) error, error) {
	decisionCmdConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        decision_worker.StreamCmdWork,
		Durable:       decision_worker.DurableDecisionConsumer,
		FilterSubject: decision_worker.SubjectDecisionEvaluate,
	})
	if err != nil {
		return nil, fmt.Errorf("create decision cmd consumer: %w", err)
	}
	decCfg, decErr := decision_worker.LoadConfigFromEnv()
	if decErr != nil {
		logger.Warn("decision-worker env config invalid, using degraded defaults", slog.String("error", decErr.Error()))
		decCfg = decision_worker.Config{}
	}
	if decCfg.GeminiAPIKey.Len() == 0 {
		logger.Warn("GEMINI_API_KEY not configured; decision-worker running in degraded rule-only mode")
	}
	decPG := &adapter.DecisionPGAdapter{Store: pgStore}
	return func(wCtx context.Context, l *slog.Logger) error {
		return decision_worker.Run(wCtx, decCfg, decision_worker.Deps{
			Consumer:     decisionCmdConsumer,
			Skills:       decPG,
			Cache:        decPG,
			Quota:        vkClient,
			Features:     decision_worker.NewCHFeatureReader(chClient),
			DecisionLogs: decision_worker.NewCHDecisionLogWriter(chClient),
			Outbox:       decPG,
			UoW:          pgStore,
			Metrics:      decision_worker.NewMetrics(reg),
		}, l)
	}, nil
}
