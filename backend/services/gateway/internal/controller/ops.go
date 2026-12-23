package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/buildinfo"
	"github.com/google/uuid"
	"google.golang.org/protobuf/proto"
)

const (
	// DefaultContractDigest 为零业务版本号异步消息默认契约摘要（16 位 hex）。
	DefaultContractDigest = "0000000000000001"
	contentTypeProtobuf   = "application/x-protobuf"
)

// AsyncTxStore 抽象单 PG 事务内同写 ops.async_tasks 与 ops.msg_outbox 的最小接口，便于单测。
type AsyncTxStore interface {
	RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error
	InsertAsyncTask(ctx context.Context, arg pg.InsertAsyncTaskParams) (pg.OpsAsyncTask, error)
	GetUserAsyncTaskByIdempotency(ctx context.Context, scope, userID, idempotencyKey string) (pg.OpsAsyncTask, error)
	GetSystemAsyncTaskByIdempotency(ctx context.Context, scope, idempotencyKey string) (pg.OpsAsyncTask, error)
	InsertMsgOutbox(ctx context.Context, arg pg.InsertMsgOutboxParams) (pg.OpsMsgOutbox, error)
}

// RuntimeConfigTxStore 抽象 ops.runtime_configs 热更新与同事务发事件接口。
type RuntimeConfigTxStore interface {
	RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error
	GetActiveRuntimeConfig(ctx context.Context, namespace string) (pg.OpsRuntimeConfig, error)
	RetireActiveHotRuntimeConfig(ctx context.Context, namespace string) error
	InsertRuntimeConfig(ctx context.Context, arg pg.InsertRuntimeConfigParams) (pg.OpsRuntimeConfig, error)
	InsertMsgOutbox(ctx context.Context, arg pg.InsertMsgOutboxParams) (pg.OpsMsgOutbox, error)
}

// AsyncSubmitRequest 描述 <15ms 单事务原子提交的异步任务参数。
type AsyncSubmitRequest struct {
	Scope          string
	UserID         string
	IdempotencyKey string
	StreamName     string
	Subject        string
	ConfigDigest   string
	ContractDigest string
	TraceID        string
	Summary        any
	PayloadMsg     proto.Message
}

// AsyncSubmitResult 返回受理回执与是否命中幂等重放。
type AsyncSubmitResult struct {
	Task         pg.OpsAsyncTask
	Receipt      *common.AsyncTaskReceipt
	Deduplicated bool
}

