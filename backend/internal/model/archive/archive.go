// Package archive 提供 DuckDB CLI 零 CGO 冷归档与 Parquet 清单契约。
// 本包为全仓唯一允许通过 os/exec 调用 duckdb CLI 的位置。
package archive

import "context"

// Archiver 定义按月冷归档与清单校验接口占位。
type Archiver interface {
	ArchivePartition(ctx context.Context, table, partition string) error
}
