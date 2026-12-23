package archive

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestValidationAndHivePath(t *testing.T) {
	if _, _, err := HivePath(t.TempDir(), "market_trades;DROP TABLE x", "202611"); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("expected ErrInvalidIdentifier, got %v", err)
	}
	if _, _, err := HivePath(t.TempDir(), "market_trades_slice", "../../etc"); !errors.Is(err, ErrInvalidPartitionKey) {
		t.Fatalf("expected ErrInvalidPartitionKey, got %v", err)
	}
	rel, _, err := HivePath(t.TempDir(), "market_trades_slice", "202611")
	if err != nil {
		t.Fatalf("HivePath month failed: %v", err)
	}
	want := filepath.Join("market_trades_slice", "year=2026", "month=11", "data.parquet")
	if rel != want {
		t.Fatalf("rel = %q, want %q", rel, want)
	}
	relDay, _, err := HivePath(t.TempDir(), "market_trades_slice", "20261105")
	if err != nil {
		t.Fatalf("HivePath day failed: %v", err)
	}
	wantDay := filepath.Join("market_trades_slice", "year=2026", "month=11", "day=05", "data.parquet")
	if relDay != wantDay {
		t.Fatalf("relDay = %q, want %q", relDay, wantDay)
	}
}

func requireDuckDB(t *testing.T) string {
	t.Helper()
	bin, err := exec.LookPath(DefaultDuckDBBin)
	if err != nil {
		t.Skipf("duckdb CLI not found in PATH: %v", err)
	}
	return bin
}

func writeSampleParquet(t *testing.T, duckdbBin, dest string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	sql := "COPY (SELECT 1 AS id, 1730419200000 AS event_time_ms UNION ALL SELECT 2 AS id, 1730422800000 AS event_time_ms) TO '" + escapeSQLString(dest) + "' (FORMAT PARQUET);"
	cmd := exec.CommandContext(ctx, duckdbBin, "-c", sql)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("seed parquet failed: %v (%s)", err, string(out))
	}
}

type fakeExporter struct {
	duckdbBin string
	rows      int64
}

func (e fakeExporter) ExportRawParquet(_ context.Context, _, _, _, destRawPath string) (int64, error) {
	sql := "COPY (SELECT 1 AS id, 1730419200000 AS event_time_ms UNION ALL SELECT 2 AS id, 1730422800000 AS event_time_ms) TO '" + escapeSQLString(destRawPath) + "' (FORMAT PARQUET);"
	cmd := exec.Command(e.duckdbBin, "-c", sql)
	if out, err := cmd.CombinedOutput(); err != nil {
		return 0, errors.New(string(out))
	}
	return e.rows, nil
}

type fakeManifestStore struct {
	steps    []string
	verified bool
	failed   string
}

func (s *fakeManifestStore) CommitManifestAndVerifyOutbox(_ context.Context, _ ArchiveJob, _ ExportResult) error {
	s.steps = append(s.steps, "commit_manifest")
	s.verified = true
	return nil
}

func (s *fakeManifestStore) HasVerifiedManifest(_ context.Context, _, _, _ string) (bool, error) {
	s.steps = append(s.steps, "check_verified")
	return s.verified, nil
}

func (s *fakeManifestStore) MarkDropped(_ context.Context, _ ArchiveJob) error {
	s.steps = append(s.steps, "mark_dropped")
	return nil
}

func (s *fakeManifestStore) MarkFailed(_ context.Context, _ ArchiveJob, reason string) error {
	s.steps = append(s.steps, "mark_failed")
	s.failed = reason
	return nil
}

type fakeDropper struct {
	steps   []string
	dropped bool
	err     error
}

func (d *fakeDropper) DropPartition(_ context.Context, _, _, _ string) error {
	d.steps = append(d.steps, "drop_partition")
	if d.err != nil {
		return d.err
	}
	d.dropped = true
	return nil
}

func TestDuckDBExportVerifyAndCoordinatorProtocol(t *testing.T) {
	bin := requireDuckDB(t)
	root := t.TempDir()
	raw := filepath.Join(t.TempDir(), "raw.parquet")
	writeSampleParquet(t, bin, raw)

	arch := NewDuckDBArchiver(Config{
		DuckDBBin:        bin,
		ArchiveRoot:      root,
		CompressionLevel: 9,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. 直接导出与三项校验。
	res, tmpPath, err := arch.ExportToTempParquet(ctx, "market_trades_slice", "202611", raw, "event_time_ms", 2)
	if err != nil {
		t.Fatalf("ExportToTempParquet failed: %v", err)
	}
	defer func() { _ = os.Remove(tmpPath) }()
	if res.RowCountParquet != 2 || res.FileBytes <= 0 || len(res.FileSHA256) != 64 {
		t.Fatalf("unexpected export result: %+v", res)
	}
	if !res.HasEventTime || res.MinEventTimeMs != 1730419200000 || res.MaxEventTimeMs != 1730422800000 {
		t.Fatalf("unexpected event time bounds: %+v", res)
	}

	// 2. 行数不匹配应拒绝。
	if _, _, err = arch.ExportToTempParquet(ctx, "market_trades_slice", "202611", raw, "event_time_ms", 99); !errors.Is(err, ErrRowCountMismatch) {
		t.Fatalf("expected ErrRowCountMismatch, got %v", err)
	}

	// 3. 六步协议正常闭环。
	store := &fakeManifestStore{}
	dropper := &fakeDropper{}
	coord := NewCoordinator(arch, fakeExporter{duckdbBin: bin, rows: 2}, store, dropper)

	job := ArchiveJob{
		Database:         "echelonfi",
		Table:            "market_trades_slice",
		PartitionKey:     "202611",
		TimestampColumn:  "event_time_ms",
		MinAllowedTimeMs: 1730419200000,
		MaxAllowedTimeMs: 1730422800000,
		CheckTimeBounds:  true,
	}
	finalRes, err := coord.RunOnce(ctx, job)
	if err != nil {
		t.Fatalf("Coordinator.RunOnce failed: %v", err)
	}
	if _, statErr := os.Stat(finalRes.AbsHivePath); statErr != nil {
		t.Fatalf("expected final parquet at %s: %v", finalRes.AbsHivePath, statErr)
	}
	if !dropper.dropped {
		t.Fatalf("expected partition dropped")
	}
	wantSteps := []string{"commit_manifest", "check_verified", "mark_dropped"}
	if !slices.Equal(store.steps, wantSteps) {
		t.Fatalf("store steps = %v, want %v", store.steps, wantSteps)
	}

	// 4. 时间戳越界应拦截且绝不触发 DropPartition。
	store2 := &fakeManifestStore{}
	dropper2 := &fakeDropper{}
	coord2 := NewCoordinator(arch, fakeExporter{duckdbBin: bin, rows: 2}, store2, dropper2)
	badJob := job
	badJob.PartitionKey = "202612"
	badJob.MaxAllowedTimeMs = 1730419200001
	if _, err = coord2.RunOnce(ctx, badJob); !errors.Is(err, ErrTimeBoundsExceeded) {
		t.Fatalf("expected ErrTimeBoundsExceeded, got %v", err)
	}
	if dropper2.dropped || len(dropper2.steps) != 0 {
		t.Fatalf("DropPartition must not run on failed verification")
	}
}