// SubmitAsyncTask 在单一 PG 事务内原子写入 ops.async_tasks + ops.msg_outbox（目标 P99 <15ms）。
// 同 (scope, user_id, idempotency_key) 且 payload_sha256 一致时直接返回原任务回执；不一致返回 ErrIdempotencyConflict。
func SubmitAsyncTask(ctx context.Context, store AsyncTxStore, req AsyncSubmitRequest) (AsyncSubmitResult, error) {
	if store == nil {
		return AsyncSubmitResult{}, ErrDependencyUnavailable
	}
	scope := strings.TrimSpace(req.Scope)
	idemKey := strings.TrimSpace(req.IdempotencyKey)
	if scope == "" || idemKey == "" {
		return AsyncSubmitResult{}, fmt.Errorf("%w: scope and idempotency_key are required", ErrInvalidArgument)
	}
	summaryJSON, err := json.Marshal(req.Summary)
	if err != nil {
		return AsyncSubmitResult{}, fmt.Errorf("marshal async task summary: %w", err)
	}
	payloadHash := sha256Hex(summaryJSON)

	var innerPayload []byte
	schemaFP := DefaultContractDigest
	if req.PayloadMsg != nil {
		innerPayload, err = proto.Marshal(req.PayloadMsg)
		if err != nil {
			return AsyncSubmitResult{}, fmt.Errorf("marshal async task payload proto: %w", err)
		}
		if fp, fpErr := envelope.MessageSchemaFingerprint(req.PayloadMsg); fpErr == nil {
			schemaFP = fp
		}
	} else {
		innerPayload = summaryJSON
	}

	contractDigest := strings.TrimSpace(req.ContractDigest)
	if len(contractDigest) != 16 {
		contractDigest = schemaFP
	}
	streamName := strings.TrimSpace(req.StreamName)
	if streamName == "" {
		streamName = mq.StreamCmdWork
	}
	subject := strings.TrimSpace(req.Subject)
	if subject == "" {
		subject = "cmd." + scope
	}
	taskID := uuid.NewString()
	info := buildinfo.Snapshot("gateway")
	envBytes, err := envelope.Marshal(&internalpb.MessageEnvelope{
		MessageId:         taskID,
		ContentType:       contentTypeProtobuf,
		SchemaFingerprint: schemaFP,
		ProducedAtMs:      time.Now().UTC().UnixMilli(),
		ProducerBuildSha:  info.GitSHA,
		Payload:           innerPayload,
	})
	if err != nil {
		return AsyncSubmitResult{}, fmt.Errorf("marshal message envelope: %w", err)
	}

	var result AsyncSubmitResult
	err = store.RunInTx(ctx, func(txCtx context.Context) error {
		task, insErr := store.InsertAsyncTask(txCtx, pg.InsertAsyncTaskParams{
			TaskID:             taskID,
			Scope:              scope,
			UserID:             req.UserID,
			IdempotencyKey:     idemKey,
			PayloadSha256:      payloadHash,
			RequestSummaryJSON: summaryJSON,
			ConfigDigest:       req.ConfigDigest,
			ContractDigest:     contractDigest,
			TraceID:            req.TraceID,
		})
		if insErr != nil {
			if !pg.IsNotFound(insErr) && !pg.IsUniqueViolation(insErr) {
				return fmt.Errorf("insert async task: %w", insErr)
			}
			var existing pg.OpsAsyncTask
			var getErr error
			if strings.TrimSpace(req.UserID) == "" {
				existing, getErr = store.GetSystemAsyncTaskByIdempotency(txCtx, scope, idemKey)
			} else {
				existing, getErr = store.GetUserAsyncTaskByIdempotency(txCtx, scope, req.UserID, idemKey)
			}
			if getErr != nil {
				return fmt.Errorf("fetch deduplicated async task: %w", getErr)
			}
			if existing.PayloadSha256 != payloadHash {
				return ErrIdempotencyConflict
			}
			result = AsyncSubmitResult{
				Task:         existing,
				Receipt:      taskToReceipt(existing, req.TraceID),
				Deduplicated: true,
			}
			return nil
		}

		headersJSON, hdrErr := json.Marshal(map[string]string{
			"trace_id": req.TraceID,
			"scope":    scope,
		})
		if hdrErr != nil {
			return fmt.Errorf("marshal outbox headers: %w", hdrErr)
		}
		if _, outErr := store.InsertMsgOutbox(txCtx, pg.InsertMsgOutboxParams{
			EventID:           task.TaskID,
			StreamName:        streamName,
			Subject:           subject,
			ContractDigest:    contractDigest,
			SchemaFingerprint: schemaFP,
			ContentType:       contentTypeProtobuf,
			HeadersJSON:       headersJSON,
			PayloadPB:         envBytes,
		}); outErr != nil && !pg.IsNotFound(outErr) {
			return fmt.Errorf("insert msg outbox: %w", outErr)
		}

		result = AsyncSubmitResult{
			Task:         task,
			Receipt:      taskToReceipt(task, req.TraceID),
			Deduplicated: false,
		}
		return nil
	})
	if err != nil {
		return AsyncSubmitResult{}, fmt.Errorf("submit async task tx: %w", err)
	}
	return result, nil
}

// RuntimeConfigUpdateInput 描述 ops.runtime_configs 热更新请求。
type RuntimeConfigUpdateInput struct {
	Namespace      string
	ExpectedDigest string
	ApplyMode      string
	PayloadJSON    []byte
	Description    string
	UpdatedBy      string
	Reason         string
	TraceID        string
}

