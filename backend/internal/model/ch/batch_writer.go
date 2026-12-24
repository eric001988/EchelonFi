package ch

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
)

const (
	// DefaultBatchSize 为单次 PrepareBatch 触发刷盘的默认条数（落在 500~2000 区间）。
	DefaultBatchSize = 1000
	// DefaultBufferCap 为有界 ring buffer 的默认最大容量。
	DefaultBufferCap = 4096
	// DefaultFlushInterval 为后台定时刷盘周期。
	DefaultFlushInterval = 250 * time.Millisecond
	// DefaultFlushTimeout 为单批写入超时上限。
	DefaultFlushTimeout = 10 * time.Second
	// DefaultMaxRetries 为停机 Flush 与单批发送失败时的默认重试次数。
	DefaultMaxRetries = 3
	// DefaultRetryBaseDelay 为指数退避初始间隔。
	DefaultRetryBaseDelay = 100 * time.Millisecond
)

var (
	// ErrInvalidInsertSQL 表示批写 SQL 未提供合法的显式列名列表。
	ErrInvalidInsertSQL = errors.New("clickhouse batch insert sql must specify explicit columns")
	// ErrNilBatchAppender 表示未提供批次行追加函数。
	ErrNilBatchAppender = errors.New("clickhouse batch appender is nil")
	// ErrNilBatchSender 表示未提供批次发送器。
	ErrNilBatchSender = errors.New("clickhouse batch sender is nil")
)

// BatchConfig 定义有界 ring buffer 批写器参数。
type BatchConfig struct {
	Query          string
	BufferCap      int
	BatchSize      int
	FlushInterval  time.Duration
	FlushTimeout   time.Duration
	MaxRetries     int
	RetryBaseDelay time.Duration
	// OnFlushError 可选回调：后台自动刷盘失败时触发告警或指标计数。
	OnFlushError func(error)
}

func (c BatchConfig) withDefaults() BatchConfig {
	if c.BatchSize <= 0 {
		c.BatchSize = DefaultBatchSize
	}
	if c.BufferCap <= 0 {
		c.BufferCap = DefaultBufferCap
	}
	if c.BufferCap < c.BatchSize {
		c.BufferCap = c.BatchSize
	}
	if c.FlushInterval <= 0 {
		c.FlushInterval = DefaultFlushInterval
	}
	if c.FlushTimeout <= 0 {
		c.FlushTimeout = DefaultFlushTimeout
	}
	if c.MaxRetries < 0 {
		c.MaxRetries = DefaultMaxRetries
	}
	if c.RetryBaseDelay <= 0 {
		c.RetryBaseDelay = DefaultRetryBaseDelay
	}
	return c
}

// BatchStats 反映批写器当前缓冲量、溢出丢弃量与已成功刷盘行数。
type BatchStats struct {
	Buffered int
	Dropped  uint64
	Flushed  uint64
}

// BatchAppender 将单行业务记录追加至 PrepareBatch 实例（列顺序须与显式列名严格一致）。
type BatchAppender[T any] func(batch driver.Batch, row T) error

// BatchSender 抽象单批写入动作，便于单元测试注入假实现。
type BatchSender[T any] interface {
	SendBatch(ctx context.Context, rows []T) error
}

// ClickHouseBatchSender 使用原生 PrepareBatch 按显式列名批量发送数据。
type ClickHouseBatchSender[T any] struct {
	conn     driver.Conn
	query    string
	appendFn BatchAppender[T]
}

// NewClickHouseBatchSender 校验显式列名 SQL 并创建原生 PrepareBatch 发送器。
func NewClickHouseBatchSender[T any](conn driver.Conn, query string, appendFn BatchAppender[T]) (*ClickHouseBatchSender[T], error) {
	if !hasExplicitColumns(query) {
		return nil, ErrInvalidInsertSQL
	}
	if appendFn == nil {
		return nil, ErrNilBatchAppender
	}
	return &ClickHouseBatchSender[T]{
		conn:     conn,
		query:    strings.TrimSpace(query),
		appendFn: appendFn,
	}, nil
}

