// Command import-prompt-cache 将旧版 gemini-decision-cache.jsonl 幂等导入 PG decision.prompt_cache。
// 仅保留精简 response_json（answers 与 usage），丢弃冗余 rawAnswers 与 sdkHttpResponse。
package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"          //nolint:depguard // 离线一次性 CLI 导入工具
	"github.com/jackc/pgx/v5/pgxpool"  //nolint:depguard // 离线一次性 CLI 导入工具
)

const (
	defaultInputPath = "docs/legacy-data-ref/gemini-decision-cache.jsonl"
	defaultPGDSN     = "postgres://echelonfi:echelonfi_dev_pass@127.0.0.1:25432/echelonfi?sslmode=disable" //nolint:gosec // 0.0.2 本地开发默认 DSN，可通过 --pg-dsn 或 PG_DSN 覆盖
	defaultBatchSize = 200
)

type legacyCacheEntry struct {
	ModelName        string  `json:"modelName"`
	QuestionsVersion string  `json:"questionsVersion"`
	PromptHash       string  `json:"promptHash"`
	RawResponseJSON  string  `json:"rawResponseJson"`
	LatencyMs        float64 `json:"latencyMs"`
	CachedAtMs       int64   `json:"cachedAtMs"`
}

type legacyResponsePayload struct {
	Answers json.RawMessage `json:"answers"`
	Usage   json.RawMessage `json:"usage"`
}

type compactResponse struct {
	Answers json.RawMessage `json:"answers"`
	Usage   json.RawMessage `json:"usage,omitempty"`
}