// UpdateRuntimeConfigAtomic 在单一 PG 事务内校验乐观锁、写入 ops.runtime_configs 并向 EVT_DOMAIN 发布 evt.config.updated。
func UpdateRuntimeConfigAtomic(ctx context.Context, store RuntimeConfigTxStore, in RuntimeConfigUpdateInput) (pg.OpsRuntimeConfig, error) {
	if store == nil {
		return pg.OpsRuntimeConfig{}, ErrDependencyUnavailable
	}
	canonical, err := CanonicalizeJSON(in.PayloadJSON)
	if err != nil {
		return pg.OpsRuntimeConfig{}, fmt.Errorf("%w: invalid json payload: %s", ErrInvalidArgument, err.Error())
	}
	digest := sha256Hex(canonical)
	isHot := in.ApplyMode == "config_hot_reload"

	var saved pg.OpsRuntimeConfig
	err = store.RunInTx(ctx, func(txCtx context.Context) error {
		if strings.TrimSpace(in.ExpectedDigest) != "" {
			cur, getErr := store.GetActiveRuntimeConfig(txCtx, in.Namespace)
			if getErr != nil && !pg.IsNotFound(getErr) {
				return fmt.Errorf("read active runtime config: %w", getErr)
			}
			if getErr == nil && cur.ConfigDigest != in.ExpectedDigest {
				return ErrIdempotencyConflict
			}
		}
		if isHot {
			if retErr := store.RetireActiveHotRuntimeConfig(txCtx, in.Namespace); retErr != nil {
				return fmt.Errorf("retire previous runtime config: %w", retErr)
			}
		}
		status := "staged"
		if isHot {
			status = "active"
		}
		saved, err = store.InsertRuntimeConfig(txCtx, pg.InsertRuntimeConfigParams{
			Namespace:    in.Namespace,
			ConfigDigest: digest,
			ApplyMode:    in.ApplyMode,
			ValueJSON:    canonical,
			IsActive:     isHot,
			Status:       status,
			Description:  in.Description,
			UpdatedBy:    in.UpdatedBy,
			Reason:       in.Reason,
		})
		if err != nil {
			if pg.IsNotFound(err) {
				return ErrIdempotencyConflict
			}
			return fmt.Errorf("insert runtime config: %w", err)
		}

		eventID := uuid.NewString()
		evtBody, marshalErr := json.Marshal(map[string]any{
			"namespace":     in.Namespace,
			"config_digest": digest,
			"apply_mode":    in.ApplyMode,
			"updated_by":    in.UpdatedBy,
			"reason":        in.Reason,
			"updated_at_ms": time.Now().UTC().UnixMilli(),
		})
		if marshalErr != nil {
			return fmt.Errorf("marshal config updated event: %w", marshalErr)
		}
		info := buildinfo.Snapshot("gateway")
		envBytes, envErr := envelope.Marshal(&internalpb.MessageEnvelope{
			MessageId:         eventID,
			ContentType:       "application/json",
			SchemaFingerprint: DefaultContractDigest,
			ProducedAtMs:      time.Now().UTC().UnixMilli(),
			ProducerBuildSha:  info.GitSHA,
			Payload:           evtBody,
		})
		if envErr != nil {
			return fmt.Errorf("marshal config updated envelope: %w", envErr)
		}
		headersJSON, hdrErr := json.Marshal(map[string]string{
			"trace_id":  in.TraceID,
			"namespace": in.Namespace,
		})
		if hdrErr != nil {
			return fmt.Errorf("marshal config updated outbox headers: %w", hdrErr)
		}
		if _, outErr := store.InsertMsgOutbox(txCtx, pg.InsertMsgOutboxParams{
			EventID:           eventID,
			StreamName:        mq.StreamEvtDomain,
			Subject:           "evt.config.updated",
			ContractDigest:    DefaultContractDigest,
			SchemaFingerprint: DefaultContractDigest,
			ContentType:       contentTypeProtobuf,
			HeadersJSON:       headersJSON,
			PayloadPB:         envBytes,
		}); outErr != nil && !pg.IsNotFound(outErr) {
			return fmt.Errorf("insert config updated outbox: %w", outErr)
		}
		return nil
	})
	if err != nil {
		return pg.OpsRuntimeConfig{}, fmt.Errorf("update runtime config tx: %w", err)
	}
	return saved, nil
}

// CanonicalizeJSON 将 JSON 规范化排序键以计算稳定 SHA-256 config_digest。
func CanonicalizeJSON(raw []byte) ([]byte, error) {
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("decode json: %w", err)
	}
	return marshalCanonical(parsed)
}

func marshalCanonical(v any) ([]byte, error) {
	switch typed := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var buf strings.Builder
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			kb, err := json.Marshal(k)
			if err != nil {
				return nil, fmt.Errorf("marshal json key: %w", err)
			}
			vb, err := marshalCanonical(typed[k])
			if err != nil {
				return nil, err
			}
			buf.Write(kb)
			buf.WriteByte(':')
			buf.Write(vb)
		}
		buf.WriteByte('}')
		return []byte(buf.String()), nil
	case []any:
		var buf strings.Builder
		buf.WriteByte('[')
		for i, item := range typed {
			if i > 0 {
				buf.WriteByte(',')
			}
			ib, err := marshalCanonical(item)
			if err != nil {
				return nil, err
			}
			buf.Write(ib)
		}
		buf.WriteByte(']')
		return []byte(buf.String()), nil
	default:
		b, err := json.Marshal(typed)
		if err != nil {
			return nil, fmt.Errorf("marshal json value: %w", err)
		}
		return b, nil
	}
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func taskToReceipt(task pg.OpsAsyncTask, traceID string) *common.AsyncTaskReceipt {
	return &common.AsyncTaskReceipt{
		TaskId:        task.TaskID,
		Scope:         task.Scope,
		Status:        mapAsyncTaskStatus(task.Status),
		AcceptedAtMs:  task.CreatedAt.UTC().UnixMilli(),
		CorrelationId: traceID,
	}
}

func mapAsyncTaskStatus(raw string) common.AsyncTaskStatus {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "accepted", "pending":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_PENDING
	case "running":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_RUNNING
	case "paused":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_PAUSED
	case "succeeded", "completed":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_SUCCEEDED
	case "failed":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_FAILED
	case "cancelled", "canceled":
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_CANCELLED
	default:
		return common.AsyncTaskStatus_ASYNC_TASK_STATUS_UNSPECIFIED
	}
}

// SafeErrorMessage 在忽略 pg.IsNotFound 时判定是否未命中记录。
func isUniqueOrNotFound(err error) bool {
	return errors.Is(err, pg.ErrNilTxFunc)
}

var _ = isUniqueOrNotFound
