// Package pg 提供 PostgreSQL 连接池与受控事务 UnitOfWork 封装占位。
// 严禁向外暴露裸 pgx.Tx。
package pg

import "context"

// UnitOfWork 定义受控事务边界。
type UnitOfWork interface {
	RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error
}
