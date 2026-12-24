package pg

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
)

// 便捷类型别名，方便上层调用时避免直接导入 pgx/v5 子包。
type (
	// UUID 对应 PostgreSQL uuid 列。
	UUID = pgtype.UUID
	// Text 对应 PostgreSQL 可空 text 列。
	Text = pgtype.Text
	// Int4 对应 PostgreSQL 可空 integer 列。
	Int4 = pgtype.Int4
	// Int8 对应 PostgreSQL 可空 bigint 列。
	Int8 = pgtype.Int8
	// Bool 对应 PostgreSQL 可空 boolean 列。
	Bool = pgtype.Bool
	// Timestamptz 对应 PostgreSQL 可空 timestamptz 列。
	Timestamptz = pgtype.Timestamptz
)

const (
	sqlStateUniqueViolation     = "23505"
	sqlStateForeignKeyViolation = "23503"
)

// UUIDFromString 解析标准 UUID 字符串。
func UUIDFromString(raw string) (UUID, error) {
	var id UUID
	if err := id.Scan(strings.TrimSpace(raw)); err != nil {
		return UUID{}, fmt.Errorf("parse uuid %q: %w", raw, err)
	}
	return id, nil
}

// UUIDString 将合法 UUID 格式化为标准小写字符串，空值返回空串。
func UUIDString(id UUID) string {
	if !id.Valid {
		return ""
	}
	return id.String()
}

// TextFromString 构造非空 Text 值。
func TextFromString(s string) Text {
	return Text{String: s, Valid: true}
}

// OptionalText 在字符串非空白时构造合法 Text，否则构造 NULL。
func OptionalText(s string) Text {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return Text{}
	}
	return Text{String: trimmed, Valid: true}
}

// Int8FromInt64 构造合法 Int8 值。
func Int8FromInt64(v int64) Int8 {
	return Int8{Int64: v, Valid: true}
}

// TimestamptzFromTime 构造合法 UTC Timestamptz 值。
func TimestamptzFromTime(t time.Time) Timestamptz {
	return Timestamptz{Time: t.UTC(), Valid: true}
}

// ErrNotFound 对外暴露统一未命中哨兵错误，避免业务层或测试层直接导入 pgx 驱动。
var ErrNotFound = pgx.ErrNoRows

// IsNotFound 判断错误是否为未查到记录（pgx.ErrNoRows）。
func IsNotFound(err error) bool {
	return errors.Is(err, pgx.ErrNoRows)
}

// SQLState 提取 PostgreSQL 错误码；非 PgError 返回空串。
func SQLState(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

// IsUniqueViolation 判断错误是否为唯一键冲突（SQLSTATE 23505）。
func IsUniqueViolation(err error) bool {
	return SQLState(err) == sqlStateUniqueViolation
}

// IsForeignKeyViolation 判断错误是否为外键约束冲突（SQLSTATE 23503）。
func IsForeignKeyViolation(err error) bool {
	return SQLState(err) == sqlStateForeignKeyViolation
}
