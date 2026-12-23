// Package archive 提供 DuckDB CLI 零 CGO 冷归档、Parquet 核对与六步原子协议接口。
// 本包为全仓唯一允许通过 os/exec 调用 duckdb CLI 的位置。
package archive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"echelonfi/internal/model/internal/sqlcdb"
	"echelonfi/internal/model/pg"
)

const (
	// DefaultDuckDBBin 为默认 DuckDB CLI 命令名。
	DefaultDuckDBBin = "duckdb"
	// DefaultCompressionCodec 为 Parquet 冷归档压缩算法。
	DefaultCompressionCodec = "ZSTD"
	// DefaultCompressionLevel 为 ZSTD 默认压缩等级。
	DefaultCompressionLevel int32 = 9
	// DefaultRowGroupSize 为 Parquet 默认行组大小。
	DefaultRowGroupSize = 100000
	// DefaultDatabase 为默认归档源库名。
	DefaultDatabase = "echelonfi"

	outboxStatusVerified = "verified"
	outboxStatusDropped  = "dropped"
	outboxStatusFailed   = "failed"
)

var (
	identPattern     = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	partitionPattern = regexp.MustCompile(`^\d{6}(\d{2})?$`)

	// ErrInvalidIdentifier 表示库名/表名/列名未通过白名单校验。
	ErrInvalidIdentifier = errors.New("invalid archive identifier")
	// ErrInvalidPartitionKey 表示分区键不是 YYYYMM 或 YYYYMMDD 格式。
	ErrInvalidPartitionKey = errors.New("invalid archive partition key")
	// ErrPathTraversal 表示归档路径越出配置的 ArchiveRoot。
	ErrPathTraversal = errors.New("archive path escapes root directory")
	// ErrRowCountMismatch 表示导出的 Parquet 行数与源行数不一致。
	ErrRowCountMismatch = errors.New("parquet row count mismatch")
	// ErrTimeBoundsExceeded 表示 Parquet 时间戳越出目标分区边界。
	ErrTimeBoundsExceeded = errors.New("parquet event time outside partition bounds")
	// ErrManifestNotVerified 表示 DROP PARTITION 前未找到已核对归档清单。
	ErrManifestNotVerified = errors.New("archive manifest is not verified")
)

// Archiver 定义按月冷归档与清单校验接口。
type Archiver interface {
	ArchivePartition(ctx context.Context, table, partition string) error
}

// Config 定义 DuckDB CLI 归档器配置。
type Config struct {
	DuckDBBin        string
	ArchiveRoot      string
	CompressionLevel int32
	RowGroupSize     int
}

func (c Config) withDefaults() Config {
	if strings.TrimSpace(c.DuckDBBin) == "" {
		c.DuckDBBin = DefaultDuckDBBin
	}
	if c.CompressionLevel <= 0 {
		c.CompressionLevel = DefaultCompressionLevel
	}
	if c.RowGroupSize <= 0 {
		c.RowGroupSize = DefaultRowGroupSize
	}
	return c
}

// ExportResult 描述单次 Parquet ZSTD 导出与三项强校验的结果。
type ExportResult struct {
	RelHivePath      string
	AbsHivePath      string
	FileBytes        int64
	FileSHA256       string
	RowCountSource   int64
	RowCountParquet  int64
	MinEventTimeMs   int64
	MaxEventTimeMs   int64
	HasEventTime     bool
	CompressionCodec string
	CompressionLevel int32
}

// ArchiveJob 描述待执行六步原子归档协议的单分区任务。
type ArchiveJob struct {
	OutboxID         pg.UUID
	Database         string
	Table            string
	PartitionKey     string
	TimestampColumn  string
	SourceRowCount   int64
	MinAllowedTimeMs int64
	MaxAllowedTimeMs int64
	CheckTimeBounds  bool
}

