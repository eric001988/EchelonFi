// Package pg 提供 PostgreSQL 连接池与受控事务 UnitOfWork 封装。
// 严禁向外暴露裸 pgx.Tx 或 *pgxpool.Pool。
package pg

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"echelonfi/internal/model/internal/sqlcdb"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// DefaultDSN 为 0.0.2 独立 PostgreSQL 开发连接串。
	DefaultDSN = "postgres://echelonfi:echelonfi_dev_pass@127.0.0.1:25432/echelonfi?sslmode=disable" //nolint:gosec // 仅本地开发容器默认连接串，生产环境由 PG_DSN 注入
	// DefaultMaxConns 约束连接池最大连接数。
	DefaultMaxConns int32 = 16
	// DefaultMinConns 约束连接池最小热连接数。
	DefaultMinConns int32 = 2
	// DefaultHealthCheckPeriod 为连接池后台健康检查周期。
	DefaultHealthCheckPeriod = 30 * time.Second
	// DefaultMaxConnLifetime 为单连接最大存活时长。
	DefaultMaxConnLifetime = 30 * time.Minute
	// DefaultMaxConnIdleTime 为空闲连接最大保留时长。
	DefaultMaxConnIdleTime = 5 * time.Minute
	// DefaultConnectTimeout 为单次建连超时。
	DefaultConnectTimeout = 5 * time.Second
)

var (
	// ErrEmptyDSN 表示未配置 PostgreSQL DSN。
	ErrEmptyDSN = errors.New("postgres dsn is empty")
	// ErrNilTxFunc 表示 RunInTx 传入了空回调。
	ErrNilTxFunc = errors.New("transaction callback is nil")
)

type txContextKey struct{}

// UnitOfWork 定义受控事务边界。
type UnitOfWork interface {
	RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error
}

// Config 定义 PostgreSQL 连接池配置。
type Config struct {
	DSN               string
	MaxConns          int32
	MinConns          int32
	HealthCheckPeriod time.Duration
	MaxConnLifetime   time.Duration
	MaxConnIdleTime   time.Duration
	ConnectTimeout    time.Duration
}

// PoolStats 提供不暴露 pgxpool 内部类型的连接池观测快照。
type PoolStats struct {
	TotalConns    int32
	IdleConns     int32
	AcquiredConns int32
	MaxConns      int32
}

// LoadConfigFromEnv 从环境变量读取 PostgreSQL 配置。
// 支持 PG_DSN、PG_MAX_CONNS、PG_MIN_CONNS。
func LoadConfigFromEnv() Config {
	dsn := strings.TrimSpace(os.Getenv("PG_DSN"))
	if dsn == "" {
		dsn = DefaultDSN
	}
	maxConns := parseEnvPositiveInt32("PG_MAX_CONNS", DefaultMaxConns)
	minConns := parseEnvPositiveInt32("PG_MIN_CONNS", DefaultMinConns)
	if minConns > maxConns {
		minConns = maxConns
	}
	return Config{
		DSN:               dsn,
		MaxConns:          maxConns,
		MinConns:          minConns,
		HealthCheckPeriod: DefaultHealthCheckPeriod,
		MaxConnLifetime:   DefaultMaxConnLifetime,
		MaxConnIdleTime:   DefaultMaxConnIdleTime,
		ConnectTimeout:    DefaultConnectTimeout,
	}
}

func parseEnvPositiveInt32(key string, fallback int32) int32 {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	val, err := strconv.ParseInt(raw, 10, 32)
	if err != nil || val <= 0 {
		return fallback
	}
	return int32(val)
}

func (c Config) withDefaults() Config {
	if c.MaxConns <= 0 {
		c.MaxConns = DefaultMaxConns
	}
	if c.MinConns < 0 {
		c.MinConns = 0
	}
	if c.MinConns > c.MaxConns {
		c.MinConns = c.MaxConns
	}
	if c.HealthCheckPeriod <= 0 {
		c.HealthCheckPeriod = DefaultHealthCheckPeriod
	}
	if c.MaxConnLifetime <= 0 {
		c.MaxConnLifetime = DefaultMaxConnLifetime
	}
	if c.MaxConnIdleTime <= 0 {
		c.MaxConnIdleTime = DefaultMaxConnIdleTime
	}
	if c.ConnectTimeout <= 0 {
		c.ConnectTimeout = DefaultConnectTimeout
	}
	return c
}

// Store 封装 PostgreSQL 连接池、受控事务边界与 sqlcdb 查询门面。
// 不向外暴露任何裸 pgx.Tx 或 *pgxpool.Pool。
type Store struct {
	pool *pgxpool.Pool
	cfg  Config
}

