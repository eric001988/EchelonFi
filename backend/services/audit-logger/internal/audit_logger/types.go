package audit_logger

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"github.com/google/uuid"
)

// UserOperationLogTable 为 ClickHouse 实际审计日志表名（对齐 migrations/clickhouse DDL）。
const UserOperationLogTable = "echelonfi.user_operation_logs"

// UserOperationLogColumns 返回显式列名列表，严禁使用无列名 INSERT。
func UserOperationLogColumns() []string {
	return []string{
		"event_id",
		"user_id",
		"copy_account_address",
		"subscription_id",
		"network",
		"operation_type",
		"target_entity_type",
		"target_entity_id",
		"before_state_json",
		"after_state_json",
		"context_json",
		"actor_source",
		"event_time_ms",
		"ingested_at_ms",
	}
}

// UserOperationLog 精确对应 ClickHouse echelonfi.user_operation_logs 14 列。
type UserOperationLog struct {
	EventID            string `json:"event_id"`
	UserID             string `json:"user_id"`
	CopyAccountAddress string `json:"copy_account_address"`
	SubscriptionID     string `json:"subscription_id"`
	Network            string `json:"network"`
	OperationType      string `json:"operation_type"`
	TargetEntityType   string `json:"target_entity_type"`
	TargetEntityID     string `json:"target_entity_id"`
	BeforeStateJSON    string `json:"before_state_json"`
	AfterStateJSON     string `json:"after_state_json"`
	ContextJSON        string `json:"context_json"`
	ActorSource        string `json:"actor_source"`
	EventTimeMs        int64  `json:"event_time_ms"`
	IngestedAtMs       int64  `json:"ingested_at_ms"`
}

// CHLogWriter 定义 ClickHouse 显式列名批写契约（由 internal/model/ch 门面实现）。
type CHLogWriter interface {
	WriteUserOperationLogs(ctx context.Context, rows []UserOperationLog) error
}

// OpsLogSink 为可选的附加操作日志接收器（按 operation_type 路由写入 PG ops 存储）。
type OpsLogSink interface {
	WriteOperationLogs(ctx context.Context, rows []UserOperationLog) error
}

// ParseAuditMessage 从 JetStream 消息解析审计记录。
// 优先按 protobuf MessageEnvelope（零 DiscardUnknown）解包载荷；兼容裸 JSON 载荷。
func ParseAuditMessage(msg mq.Message, nowMs int64) (UserOperationLog, bool, error) {
	raw := msg.Payload()
	if len(raw) == 0 {
		return UserOperationLog{}, false, fmt.Errorf("audit_logger: empty payload for msg %s", msg.ID())
	}

	payload := raw
	hasUnknown := false
	envelopeMsgID := ""
	producedAtMs := int64(0)

	if trimmed := strings.TrimSpace(string(raw)); len(trimmed) == 0 || trimmed[0] != '{' {
		env, err := envelope.Unmarshal(raw)
		if err != nil {
			return UserOperationLog{}, false, fmt.Errorf("audit_logger: decode envelope %s: %w", msg.ID(), err)
		}
		hasUnknown = envelope.HasUnknownFields(env)
		envelopeMsgID = strings.TrimSpace(env.GetMessageId())
		producedAtMs = env.GetProducedAtMs()
		payload = env.GetPayload()
	}

	var rec UserOperationLog
	if err := json.Unmarshal(payload, &rec); err != nil {
		return UserOperationLog{}, hasUnknown, fmt.Errorf("audit_logger: decode audit json %s: %w", msg.ID(), err)
	}

	eventID := strings.TrimSpace(rec.EventID)
	if eventID == "" {
		eventID = envelopeMsgID
	}
	if eventID == "" {
		eventID = strings.TrimSpace(msg.ID())
	}
	if _, err := uuid.Parse(eventID); err != nil {
		if eventID == "" {
			eventID = uuid.NewSHA1(uuid.NameSpaceOID, payload).String()
		} else {
			eventID = uuid.NewSHA1(uuid.NameSpaceOID, []byte(eventID)).String()
		}
	}
	rec.EventID = eventID
	rec.UserID = strings.TrimSpace(rec.UserID)
	rec.CopyAccountAddress = strings.ToLower(strings.TrimSpace(rec.CopyAccountAddress))
	rec.SubscriptionID = strings.TrimSpace(rec.SubscriptionID)
	if strings.TrimSpace(rec.Network) == "" {
		rec.Network = "mainnet"
	}
	if strings.TrimSpace(rec.OperationType) == "" {
		rec.OperationType = deriveOperationType(msg.Subject())
	}
	if strings.TrimSpace(rec.TargetEntityType) == "" {
		rec.TargetEntityType = "system"
	}
	if strings.TrimSpace(rec.BeforeStateJSON) == "" {
		rec.BeforeStateJSON = "{}"
	}
	if strings.TrimSpace(rec.AfterStateJSON) == "" {
		rec.AfterStateJSON = "{}"
	}
	if strings.TrimSpace(rec.ContextJSON) == "" {
		if hasUnmappedAuditFields(payload) {
			rec.ContextJSON = strings.TrimSpace(string(payload))
		} else {
			rec.ContextJSON = "{}"
		}
	}
	if strings.TrimSpace(rec.ActorSource) == "" {
		rec.ActorSource = "web_panel"
	}
	if rec.EventTimeMs <= 0 {
		if producedAtMs > 0 {
			rec.EventTimeMs = producedAtMs
		} else {
			rec.EventTimeMs = nowMs
		}
	}
	if rec.IngestedAtMs <= 0 {
		rec.IngestedAtMs = nowMs
	}
	return rec, hasUnknown, nil
}

var knownAuditFields = map[string]struct{}{
	"event_id": {}, "user_id": {}, "copy_account_address": {}, "subscription_id": {},
	"network": {}, "operation_type": {}, "target_entity_type": {}, "target_entity_id": {},
	"before_state_json": {}, "after_state_json": {}, "context_json": {}, "actor_source": {},
	"event_time_ms": {}, "ingested_at_ms": {},
}

func hasUnmappedAuditFields(payload []byte) bool {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(payload, &m); err != nil {
		return false
	}
	for k := range m {
		if _, ok := knownAuditFields[k]; !ok {
			return true
		}
	}
	return false
}

func deriveOperationType(subject string) string {
	trimmed := strings.TrimPrefix(strings.TrimSpace(subject), "audit.")
	if trimmed == "" {
		return "unknown_operation"
	}
	return strings.ReplaceAll(trimmed, ".", "_")
}