// SourceExporter 定义从 ClickHouse 只读导出原始临时 Parquet 的契约。
type SourceExporter interface {
	ExportRawParquet(ctx context.Context, database, table, partitionKey, destRawPath string) (sourceRows int64, err error)
}

// ManifestStore 定义对接 ops.archive_manifests 与 ops.ch_archive_outbox 的账本接口。
type ManifestStore interface {
	CommitManifestAndVerifyOutbox(ctx context.Context, job ArchiveJob, result ExportResult) error
	HasVerifiedManifest(ctx context.Context, database, table, partitionKey string) (bool, error)
	MarkDropped(ctx context.Context, job ArchiveJob) error
	MarkFailed(ctx context.Context, job ArchiveJob, reason string) error
}

// PartitionDropper 定义门禁式 DROP PARTITION 接口。
type PartitionDropper interface {
	DropPartition(ctx context.Context, database, table, partitionKey string) error
}

// ValidateIdentifier 校验库/表/列名白名单。
func ValidateIdentifier(ident string) error {
	if !identPattern.MatchString(ident) {
		return fmt.Errorf("%w: %q", ErrInvalidIdentifier, ident)
	}
	return nil
}

// ValidatePartitionKey 校验分区键格式（YYYYMM 或 YYYYMMDD）。
func ValidatePartitionKey(key string) error {
	if !partitionPattern.MatchString(key) {
		return fmt.Errorf("%w: %q", ErrInvalidPartitionKey, key)
	}
	return nil
}

// HivePath 根据表名与分区键生成 Hive Parquet 相对路径与受约束的绝对路径。
func HivePath(archiveRoot, table, partitionKey string) (relPath, absPath string, err error) {
	if err = ValidateIdentifier(table); err != nil {
		return "", "", err
	}
	if err = ValidatePartitionKey(partitionKey); err != nil {
		return "", "", err
	}
	cleanRoot, err := filepath.Abs(filepath.Clean(archiveRoot))
	if err != nil {
		return "", "", fmt.Errorf("resolve archive root: %w", err)
	}

	year := partitionKey[0:4]
	month := partitionKey[4:6]
	if len(partitionKey) == 8 {
		day := partitionKey[6:8]
		relPath = filepath.Join(table, "year="+year, "month="+month, "day="+day, "data.parquet")
	} else {
		relPath = filepath.Join(table, "year="+year, "month="+month, "data.parquet")
	}

	absPath = filepath.Clean(filepath.Join(cleanRoot, relPath))
	relCheck, relErr := filepath.Rel(cleanRoot, absPath)
	if relErr != nil || strings.HasPrefix(relCheck, "..") || filepath.IsAbs(relCheck) {
		return "", "", ErrPathTraversal
	}
	return relPath, absPath, nil
}

// DuckDBArchiver 通过 os/exec 调用预装 duckdb CLI 完成 Parquet ZSTD 导出与自检。
type DuckDBArchiver struct {
	cfg Config
}

// NewDuckDBArchiver 构造 DuckDB CLI 归档器。
func NewDuckDBArchiver(cfg Config) *DuckDBArchiver {
	return &DuckDBArchiver{cfg: cfg.withDefaults()}
}