var _ UnitOfWork = (*Store)(nil)

// Open 解析配置、创建 pgxpool 连接池并执行 Ping 探活。
func Open(ctx context.Context, cfg Config) (*Store, error) {
	cfg = cfg.withDefaults()
	cfg.DSN = strings.TrimSpace(cfg.DSN)
	if cfg.DSN == "" {
		return nil, ErrEmptyDSN
	}

	poolCfg, err := pgxpool.ParseConfig(cfg.DSN)
	if err != nil {
		return nil, fmt.Errorf("parse postgres dsn: %w", err)
	}
	poolCfg.MaxConns = cfg.MaxConns
	poolCfg.MinConns = cfg.MinConns
	poolCfg.HealthCheckPeriod = cfg.HealthCheckPeriod
	poolCfg.MaxConnLifetime = cfg.MaxConnLifetime
	poolCfg.MaxConnIdleTime = cfg.MaxConnIdleTime
	poolCfg.ConnConfig.ConnectTimeout = cfg.ConnectTimeout

	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("open postgres pool: %w", err)
	}
	if pingErr := pool.Ping(ctx); pingErr != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", pingErr)
	}
	return &Store{pool: pool, cfg: cfg}, nil
}

// Ping 执行轻量数据库连通性探测。
func (s *Store) Ping(ctx context.Context) error {
	if err := s.pool.Ping(ctx); err != nil {
		return fmt.Errorf("postgres ping: %w", err)
	}
	return nil
}

// Close 关闭底层连接池。
func (s *Store) Close() {
	s.pool.Close()
}

// Stats 返回连接池观测快照。
func (s *Store) Stats() PoolStats {
	st := s.pool.Stat()
	return PoolStats{
		TotalConns:    st.TotalConns(),
		IdleConns:     st.IdleConns(),
		AcquiredConns: st.AcquiredConns(),
		MaxConns:      st.MaxConns(),
	}
}

// Queries 返回自动感知 txCtx 的强类型 sqlcdb.Querier 门面。
// 若 ctx 携带活跃事务则自动绑定该事务连接，否则使用连接池。
func (s *Store) Queries(ctx context.Context) sqlcdb.Querier {
	if tx, ok := txFromContext(ctx); ok {
		return sqlcdb.New(tx)
	}
	return sqlcdb.New(s.pool)
}

// RunInTx 在受控事务边界内执行 fn，并通过私有 context key 向下传递事务连接。
// 若 ctx 已处于活跃事务内，自动使用 pgx SAVEPOINT 开启嵌套子事务，支持局部回滚。
func (s *Store) RunInTx(ctx context.Context, fn func(txCtx context.Context) error) (retErr error) {
	if fn == nil {
		return ErrNilTxFunc
	}

	var (
		tx  pgx.Tx
		err error
	)
	if parent, ok := txFromContext(ctx); ok {
		tx, err = parent.Begin(ctx)
		if err != nil {
			return fmt.Errorf("begin postgres savepoint: %w", err)
		}
	} else {
		tx, err = s.pool.Begin(ctx)
		if err != nil {
			return fmt.Errorf("begin postgres tx: %w", err)
		}
	}

	txCtx := context.WithValue(ctx, txContextKey{}, tx)
	committed := false
	defer func() {
		if r := recover(); r != nil {
			if rbErr := tx.Rollback(context.WithoutCancel(ctx)); rbErr != nil && !errors.Is(rbErr, pgx.ErrTxClosed) {
				panic(fmt.Errorf("%v (rollback error: %w)", r, rbErr))
			}
			panic(r)
		}
		if !committed {
			if rbErr := tx.Rollback(context.WithoutCancel(ctx)); rbErr != nil && !errors.Is(rbErr, pgx.ErrTxClosed) {
				if retErr == nil {
					retErr = fmt.Errorf("rollback postgres tx: %w", rbErr)
				} else {
					retErr = fmt.Errorf("%w (rollback: %w)", retErr, rbErr)
				}
			}
		}
	}()

	if fnErr := fn(txCtx); fnErr != nil {
		return fnErr
	}
	if commitErr := tx.Commit(ctx); commitErr != nil {
		return fmt.Errorf("commit postgres tx: %w", commitErr)
	}
	committed = true
	return nil
}

func txFromContext(ctx context.Context) (pgx.Tx, bool) {
	if ctx == nil {
		return nil, false
	}
	tx, ok := ctx.Value(txContextKey{}).(pgx.Tx)
	return tx, ok && tx != nil
}
