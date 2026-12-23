// Package model 是 L5 唯一存储与消息驱动门面。
// 除本包及其子包外，其余层严禁直接引入 PG/CH/Valkey/NATS 驱动。
package model

import (
	"context"
	"errors"
)

var (
	// ErrConflict 表示唯一键或乐观锁状态冲突。
	ErrConflict = errors.New("storage conflict")
	// ErrStaleFence 表示持有已过期的租约 Fencing Token。
	ErrStaleFence = errors.New("stale fence token")
	// ErrDraining 表示模型组件正处于优雅排水阶段，不再接受新工作。
	ErrDraining = errors.New("component draining")
)

// Drainer 表示支持优雅排水的资源组件。
type Drainer interface {
	Drain(ctx context.Context) error
}