// ExportToTempParquet 调用 duckdb CLI 将 rawSourceParquet 转压为 ZSTD 临时 Parquet，
// 并执行行数与可选时间戳边界核对及流式 SHA-256 计算（不执行最终 Rename，供事务协调器原子落盘）。
func (a *DuckDBArchiver) ExportToTempParquet(
	ctx context.Context,
	table, partitionKey, rawSourceParquet, tsCol string,
	expectedRows int64,
) (ExportResult, string, error) {
	relPath, absPath, err := HivePath(a.cfg.ArchiveRoot, table, partitionKey)
	if err != nil {
		return ExportResult{}, "", err
	}
	if tsCol != "" {
		if err = ValidateIdentifier(tsCol); err != nil {
			return ExportResult{}, "", err
		}
	}
	if err = os.MkdirAll(filepath.Dir(absPath), 0o750); err != nil {
		return ExportResult{}, "", fmt.Errorf("create archive dir: %w", err)
	}

	tmpPath := absPath + ".tmp"
	copySQL := fmt.Sprintf(
		"COPY (SELECT * FROM read_parquet('%s')) TO '%s' (FORMAT PARQUET, COMPRESSION %s, COMPRESSION_LEVEL %d, ROW_GROUP_SIZE %d);",
		escapeSQLString(rawSourceParquet),
		escapeSQLString(tmpPath),
		DefaultCompressionCodec,
		a.cfg.CompressionLevel,
		a.cfg.RowGroupSize,
	)
	if _, runErr := a.runDuckDB(ctx, "-c", copySQL); runErr != nil {
		return ExportResult{}, "", joinCleanupErr(fmt.Errorf("duckdb export parquet: %w", runErr), tmpPath)
	}

	rowCount, minTS, maxTS, hasTS, err := a.InspectParquet(ctx, tmpPath, tsCol)
	if err != nil {
		return ExportResult{}, "", joinCleanupErr(err, tmpPath)
	}
	if expectedRows >= 0 && rowCount != expectedRows {
		return ExportResult{}, "", joinCleanupErr(fmt.Errorf("%w: parquet=%d source=%d", ErrRowCountMismatch, rowCount, expectedRows), tmpPath)
	}

	digest, size, err := FileSHA256(tmpPath)
	if err != nil {
		return ExportResult{}, "", joinCleanupErr(err, tmpPath)
	}
	srcRows := rowCount
	if expectedRows >= 0 {
		srcRows = expectedRows
	}

	return ExportResult{
		RelHivePath:      relPath,
		AbsHivePath:      absPath,
		FileBytes:        size,
		FileSHA256:       digest,
		RowCountSource:   srcRows,
		RowCountParquet:  rowCount,
		MinEventTimeMs:   minTS,
		MaxEventTimeMs:   maxTS,
		HasEventTime:     hasTS,
		CompressionCodec: DefaultCompressionCodec,
		CompressionLevel: a.cfg.CompressionLevel,
	}, tmpPath, nil
}

type inspectRow struct {
	RowCount int64  `json:"row_count"`
	MinTS    *int64 `json:"min_ts"`
	MaxTS    *int64 `json:"max_ts"`
}

// InspectParquet 通过 duckdb CLI 自检 Parquet 文件行数与可选时间戳列最值。
func (a *DuckDBArchiver) InspectParquet(ctx context.Context, parquetPath, tsCol string) (count, minTS, maxTS int64, hasTS bool, err error) {
	if tsCol != "" {
		if err = ValidateIdentifier(tsCol); err != nil {
			return 0, 0, 0, false, err
		}
	}
	var query string
	if tsCol != "" {
		query = fmt.Sprintf(
			"SELECT count(*) AS row_count, CAST(min(%s) AS BIGINT) AS min_ts, CAST(max(%s) AS BIGINT) AS max_ts FROM read_parquet('%s');",
			tsCol, tsCol, escapeSQLString(parquetPath),
		)
	} else {
		query = fmt.Sprintf(
			"SELECT count(*) AS row_count FROM read_parquet('%s');",
			escapeSQLString(parquetPath),
		)
	}

	out, err := a.runDuckDB(ctx, "-json", "-c", query)
	if err != nil {
		return 0, 0, 0, false, fmt.Errorf("duckdb inspect parquet: %w", err)
	}
	var rows []inspectRow
	if err = json.Unmarshal(out, &rows); err != nil {
		return 0, 0, 0, false, fmt.Errorf("parse duckdb inspect output: %w", err)
	}
	if len(rows) == 0 {
		return 0, 0, 0, false, nil
	}
	r := rows[0]
	if r.MinTS != nil && r.MaxTS != nil {
		return r.RowCount, *r.MinTS, *r.MaxTS, true, nil
	}
	return r.RowCount, 0, 0, false, nil
}

