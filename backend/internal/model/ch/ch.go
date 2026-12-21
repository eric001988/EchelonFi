// Package ch 提供 ClickHouse 批量写入与分区裁剪视图查询封装占位。
package ch

import "context"

// BatchWriter 定义显式列名批量写入契约。
type BatchWriter interface {
	Flush(ctx context.Context) error
}