// SendBatch 执行 PrepareBatch -> Append -> Send。
func (s *ClickHouseBatchSender[T]) SendBatch(ctx context.Context, rows []T) error {
	if len(rows) == 0 {
		return nil
	}
	batch, err := s.conn.PrepareBatch(ctx, s.query)
	if err != nil {
		return fmt.Errorf("prepare clickhouse batch: %w", err)
	}
	for i := range rows {
		if appendErr := s.appendFn(batch, rows[i]); appendErr != nil {
			if abortErr := batch.Abort(); abortErr != nil {
				return fmt.Errorf("append clickhouse batch row %d: %w (abort: %w)", i, appendErr, abortErr)
			}
			return fmt.Errorf("append clickhouse batch row %d: %w", i, appendErr)
		}
	}
	if sendErr := batch.Send(); sendErr != nil {
		return fmt.Errorf("send clickhouse batch (%d rows): %w", len(rows), sendErr)
	}
	return nil
}

// BuildExplicitInsertSQL 生成显式列名 INSERT INTO <table> (<col1>, <col2>, ...) SQL。
func BuildExplicitInsertSQL(table string, columns []string) (string, error) {
	trimmedTable := strings.TrimSpace(table)
	if trimmedTable == "" || len(columns) == 0 {
		return "", ErrInvalidInsertSQL
	}
	cols := make([]string, 0, len(columns))
	for _, col := range columns {
		c := strings.TrimSpace(col)
		if c == "" {
			return "", ErrInvalidInsertSQL
		}
		cols = append(cols, c)
	}
	return fmt.Sprintf("INSERT INTO %s (%s)", trimmedTable, strings.Join(cols, ", ")), nil
}

func hasExplicitColumns(query string) bool {
	upper := strings.ToUpper(strings.TrimSpace(query))
	if !strings.HasPrefix(upper, "INSERT INTO ") {
		return false
	}
	openIdx := strings.IndexByte(upper, '(')
	closeIdx := strings.IndexByte(upper, ')')
	if openIdx <= len("INSERT INTO ") || closeIdx <= openIdx+1 {
		return false
	}
	return strings.TrimSpace(upper[openIdx+1:closeIdx]) != ""
}

// RingBufferBatchWriter 是线程安全的有界环形缓冲批写器。
// 支持按批大小（建议 500~2000）或定时（默认 250ms）自动刷盘，停机 Flush 最多重试 3 次。
type RingBufferBatchWriter[T any] struct {
	cfg    BatchConfig
	sender BatchSender[T]

	mu    sync.Mutex
	buf   []T
	head  int
	tail  int
	count int

	flushMu  sync.Mutex
	signalCh chan struct{}
	stopCh   chan struct{}
	stopOnce sync.Once
	wg       sync.WaitGroup

	dropped atomic.Uint64
	flushed atomic.Uint64
}

// NewBatchWriter 创建基于 ClickHouse 原生 PrepareBatch 的有界环形缓冲批写器。
func NewBatchWriter[T any](conn driver.Conn, cfg BatchConfig, appendFn BatchAppender[T]) (*RingBufferBatchWriter[T], error) {
	sender, err := NewClickHouseBatchSender(conn, cfg.Query, appendFn)
	if err != nil {
		return nil, err
	}
	return NewRingBufferBatchWriter(cfg, sender)
}

// NewRingBufferBatchWriter 创建注入自定义 BatchSender 的有界环形缓冲批写器。
func NewRingBufferBatchWriter[T any](cfg BatchConfig, sender BatchSender[T]) (*RingBufferBatchWriter[T], error) {
	if sender == nil {
		return nil, ErrNilBatchSender
	}
	cfg = cfg.withDefaults()
	return &RingBufferBatchWriter[T]{
		cfg:      cfg,
		sender:   sender,
		buf:      make([]T, cfg.BufferCap),
		signalCh: make(chan struct{}, 1),
		stopCh:   make(chan struct{}),
	}, nil
}

// Enqueue 将一行记录写入有界环形缓冲。
// 若缓冲已满则覆盖最旧记录并递增 dropped 计数；达到 BatchSize 时异步唤醒刷盘。
func (w *RingBufferBatchWriter[T]) Enqueue(row T) (dropped bool) {
	w.mu.Lock()
	if w.count == len(w.buf) {
		w.buf[w.head] = row
		w.head = (w.head + 1) % len(w.buf)
		w.tail = w.head
		w.dropped.Add(1)
		dropped = true
	} else {
		w.buf[w.tail] = row
		w.tail = (w.tail + 1) % len(w.buf)
		w.count++
	}
	shouldNotify := w.count >= w.cfg.BatchSize
	w.mu.Unlock()

	if shouldNotify {
		select {
		case w.signalCh <- struct{}{}:
		default:
		}
	}
	return dropped
}