func (a *DuckDBArchiver) runDuckDB(ctx context.Context, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, a.cfg.DuckDBBin, args...) //nolint:gosec // 二进制路径来自服务配置，SQL 参数已通过白名单正则校验与单引号转义
	output, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("run %s failed: %w (output: %s)", a.cfg.DuckDBBin, err, strings.TrimSpace(string(output)))
	}
	return output, nil
}

// FileSHA256 流式计算文件 SHA-256 小写 hex 摘要与字节数。
func FileSHA256(path string) (digest string, size int64, retErr error) {
	f, err := os.Open(path) //nolint:gosec // 调用方仅传入已受 ArchiveRoot 边界校验的文件路径
	if err != nil {
		return "", 0, fmt.Errorf("open file for sha256: %w", err)
	}
	defer func() {
		if closeErr := f.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close file for sha256: %w", closeErr)
		}
	}()

	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, fmt.Errorf("stream sha256: %w", err)
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func escapeSQLString(raw string) string {
	return strings.ReplaceAll(raw, "'", "''")
}

func joinCleanupErr(baseErr error, path string) error {
	if rmErr := os.Remove(path); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
		return fmt.Errorf("%w (cleanup %s: %w)", baseErr, path, rmErr)
	}
	return baseErr
}

func (c *Coordinator) failJob(ctx context.Context, job ArchiveJob, baseErr error) error {
	if mfErr := c.store.MarkFailed(ctx, job, baseErr.Error()); mfErr != nil {
		return fmt.Errorf("%w (mark failed: %w)", baseErr, mfErr)
	}
	return baseErr
}

// Coordinator 编排六步原子冷归档核对协议。
type Coordinator struct {
	duckdb   *DuckDBArchiver
	exporter SourceExporter
	store    ManifestStore
	dropper  PartitionDropper
}

// NewCoordinator 构造冷归档协议协调器。
func NewCoordinator(duckdb *DuckDBArchiver, exporter SourceExporter, store ManifestStore, dropper PartitionDropper) *Coordinator {
	return &Coordinator{
		duckdb:   duckdb,
		exporter: exporter,
		store:    store,
		dropper:  dropper,
	}
}