type cacheRow struct {
	PromptHash    string
	ModelName     string
	QuestionsHash string
	ResponseJSON  []byte
	LatencyMs     float64
	CachedAt      time.Time
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	if err := run(logger); err != nil {
		logger.Error("导入决策缓存失败", slog.String("error", err.Error()))
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	envDSN := os.Getenv("PG_DSN")
	if envDSN == "" {
		envDSN = defaultPGDSN
	}

	inputPath := flag.String("input", defaultInputPath, "输入 JSONL 文件路径")
	pgDSN := flag.String("pg-dsn", envDSN, "PostgreSQL 连接 DSN（默认读取环境变量 PG_DSN）")
	batchSize := flag.Int("batch-size", defaultBatchSize, "每批写入行数")
	dryRun := flag.Bool("dry-run", false, "仅解析校验，不写入数据库")
	flag.Parse()

	if *batchSize <= 0 {
		return fmt.Errorf("invalid batch-size: %d", *batchSize)
	}

	rows, err := loadRows(*inputPath)
	if err != nil {
		return err
	}

	if *dryRun {
		logger.Info("dry-run 解析完成",
			slog.Int("parsed", len(rows)),
			slog.String("input", *inputPath),
		)
		return nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	pool, err := pgxpool.New(ctx, *pgDSN)
	if err != nil {
		return fmt.Errorf("connect postgres: %w", err)
	}
	defer pool.Close()

	if pingErr := pool.Ping(ctx); pingErr != nil {
		return fmt.Errorf("ping postgres: %w", pingErr)
	}

	inserted, skipped, err := insertBatches(ctx, pool, rows, *batchSize)
	if err != nil {
		return err
	}

	logger.Info("导入完成",
		slog.String("input", *inputPath),
		slog.Int("total", len(rows)),
		slog.Int64("inserted", inserted),
		slog.Int64("skipped", skipped),
	)
	return nil
}

func loadRows(path string) (rows []cacheRow, retErr error) {
	f, err := os.Open(path) //nolint:gosec // 命令行显式传入路径
	if err != nil {
		return nil, fmt.Errorf("open input %s: %w", path, err)
	}
	defer func() {
		if closeErr := f.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close input %s: %w", path, closeErr)
		}
	}()

	scanner := bufio.NewScanner(f)
	// 单行原始响应可能较大，扩容至 4 MiB。
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	lineNo := 0
	for scanner.Scan() {
		lineNo++
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		row, parseErr := parseLegacyLine([]byte(line), lineNo)
		if parseErr != nil {
			return nil, parseErr
		}
		rows = append(rows, row)
	}
	if scanErr := scanner.Err(); scanErr != nil {
		return nil, fmt.Errorf("scan input %s: %w", path, scanErr)
	}
	return rows, nil
}

func parseLegacyLine(raw []byte, lineNo int) (cacheRow, error) {
	var entry legacyCacheEntry
	if err := json.Unmarshal(raw, &entry); err != nil {
		return cacheRow{}, fmt.Errorf("line %d unmarshal entry: %w", lineNo, err)
	}
	promptHash := strings.ToLower(strings.TrimSpace(entry.PromptHash))
	if len(promptHash) != 64 {
		return cacheRow{}, fmt.Errorf("line %d invalid promptHash length: %d", lineNo, len(promptHash))
	}
	modelName := strings.TrimSpace(entry.ModelName)
	if modelName == "" {
		return cacheRow{}, fmt.Errorf("line %d empty modelName", lineNo)
	}

	var payload legacyResponsePayload
	if err := json.Unmarshal([]byte(entry.RawResponseJSON), &payload); err != nil {
		return cacheRow{}, fmt.Errorf("line %d unmarshal rawResponseJson: %w", lineNo, err)
	}
	if len(payload.Answers) == 0 || string(payload.Answers) == "null" {
		return cacheRow{}, fmt.Errorf("line %d missing answers", lineNo)
	}

	var answersMap map[string]json.RawMessage
	if err := json.Unmarshal(payload.Answers, &answersMap); err != nil {
		return cacheRow{}, fmt.Errorf("line %d answers is not object: %w", lineNo, err)
	}
	if len(answersMap) == 0 {
		return cacheRow{}, fmt.Errorf("line %d empty answers object", lineNo)
	}

	questionsHash, err := computeQuestionsHash(answersMap, entry.QuestionsVersion)
	if err != nil {
		return cacheRow{}, fmt.Errorf("line %d compute questions_hash: %w", lineNo, err)
	}

	compact := compactResponse{
		Answers: payload.Answers,
	}
	if len(payload.Usage) > 0 && string(payload.Usage) != "null" {
		compact.Usage = payload.Usage
	}
	compactBytes, err := json.Marshal(compact)
	if err != nil {
		return cacheRow{}, fmt.Errorf("line %d marshal compact response: %w", lineNo, err)
	}

	cachedAt := time.Now().UTC()
	if entry.CachedAtMs > 0 {
		cachedAt = time.UnixMilli(entry.CachedAtMs).UTC()
	}

	return cacheRow{
		PromptHash:    promptHash,
		ModelName:     modelName,
		QuestionsHash: questionsHash,
		ResponseJSON:  compactBytes,
		LatencyMs:     entry.LatencyMs,
		CachedAt:      cachedAt,
	}, nil
}

func computeQuestionsHash(answers map[string]json.RawMessage, legacyTag string) (string, error) {
	keys := make([]string, 0, len(answers))
	for k := range answers {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	spec := struct {
		Keys      []string `json:"keys"`
		LegacyTag string   `json:"legacy_tag"`
	}{
		Keys:      keys,
		LegacyTag: strings.TrimSpace(legacyTag),
	}
	canonical, err := json.Marshal(spec)
	if err != nil {
		return "", fmt.Errorf("marshal canonical spec: %w", err)
	}
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:]), nil
}

func insertBatches(ctx context.Context, pool *pgxpool.Pool, rows []cacheRow, batchSize int) (int64, int64, error) {
	const insertSQL = `
INSERT INTO decision.prompt_cache (
    prompt_hash, model_name, questions_hash, response_json, latency_ms, cached_at
)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (prompt_hash, model_name, questions_hash) DO NOTHING
`
	var inserted, skipped int64
	for start := 0; start < len(rows); start += batchSize {
		end := min(start+batchSize, len(rows))
		batch := &pgx.Batch{}
		for _, r := range rows[start:end] {
			batch.Queue(insertSQL, r.PromptHash, r.ModelName, r.QuestionsHash, r.ResponseJSON, r.LatencyMs, r.CachedAt)
		}
		br := pool.SendBatch(ctx, batch)
		for range rows[start:end] {
			tag, err := br.Exec()
			if err != nil {
				closeErr := br.Close()
				return inserted, skipped, errors.Join(fmt.Errorf("exec batch insert: %w", err), closeErr)
			}
			if tag.RowsAffected() > 0 {
				inserted++
			} else {
				skipped++
			}
		}
		if err := br.Close(); err != nil {
			return inserted, skipped, fmt.Errorf("close batch: %w", err)
		}
	}
	return inserted, skipped, nil
}