// Start 启动后台定时与阈值触发刷盘循环，直到 Close 或 ctx 取消。
func (w *RingBufferBatchWriter[T]) Start(ctx context.Context) {
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		ticker := time.NewTicker(w.cfg.FlushInterval)
		defer ticker.Stop()

		for {
			select {
			case <-w.stopCh:
				return
			case <-ctx.Done():
				return
			case <-w.signalCh:
				flushCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), w.cfg.FlushTimeout)
				if drainErr := w.drain(flushCtx, false); drainErr != nil && w.cfg.OnFlushError != nil {
					w.cfg.OnFlushError(drainErr)
				}
				cancel()
			case <-ticker.C:
				flushCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), w.cfg.FlushTimeout)
				if drainErr := w.drain(flushCtx, true); drainErr != nil && w.cfg.OnFlushError != nil {
					w.cfg.OnFlushError(drainErr)
				}
				cancel()
			}
		}
	}()
}

// Flush 排空当前缓冲区内全部记录，每批失败时按指数退避最多重试 MaxRetries（默认 3）次。
func (w *RingBufferBatchWriter[T]) Flush(ctx context.Context) error {
	return w.drain(ctx, true)
}

// Close 停止后台循环并执行停机排空 Flush(ctx)。
func (w *RingBufferBatchWriter[T]) Close(ctx context.Context) error {
	w.stopOnce.Do(func() { close(w.stopCh) })
	w.wg.Wait()
	return w.Flush(ctx)
}

// Stats 返回当前缓冲区计数、累计覆盖丢弃数与成功刷盘行数。
func (w *RingBufferBatchWriter[T]) Stats() BatchStats {
	w.mu.Lock()
	buffered := w.count
	w.mu.Unlock()
	return BatchStats{
		Buffered: buffered,
		Dropped:  w.dropped.Load(),
		Flushed:  w.flushed.Load(),
	}
}

func (w *RingBufferBatchWriter[T]) drain(ctx context.Context, flushAll bool) error {
	w.flushMu.Lock()
	defer w.flushMu.Unlock()

	for {
		batch := w.peekBatch(flushAll)
		if len(batch) == 0 {
			return nil
		}
		if err := w.sendWithRetry(ctx, batch); err != nil {
			// 发送失败时保留数据在环形缓冲区等待下次刷盘，避免静默蒸发在途批次。
			return err
		}
		w.advanceHead(len(batch))
		w.flushed.Add(uint64(len(batch)))
	}
}

func (w *RingBufferBatchWriter[T]) peekBatch(flushAll bool) []T {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.count == 0 {
		return nil
	}
	if !flushAll && w.count < w.cfg.BatchSize {
		return nil
	}

	n := w.cfg.BatchSize
	if n > w.count {
		n = w.count
	}
	batch := make([]T, n)
	for i := range n {
		batch[i] = w.buf[(w.head+i)%len(w.buf)]
	}
	return batch
}

func (w *RingBufferBatchWriter[T]) advanceHead(sent int) {
	w.mu.Lock()
	defer w.mu.Unlock()

	n := min(sent, w.count)
	var zero T
	for range n {
		w.buf[w.head] = zero
		w.head = (w.head + 1) % len(w.buf)
		w.count--
	}
}

func (w *RingBufferBatchWriter[T]) sendWithRetry(ctx context.Context, rows []T) error {
	attempts := 1 + w.cfg.MaxRetries
	var lastErr error
	for attempt := range attempts {
		err := w.sender.SendBatch(ctx, rows)
		if err == nil {
			return nil
		}
		lastErr = err
		if attempt == attempts-1 {
			break
		}
		delay := w.cfg.RetryBaseDelay * time.Duration(1<<attempt)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("flush retry aborted by context: %w (last send error: %w)", ctx.Err(), lastErr)
		case <-timer.C:
		}
	}
	return fmt.Errorf("flush failed after %d retries: %w", w.cfg.MaxRetries, lastErr)
}