// RunOnce 严格执行六步原子归档协议：
// 1. 校验任务参数（认领由调用方/Outbox 调度器完成）；
// 2. 只读导出原始临时文件并用 DuckDB CLI 转压为 ZSTD-9 .tmp；
// 3. 三项强校验（行数一致、可选时间边界、流式 SHA-256）；
// 4. os.Rename 原子落盘并清理 .raw.tmp，单 PG 事务写入 ops.archive_manifests 并置 outbox=verified；
// 5. 强校验 ops.archive_manifests 已存在 verified 记录后执行门禁式 DROP PARTITION；
// 6. 回写 ch_partition_dropped=true 与 outbox=dropped。
func (c *Coordinator) RunOnce(ctx context.Context, job ArchiveJob) (res ExportResult, retErr error) {
	if strings.TrimSpace(job.Database) == "" {
		job.Database = DefaultDatabase
	}
	if err := ValidateIdentifier(job.Database); err != nil {
		return ExportResult{}, err
	}
	_, absPath, err := HivePath(c.duckdb.cfg.ArchiveRoot, job.Table, job.PartitionKey)
	if err != nil {
		return ExportResult{}, err
	}
	if err = os.MkdirAll(filepath.Dir(absPath), 0o750); err != nil {
		return ExportResult{}, fmt.Errorf("create archive dir: %w", err)
	}

	rawTmp := absPath + ".raw.tmp"
	defer func() {
		if rmErr := os.Remove(rawTmp); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) && retErr == nil {
			retErr = fmt.Errorf("remove raw temp parquet: %w", rmErr)
		}
	}()

	sourceRows, err := c.exporter.ExportRawParquet(ctx, job.Database, job.Table, job.PartitionKey, rawTmp)
	if err != nil {
		return ExportResult{}, c.failJob(ctx, job, fmt.Errorf("export raw parquet: %w", err))
	}
	if job.SourceRowCount > 0 {
		sourceRows = job.SourceRowCount
	}

	var tmpParquet string
	res, tmpParquet, err = c.duckdb.ExportToTempParquet(ctx, job.Table, job.PartitionKey, rawTmp, job.TimestampColumn, sourceRows)
	if err != nil {
		return ExportResult{}, c.failJob(ctx, job, err)
	}
	if job.CheckTimeBounds && res.HasEventTime {
		if res.MinEventTimeMs < job.MinAllowedTimeMs || res.MaxEventTimeMs > job.MaxAllowedTimeMs {
			boundErr := fmt.Errorf("%w: [%d,%d] outside [%d,%d]",
				ErrTimeBoundsExceeded, res.MinEventTimeMs, res.MaxEventTimeMs, job.MinAllowedTimeMs, job.MaxAllowedTimeMs)
			return ExportResult{}, c.failJob(ctx, job, joinCleanupErr(boundErr, tmpParquet))
		}
	}

	if renameErr := os.Rename(tmpParquet, res.AbsHivePath); renameErr != nil {
		return ExportResult{}, c.failJob(ctx, job, joinCleanupErr(fmt.Errorf("atomic rename archive parquet: %w", renameErr), tmpParquet))
	}
	if rmErr := os.Remove(rawTmp); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
		return ExportResult{}, c.failJob(ctx, job, fmt.Errorf("remove raw temp parquet: %w", rmErr))
	}

	if err = c.store.CommitManifestAndVerifyOutbox(ctx, job, res); err != nil {
		return ExportResult{}, c.failJob(ctx, job, fmt.Errorf("commit archive manifest: %w", err))
	}

	verified, err := c.store.HasVerifiedManifest(ctx, job.Database, job.Table, job.PartitionKey)
	if err != nil {
		return ExportResult{}, c.failJob(ctx, job, fmt.Errorf("check verified manifest: %w", err))
	}
	if !verified {
		return ExportResult{}, c.failJob(ctx, job, ErrManifestNotVerified)
	}

	if err = c.dropper.DropPartition(ctx, job.Database, job.Table, job.PartitionKey); err != nil {
		return ExportResult{}, c.failJob(ctx, job, fmt.Errorf("drop archived partition: %w", err))
	}
	if err = c.store.MarkDropped(ctx, job); err != nil {
		return ExportResult{}, fmt.Errorf("mark archive manifest dropped: %w", err)
	}
	return res, nil
}

// PGManifestStore 基于 *pg.Store 实现 ops.archive_manifests 与 ops.ch_archive_outbox 单事务记账。
type PGManifestStore struct {
	pgStore *pg.Store
}

var _ ManifestStore = (*PGManifestStore)(nil)

// NewPGManifestStore 构造 PostgreSQL 归档清单存储实现。
func NewPGManifestStore(pgStore *pg.Store) *PGManifestStore {
	return &PGManifestStore{pgStore: pgStore}
}

