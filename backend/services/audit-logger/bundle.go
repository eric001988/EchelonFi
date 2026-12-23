// Package auditlogger 为开发聚合入口 worker-bundle 暴露极薄装配入口，核心实现锁在 internal/ 下。
package auditlogger

import (
	"context"
	"fmt"
	"log/slog"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/config"
	"echelonfi/internal/platform/metrics"
	"echelonfi/services/audit-logger/internal/adapter"
	"echelonfi/services/audit-logger/internal/audit_logger"
)

// BuildBundleRunner 构造 audit-logger 在开发聚合容器内的运行闭包。
func BuildBundleRunner(
	ctx context.Context,
	chClient *ch.Client,
	mqClient *mq.Client,
	reg *metrics.Registry,
) (func(ctx context.Context, logger *slog.Logger) error, error) {
	auditConsumer, err := mqClient.NewPullConsumer(ctx, mq.ConsumerConfig{
		Stream:        mq.StreamAuditLog,
		Durable:       config.String("AUDIT_DURABLE", "audit-logger"),
		FilterSubject: "audit.>",
	})
	if err != nil {
		return nil, fmt.Errorf("create audit consumer: %w", err)
	}
	alCfg := audit_logger.DefaultConfig()
	return func(wCtx context.Context, l *slog.Logger) error {
		return audit_logger.RunWorker(wCtx, alCfg, audit_logger.Deps{
			Consumer: auditConsumer,
			CHWriter: &adapter.AuditCHAdapter{Client: chClient},
			Metrics:  reg,
		}, l)
	}, nil
}
