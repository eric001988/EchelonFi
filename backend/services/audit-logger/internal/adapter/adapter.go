// Package adapter 提供 audit-logger 专用的 CH 写入适配器。
package adapter

import (
	"context"
	"fmt"

	"echelonfi/internal/model/ch"
	"echelonfi/services/audit-logger/internal/audit_logger"
)

// AuditCHAdapter 将 ch.Client 适配为 audit_logger.CHLogWriter。
type AuditCHAdapter struct{ Client *ch.Client }

var _ audit_logger.CHLogWriter = (*AuditCHAdapter)(nil)

func (a *AuditCHAdapter) WriteUserOperationLogs(ctx context.Context, rows []audit_logger.UserOperationLog) error {
	chRows := make([]ch.AuditEventRow, len(rows))
	for i := range rows {
		chRows[i] = ch.AuditEventRow{
			EventID:            rows[i].EventID,
			UserID:             rows[i].UserID,
			CopyAccountAddress: rows[i].CopyAccountAddress,
			SubscriptionID:     rows[i].SubscriptionID,
			Network:            rows[i].Network,
			OperationType:      rows[i].OperationType,
			TargetEntityType:   rows[i].TargetEntityType,
			TargetEntityID:     rows[i].TargetEntityID,
			BeforeStateJSON:    rows[i].BeforeStateJSON,
			AfterStateJSON:     rows[i].AfterStateJSON,
			ContextJSON:        rows[i].ContextJSON,
			ActorSource:        rows[i].ActorSource,
			EventTimeMs:        rows[i].EventTimeMs,
			IngestedAtMs:       rows[i].IngestedAtMs,
		}
	}
	if err := a.Client.WriteAuditEvents(ctx, chRows); err != nil {
		return fmt.Errorf("write audit events: %w", err)
	}
	return nil
}