// CommitManifestAndVerifyOutbox 在单 PG 事务内写入 ops.archive_manifests 并更新 outbox 为 verified。
func (s *PGManifestStore) CommitManifestAndVerifyOutbox(ctx context.Context, job ArchiveJob, result ExportResult) error {
	if err := s.pgStore.RunInTx(ctx, func(txCtx context.Context) error {
		q := s.pgStore.Queries(txCtx)
		var minTS, maxTS pg.Int8
		if result.HasEventTime {
			minTS = pg.Int8FromInt64(result.MinEventTimeMs)
			maxTS = pg.Int8FromInt64(result.MaxEventTimeMs)
		}
		_, err := q.InsertArchiveManifest(txCtx, sqlcdb.InsertArchiveManifestParams{
			ChDatabase:       job.Database,
			TableName:        job.Table,
			PartitionKey:     job.PartitionKey,
			HivePath:         result.RelHivePath,
			FileSha256:       result.FileSHA256,
			FileBytes:        result.FileBytes,
			RowCountSource:   result.RowCountSource,
			RowCountParquet:  result.RowCountParquet,
			CompressionCodec: result.CompressionCodec,
			CompressionLevel: result.CompressionLevel,
			MinEventTimeMs:   minTS,
			MaxEventTimeMs:   maxTS,
		})
		if err != nil && !pg.IsNotFound(err) {
			return fmt.Errorf("insert archive manifest: %w", err)
		}
		if job.OutboxID.Valid {
			_, err = q.UpdateChArchiveOutboxStatus(txCtx, sqlcdb.UpdateChArchiveOutboxStatusParams{
				ID:             job.OutboxID,
				Status:         outboxStatusVerified,
				ArchivedRows:   pg.Int8FromInt64(result.RowCountParquet),
				FileBytes:      pg.Int8FromInt64(result.FileBytes),
				ChecksumSha256: pg.TextFromString(result.FileSHA256),
			})
			if err != nil {
				return fmt.Errorf("update archive outbox verified: %w", err)
			}
		}
		return nil
	}); err != nil {
		return fmt.Errorf("commit manifest tx: %w", err)
	}
	return nil
}

// HasVerifiedManifest 检查指定分区是否已在 ops.archive_manifests 存在已核对记录。
func (s *PGManifestStore) HasVerifiedManifest(ctx context.Context, database, table, partitionKey string) (bool, error) {
	_, err := s.pgStore.Queries(ctx).GetVerifiedArchiveManifest(ctx, sqlcdb.GetVerifiedArchiveManifestParams{
		ChDatabase:   database,
		TableName:    table,
		PartitionKey: partitionKey,
	})
	if pg.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("get verified archive manifest: %w", err)
	}
	return true, nil
}

// MarkDropped 在单 PG 事务内回写 ch_partition_dropped=true 与 outbox=dropped。
func (s *PGManifestStore) MarkDropped(ctx context.Context, job ArchiveJob) error {
	if err := s.pgStore.RunInTx(ctx, func(txCtx context.Context) error {
		q := s.pgStore.Queries(txCtx)
		if _, err := q.MarkArchiveManifestDropped(txCtx, sqlcdb.MarkArchiveManifestDroppedParams{
			ChDatabase:   job.Database,
			TableName:    job.Table,
			PartitionKey: job.PartitionKey,
		}); err != nil {
			return fmt.Errorf("mark archive manifest dropped: %w", err)
		}
		if job.OutboxID.Valid {
			if _, err := q.UpdateChArchiveOutboxStatus(txCtx, sqlcdb.UpdateChArchiveOutboxStatusParams{
				ID:     job.OutboxID,
				Status: outboxStatusDropped,
			}); err != nil {
				return fmt.Errorf("update archive outbox dropped: %w", err)
			}
		}
		return nil
	}); err != nil {
		return fmt.Errorf("mark dropped tx: %w", err)
	}
	return nil
}

// MarkFailed 将失败原因回写至 ops.ch_archive_outbox，保留源分区待退避重试。
func (s *PGManifestStore) MarkFailed(ctx context.Context, job ArchiveJob, reason string) error {
	if !job.OutboxID.Valid {
		return nil
	}
	if _, err := s.pgStore.Queries(ctx).UpdateChArchiveOutboxStatus(ctx, sqlcdb.UpdateChArchiveOutboxStatusParams{
		ID:        job.OutboxID,
		Status:    outboxStatusFailed,
		LastError: pg.OptionalText(reason),
	}); err != nil {
		return fmt.Errorf("update archive outbox failed: %w", err)
	}
	return nil
}
