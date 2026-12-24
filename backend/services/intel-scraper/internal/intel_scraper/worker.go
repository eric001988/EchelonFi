package intel_scraper

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/internal/model"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/metrics"
	"echelonfi/pkg/netpool"
	"github.com/google/uuid"
)

// IntelRuntimeConfigNamespace 为 ops.runtime_configs 中情报采集热调参数命名空间。
const IntelRuntimeConfigNamespace = "collector.intel.runtime"

type intelRuntimeOverrides struct {
	Concurrency          *int     `json:"concurrency,omitempty"`
	HTTPProxyPool        []string `json:"http_proxy_pool,omitempty"`
	HTTPProxyCooldownSec *int     `json:"http_proxy_cooldown_sec,omitempty"`
}

type runtimeConfigGetter interface {
	GetActiveRuntimeConfigJSON(ctx context.Context, namespace string) ([]byte, error)
}

// Worker 管理情报抓取并发池、atomic.Pointer 热更新配置快照、有界批写缓冲与优雅排水。
type Worker struct {
	cfg           Config
	deps          Deps
	logger        *slog.Logger
	customClient  bool
	clientPtr     atomic.Pointer[http.Client]
	concurrency   atomic.Int32
	lastRTCDigest atomic.Value

	runtimeCfg atomic.Pointer[RuntimeConfig]

	dedupMu    sync.Mutex
	dedupSeen  map[string]struct{}
	dedupOrder []string

	bufMu    sync.Mutex
	mediaBuf []MediaItem
	eventBuf []AssetCategoryEvent
	macroBuf []MacroIndexItem

	pollMu     sync.Mutex
	lastPolled map[string]time.Time

	draining atomic.Bool
	wg       sync.WaitGroup

	mRuns      *metrics.Counter
	mWritten   *metrics.Counter
	mDedup     *metrics.Counter
	mErrors    *metrics.Counter
	mReloads   *metrics.Counter
	mSourcesUp *metrics.Gauge
}

// New 创建可测试、可装配的 intel-scraper Worker 实例。
func New(cfg Config, deps Deps, logger *slog.Logger) *Worker {
	cfg = cfg.withDefaults()
	if logger == nil {
		logger = slog.Default()
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	customClient := deps.HTTPClient != nil
	client := deps.HTTPClient
	if client == nil {
		if poolCfg, poolErr := netpool.LoadFromEnv("INTEL_SCRAPER_HTTP_PROXY_POOL"); poolErr == nil && poolCfg.Enabled() {
			poolCfg.DialContext = NewSafeDialContext(cfg.HTTPTimeout, cfg.AllowPrivateHosts)
			poolCfg.CheckRedirect = newSafeCheckRedirect(cfg.AllowPrivateHosts)
			if pooled, cliErr := netpool.NewHTTPClient(cfg.HTTPTimeout, poolCfg); cliErr == nil {
				client = pooled
				logger.Info("intel-scraper proxy pool enabled", slog.String("proxy_pool", poolCfg.Summary()))
			} else {
				logger.Warn("init intel-scraper proxy pool failed, falling back to direct", slog.String("error", cliErr.Error()))
			}
		}
		if client == nil {
			client = newDirectSafeClient(cfg)
		}
	}

	w := &Worker{
		cfg:          cfg,
		deps:         deps,
		logger:       logger,
		customClient: customClient,
		dedupSeen:    make(map[string]struct{}, 256),
		dedupOrder:   make([]string, 0, 256),
		mediaBuf:     make([]MediaItem, 0, cfg.BatchSize),
		eventBuf:     make([]AssetCategoryEvent, 0, cfg.BatchSize),
		macroBuf:     make([]MacroIndexItem, 0, 16),
		lastPolled:   make(map[string]time.Time),
	}
	w.clientPtr.Store(client)
	w.concurrency.Store(int32(max(cfg.Concurrency, 1))) //nolint:gosec // 并发数范围 1..32
	if deps.Metrics != nil {
		w.mRuns = deps.Metrics.Counter("intel_scrape_runs_total", "情报抓取轮次总数")
		w.mWritten = deps.Metrics.Counter("intel_items_written_total", "情报写入 CH 总条数")
		w.mDedup = deps.Metrics.Counter("intel_items_dedup_skipped_total", "情报去重跳过条数")
		w.mErrors = deps.Metrics.Counter("intel_scrape_errors_total", "情报抓取失败总次数")
		w.mReloads = deps.Metrics.Counter("intel_config_reloads_total", "情报热更新配置重载次数")
		w.mSourcesUp = deps.Metrics.Gauge("intel_enabled_sources", "当前启用情报源数量")
	}
	w.runtimeCfg.Store(CompileRuntimeConfig(cfg.Network, nil, nil, nil, deps.Now()))
	return w
}

// CurrentConfig 返回当前不可变运行时配置快照（零锁原子读）。
func (w *Worker) CurrentConfig() *RuntimeConfig {
	return w.runtimeCfg.Load()
}

// SetRuntimeConfig 直接原子替换配置快照（供单测与热更新调用）。
func (w *Worker) SetRuntimeConfig(rc *RuntimeConfig) {
	if rc == nil {
		return
	}
	w.runtimeCfg.Store(rc)
	if w.mSourcesUp != nil {
		enabled := int64(0)
		for _, s := range rc.Sources {
			if s.Enabled {
				enabled++
			}
		}
		w.mSourcesUp.Set(enabled)
	}
	if w.mReloads != nil {
		w.mReloads.Inc()
	}
}

// ReloadConfig 从 PG ConfigLoader 重新加载源、分类与别名快照并原子切换。
func (w *Worker) ReloadConfig(ctx context.Context) (*RuntimeConfig, error) {
	if w.deps.ConfigLoader == nil {
		return w.runtimeCfg.Load(), nil
	}
	sources, err := w.deps.ConfigLoader.ListSources(ctx)
	if err != nil {
		return nil, fmt.Errorf("load intel sources: %w", err)
	}
	categories, err := w.deps.ConfigLoader.ListActiveCategories(ctx)
	if err != nil {
		return nil, fmt.Errorf("load intel categories: %w", err)
	}
	aliases, err := w.deps.ConfigLoader.ListActiveAssetAliases(ctx, w.cfg.Network)
	if err != nil {
		return nil, fmt.Errorf("load intel asset aliases: %w", err)
	}

	next := CompileRuntimeConfig(w.cfg.Network, sources, categories, aliases, w.deps.Now())
	cur := w.runtimeCfg.Load()
	changed := cur == nil || cur.ConfigDigest != next.ConfigDigest
	if changed {
		w.SetRuntimeConfig(next)
	}
	w.reloadIntelRuntimeOverrides(ctx)
	if changed {
		w.logger.Info("intel runtime config reloaded",
			slog.String("config_digest", next.ConfigDigest),
			slog.String("classifier_hash", next.ClassifierHash),
			slog.Int("sources", len(next.Sources)),
			slog.Int("categories", len(next.Categories)),
			slog.Int("aliases", len(next.Aliases)),
			slog.Int("concurrency", int(w.concurrency.Load())),
		)
	}
	return next, nil
}

func newDirectSafeClient(cfg Config) *http.Client {
	transport := &http.Transport{
		DialContext:           NewSafeDialContext(cfg.HTTPTimeout, cfg.AllowPrivateHosts),
		MaxIdleConns:          32,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       25 * time.Second,
		ResponseHeaderTimeout: cfg.HTTPTimeout,
	}
	return &http.Client{
		Timeout:       cfg.HTTPTimeout,
		Transport:     transport,
		CheckRedirect: newSafeCheckRedirect(cfg.AllowPrivateHosts),
	}
}

func newSafeCheckRedirect(allowPrivateHosts bool) func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= 3 {
			return fmt.Errorf("%w: too many redirects", ErrUnsafeURL)
		}
		if len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && strings.EqualFold(req.URL.Scheme, "http") {
			return fmt.Errorf("%w: https to http downgrade forbidden", ErrUnsafeURL)
		}
		_, err := ValidateSourceURL(req.URL.String(), allowPrivateHosts)
		return err
	}
}

func (w *Worker) reloadIntelRuntimeOverrides(ctx context.Context) {
	getter, ok := w.deps.ConfigLoader.(runtimeConfigGetter)
	if !ok {
		return
	}
	raw, err := getter.GetActiveRuntimeConfigJSON(ctx, IntelRuntimeConfigNamespace)
	if err != nil {
		w.logger.Warn("load intel runtime overrides failed", slog.String("error", err.Error()))
		return
	}
	if len(raw) == 0 {
		return
	}
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:8])
	if prev, _ := w.lastRTCDigest.Load().(string); prev == digest {
		return
	}
	var ov intelRuntimeOverrides
	if err = json.Unmarshal(raw, &ov); err != nil {
		w.logger.Warn("decode intel runtime overrides failed", slog.String("error", err.Error()))
		return
	}
	if ov.Concurrency != nil && *ov.Concurrency >= 1 && *ov.Concurrency <= 32 {
		w.concurrency.Store(int32(*ov.Concurrency)) //nolint:gosec // 已校验范围 1..32
	}
	proxySummary := "unchanged"
	if !w.customClient && ov.HTTPProxyPool != nil {
		if len(ov.HTTPProxyPool) == 0 {
			if old := w.clientPtr.Swap(newDirectSafeClient(w.cfg)); old != nil {
				old.CloseIdleConnections()
			}
			proxySummary = "direct"
		} else {
			cd := netpool.DefaultCooldown
			if ov.HTTPProxyCooldownSec != nil && *ov.HTTPProxyCooldownSec > 0 {
				cd = time.Duration(*ov.HTTPProxyCooldownSec) * time.Second
			}
			poolCfg := netpool.Config{
				Endpoints:     ov.HTTPProxyPool,
				Cooldown:      cd,
				DialContext:   NewSafeDialContext(w.cfg.HTTPTimeout, w.cfg.AllowPrivateHosts),
				CheckRedirect: newSafeCheckRedirect(w.cfg.AllowPrivateHosts),
			}
			if pooled, cliErr := netpool.NewHTTPClient(w.cfg.HTTPTimeout, poolCfg); cliErr == nil {
				if old := w.clientPtr.Swap(pooled); old != nil {
					old.CloseIdleConnections()
				}
				proxySummary = poolCfg.Summary()
			} else {
				w.logger.Warn("hot reload intel proxy pool failed", slog.String("error", cliErr.Error()))
			}
		}
	}
	w.lastRTCDigest.Store(digest)
	w.logger.Info("intel runtime overrides hot reloaded",
		slog.String("override_digest", digest),
		slog.Int("concurrency", int(w.concurrency.Load())),
		slog.String("proxy_pool", proxySummary),
	)
}

// ScrapeOnce 执行一轮受控并发抓取，返回统计汇总。
func (w *Worker) ScrapeOnce(ctx context.Context, cmd ScrapeCommand) (ScrapeReport, error) {
	if w.draining.Load() {
		return ScrapeReport{}, model.ErrDraining
	}
	if w.mRuns != nil {
		w.mRuns.Inc()
	}
	rc := w.runtimeCfg.Load()
	targets := selectSources(rc.Sources, cmd.SourceKeys)
	if len(targets) == 0 {
		return ScrapeReport{}, nil
	}

	type sourceResult struct {
		source  SourceConfig
		entries []RawEntry
		err     error
	}

	jobs := make(chan SourceConfig, len(targets))
	results := make(chan sourceResult, len(targets))
	for _, src := range targets {
		jobs <- src
	}
	close(jobs)

	workerCount := min(max(int(w.concurrency.Load()), 1), len(targets))
	httpClient := w.clientPtr.Load()
	var poolWG sync.WaitGroup
	for range workerCount {
		poolWG.Add(1)
		go func() {
			defer poolWG.Done()
			for src := range jobs {
				if ctx.Err() != nil {
					results <- sourceResult{source: src, err: ctx.Err()}
					continue
				}
				entries, fetchErr := FetchSource(ctx, httpClient, src, w.cfg)
				results <- sourceResult{source: src, entries: entries, err: fetchErr}
			}
		}()
	}
	poolWG.Wait()
	close(results)

	nowMs := w.deps.Now().UTC().UnixMilli()
	var report ScrapeReport
	var publishQueue []IntelIngestedEvent
	var errs []error

	for res := range results {
		report.SourcesAttempted++
		if res.err != nil {
			report.SourcesFailed++
			if w.mErrors != nil {
				w.mErrors.Inc()
			}
			errs = append(errs, fmt.Errorf("source %s: %w", res.source.SourceKey, res.err))
			w.updateHealthBestEffort(ctx, res.source.SourceKey, false, 0, res.err.Error())
			continue
		}
		report.SourcesSucceeded++
		report.RawFetched += len(res.entries)

		var syncedCount int64
		for _, entry := range res.entries {
			if entry.IsMacroIndex {
				dedupKey := "macro:" + entry.SourceItemID
				if !w.markSeen(dedupKey) {
					report.DedupSkipped++
					if w.mDedup != nil {
						w.mDedup.Inc()
					}
					continue
				}
				pubMs := entry.PublishedAtMs
				if pubMs <= 0 {
					pubMs = nowMs
				}
				lag := res.source.PubLagMs
				if lag <= 0 {
					lag = defaultPubLagMs
				}
				macro := MacroIndexItem{
					IndexName:              entry.IndexName,
					ValueNum:               entry.IndexValue,
					Classification:         entry.Classification,
					PublishedAtMs:          pubMs,
					IngestedAtMs:           nowMs,
					EffectiveAvailableAtMs: max(pubMs+lag, nowMs),
					IsBackfilled:           boolToUint8(cmd.Backfill),
					Source:                 res.source.SourceKey,
				}
				w.enqueueMacro(macro)
				syncedCount++
				continue
			}

			item, events := BuildMediaItemAndEvents(res.source, entry, rc, nowMs, cmd.Backfill)
			if !w.markSeen("media:" + item.ItemID) {
				report.DedupSkipped++
				if w.mDedup != nil {
					w.mDedup.Inc()
				}
				continue
			}
			w.enqueueMedia(item, events)
			publishQueue = append(publishQueue, IntelIngestedEvent{
				ItemID:                 item.ItemID,
				Source:                 item.Source,
				SourceCategory:         item.SourceCategory,
				EventCategory:          item.EventCategory,
				ImpactScope:            item.ImpactScope,
				PrimaryAsset:           item.PrimaryAsset,
				AssetClass:             item.AssetClass,
				SeverityLevel:          item.SeverityLevel,
				SentimentScore:         item.SentimentScore,
				AssetTags:              slices.Clone(item.AssetTags),
				PublishedAtMs:          item.PublishedAtMs,
				IngestedAtMs:           item.IngestedAtMs,
				EffectiveAvailableAtMs: item.EffectiveAvailableAtMs,
				ClassifierHash:         item.ClassifierHash,
			})
			syncedCount++
		}
		w.updateHealthBestEffort(ctx, res.source.SourceKey, true, syncedCount, "")
	}

	flushed, flushErr := w.FlushWithStats(ctx)
	report.MediaWritten = flushed.media
	report.EventsWritten = flushed.events
	report.MacroWritten = flushed.macro
	if flushErr != nil {
		errs = append(errs, flushErr)
	} else if len(publishQueue) > 0 {
		pubCount, pubErr := w.publishIngestedEvents(ctx, publishQueue)
		report.OutboxPublished = pubCount
		if pubErr != nil {
			errs = append(errs, pubErr)
		}
	}

	if w.mWritten != nil {
		if total := report.MediaWritten + report.MacroWritten; total > 0 {
			w.mWritten.Add(uint64(total))
		}
	}
	return report, errors.Join(errs...)
}

type flushCounts struct {
	media  int
	events int
	macro  int
}

// Flush 排空当前缓冲区内全部情报行至 CH MediaWriter。
func (w *Worker) Flush(ctx context.Context) error {
	_, err := w.FlushWithStats(ctx)
	return err
}

// FlushWithStats 排空缓冲区并返回各表写入条数。
func (w *Worker) FlushWithStats(ctx context.Context) (flushCounts, error) {
	w.bufMu.Lock()
	media := make([]MediaItem, len(w.mediaBuf))
	copy(media, w.mediaBuf)
	w.mediaBuf = w.mediaBuf[:0]

	events := make([]AssetCategoryEvent, len(w.eventBuf))
	copy(events, w.eventBuf)
	w.eventBuf = w.eventBuf[:0]

	macros := make([]MacroIndexItem, len(w.macroBuf))
	copy(macros, w.macroBuf)
	w.macroBuf = w.macroBuf[:0]
	w.bufMu.Unlock()

	if w.deps.MediaWriter == nil || (len(media) == 0 && len(events) == 0 && len(macros) == 0) {
		return flushCounts{media: len(media), events: len(events), macro: len(macros)}, nil
	}

	var counts flushCounts
	var errs []error
	var retryMedia []MediaItem
	var retryEvents []AssetCategoryEvent
	var retryMacros []MacroIndexItem

	if len(media) > 0 {
		if err := w.deps.MediaWriter.WriteMediaItems(ctx, media); err != nil {
			errs = append(errs, fmt.Errorf("write %s (%d rows): %w", TableIntelMediaItems, len(media), err))
			retryMedia = media
		} else {
			counts.media = len(media)
		}
	}
	if len(events) > 0 {
		if err := w.deps.MediaWriter.WriteAssetCategoryEvents(ctx, events); err != nil {
			errs = append(errs, fmt.Errorf("write %s (%d rows): %w", TableIntelAssetCategoryEvents, len(events), err))
			retryEvents = events
		} else {
			counts.events = len(events)
		}
	}
	if len(macros) > 0 {
		if err := w.deps.MediaWriter.WriteMacroIndices(ctx, macros); err != nil {
			errs = append(errs, fmt.Errorf("write %s (%d rows): %w", TableIntelMacroIndices, len(macros), err))
			retryMacros = macros
		} else {
			counts.macro = len(macros)
		}
	}
	if err := errors.Join(errs...); err != nil {
		// 分表独立回填：仅重试写失败的表，防止已落盘的 media 表被重复暴涨写入。
		w.bufMu.Lock()
		if len(retryMedia) > 0 {
			w.mediaBuf = append(retryMedia, w.mediaBuf...)
		}
		if len(retryEvents) > 0 {
			w.eventBuf = append(retryEvents, w.eventBuf...)
		}
		if len(retryMacros) > 0 {
			w.macroBuf = append(retryMacros, w.macroBuf...)
		}
		w.bufMu.Unlock()
		return counts, err
	}
	return counts, nil
}

// Drain 进入排水态，停止新任务接收，等待在途任务结束，排空缓冲区与消息消费者。
func (w *Worker) Drain(ctx context.Context) error {
	w.draining.Store(true)

	done := make(chan struct{})
	go func() {
		w.wg.Wait()
		close(done)
	}()

	var errs []error
	select {
	case <-done:
	case <-ctx.Done():
		errs = append(errs, fmt.Errorf("wait intel scraper goroutines drain: %w", ctx.Err()))
	}

	if err := w.Flush(ctx); err != nil {
		errs = append(errs, fmt.Errorf("drain flush intel buffers: %w", err))
	}
	if w.deps.CmdConsumer != nil {
		if err := w.deps.CmdConsumer.Drain(ctx); err != nil {
			errs = append(errs, fmt.Errorf("drain cmd consumer: %w", err))
		}
	}
	if w.deps.ConfigConsumer != nil {
		if err := w.deps.ConfigConsumer.Drain(ctx); err != nil {
			errs = append(errs, fmt.Errorf("drain config consumer: %w", err))
		}
	}
	return errors.Join(errs...)
}

func (w *Worker) publishIngestedEvents(ctx context.Context, events []IntelIngestedEvent) (int, error) {
	if w.deps.OutboxWriter == nil && w.deps.Publisher == nil {
		return 0, nil
	}
	published := 0
	var errs []error
	for _, evt := range events {
		payload, err := json.Marshal(evt)
		if err != nil {
			errs = append(errs, fmt.Errorf("marshal ingested event %s: %w", evt.ItemID, err))
			continue
		}
		subject := SubjectEvtIntelIngestedPrefix + evt.EventCategory
		eventID := uuid.NewSHA1(uuid.NameSpaceOID, []byte(subject+"|"+evt.ItemID)).String()
		envProto := (envelope.Envelope{
			MessageID:         eventID,
			ContentType:       "application/json",
			SchemaFingerprint: w.cfg.ContractDigest,
			ProducedAtMs:      evt.IngestedAtMs,
			ProducerBuildSHA:  w.cfg.ProducerBuildSHA,
			Payload:           payload,
		}).ToProto()
		wireBytes, err := envelope.Marshal(envProto)
		if err != nil {
			errs = append(errs, fmt.Errorf("marshal envelope for %s: %w", evt.ItemID, err))
			continue
		}

		if w.deps.OutboxWriter != nil {
			rec := OutboxEvent{
				EventID:           eventID,
				StreamName:        StreamEvtDomain,
				Subject:           subject,
				ContractDigest:    w.cfg.ContractDigest,
				SchemaFingerprint: w.cfg.ContractDigest,
				ContentType:       "application/x-protobuf",
				Headers:           map[string]string{"Nats-Msg-Id": eventID},
				PayloadPB:         wireBytes,
			}
			if w.deps.UnitOfWork != nil {
				err = w.deps.UnitOfWork.RunInTx(ctx, func(txCtx context.Context) error {
					return w.deps.OutboxWriter.InsertOutboxEvent(txCtx, rec)
				})
			} else {
				err = w.deps.OutboxWriter.InsertOutboxEvent(ctx, rec)
			}
			if err != nil {
				if pg.IsNotFound(err) {
					// event_id 唯一键冲突视为幂等重复跳过，不计入错误。
					if w.mDedup != nil {
						w.mDedup.Inc()
					}
					continue
				}
				errs = append(errs, fmt.Errorf("insert outbox event %s: %w", eventID, err))
				continue
			}
			published++
			continue
		}

		if err := w.deps.Publisher.Publish(ctx, subject, eventID, wireBytes); err != nil {
			errs = append(errs, fmt.Errorf("publish %s (%s): %w", subject, eventID, err))
			continue
		}
		published++
	}
	return published, errors.Join(errs...)
}

func (w *Worker) enqueueMedia(item MediaItem, events []AssetCategoryEvent) {
	w.bufMu.Lock()
	defer w.bufMu.Unlock()
	w.mediaBuf = append(w.mediaBuf, item)
	w.eventBuf = append(w.eventBuf, events...)
}

func (w *Worker) enqueueMacro(item MacroIndexItem) {
	w.bufMu.Lock()
	defer w.bufMu.Unlock()
	w.macroBuf = append(w.macroBuf, item)
}

func (w *Worker) markSeen(key string) bool {
	w.dedupMu.Lock()
	defer w.dedupMu.Unlock()
	if _, exists := w.dedupSeen[key]; exists {
		return false
	}
	if len(w.dedupOrder) >= w.cfg.MaxDedupEntries {
		evict := w.dedupOrder[0]
		w.dedupOrder = w.dedupOrder[1:]
		delete(w.dedupSeen, evict)
	}
	w.dedupSeen[key] = struct{}{}
	w.dedupOrder = append(w.dedupOrder, key)
	return true
}

func (w *Worker) updateHealthBestEffort(ctx context.Context, sourceKey string, succeeded bool, itemsSynced int64, errMsg string) {
	if w.deps.ConfigLoader == nil {
		return
	}
	if len(errMsg) > 512 {
		errMsg = errMsg[:512]
	}
	if err := w.deps.ConfigLoader.UpdateSourceHealth(ctx, sourceKey, succeeded, itemsSynced, errMsg); err != nil {
		w.logger.Warn("update intel source health failed",
			slog.String("source_key", sourceKey),
			slog.String("error", err.Error()),
		)
	}
}

func (w *Worker) runLoop(ctx context.Context) error {
	if _, err := w.ReloadConfig(ctx); err != nil {
		w.logger.Warn("initial intel config reload failed, running with empty snapshot",
			slog.String("error", err.Error()),
		)
	}

	w.logger.Info("worker started",
		slog.String("worker", "intel-scraper"),
		slog.Duration("poll_interval", w.cfg.PollInterval),
		slog.Duration("config_reload_interval", w.cfg.ConfigReloadInterval),
		slog.Int("concurrency", w.cfg.Concurrency),
	)

	if w.deps.CmdConsumer != nil {
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			w.consumeCmdLoop(ctx)
		}()
	}
	if w.deps.ConfigConsumer != nil {
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			w.consumeConfigLoop(ctx)
		}()
	}

	runDue := func() {
		keys := w.dueSourceKeys(w.deps.Now())
		if len(keys) == 0 {
			return
		}
		report, err := w.ScrapeOnce(ctx, ScrapeCommand{SourceKeys: keys})
		if err != nil && !errors.Is(err, model.ErrDraining) && ctx.Err() == nil {
			w.logger.Warn("scheduled intel scrape completed with errors",
				slog.Int("due_sources", len(keys)),
				slog.Int("succeeded", report.SourcesSucceeded),
				slog.Int("failed", report.SourcesFailed),
				slog.Int("media_written", report.MediaWritten),
				slog.Int("events_written", report.EventsWritten),
				slog.Int("macro_written", report.MacroWritten),
				slog.String("error", err.Error()),
			)
			return
		}
		if err == nil && ctx.Err() == nil {
			w.logger.Info("scheduled intel scrape completed",
				slog.Int("due_sources", len(keys)),
				slog.Int("succeeded", report.SourcesSucceeded),
				slog.Int("media_written", report.MediaWritten),
				slog.Int("events_written", report.EventsWritten),
				slog.Int("macro_written", report.MacroWritten),
				slog.Int("dedup_skipped", report.DedupSkipped),
			)
		}
	}

	// 启动后立即执行一次首轮抓取，避免空等首个 pollTicker。
	runDue()

	pollTicker := time.NewTicker(w.cfg.PollInterval)
	defer pollTicker.Stop()
	reloadTicker := time.NewTicker(w.cfg.ConfigReloadInterval)
	defer reloadTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			defer cancel()
			drainErr := w.Drain(drainCtx)
			w.logger.Info("worker drained", slog.String("worker", "intel-scraper"))
			return drainErr
		case <-reloadTicker.C:
			if _, err := w.ReloadConfig(ctx); err != nil && ctx.Err() == nil {
				w.logger.Warn("periodic intel config reload failed", slog.String("error", err.Error()))
			}
		case <-pollTicker.C:
			runDue()
		}
	}
}

func (w *Worker) dueSourceKeys(now time.Time) []string {
	rc := w.runtimeCfg.Load()
	if rc == nil || len(rc.Sources) == 0 {
		return nil
	}
	w.pollMu.Lock()
	defer w.pollMu.Unlock()
	var due []string
	for _, src := range rc.Sources {
		if !src.Enabled || strings.TrimSpace(src.SourceURL) == "" {
			continue
		}
		interval := time.Duration(max(src.PollIntervalSec, 30)) * time.Second
		if last, ok := w.lastPolled[src.SourceKey]; !ok || now.Sub(last) >= interval {
			due = append(due, src.SourceKey)
			w.lastPolled[src.SourceKey] = now
		}
	}
	return due
}

func (w *Worker) consumeCmdLoop(ctx context.Context) {
	for ctx.Err() == nil && !w.draining.Load() {
		msgs, err := w.deps.CmdConsumer.Fetch(ctx, 4)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || ctx.Err() != nil {
				return
			}
			w.logger.Warn("fetch cmd.intel.scrape failed", slog.String("error", err.Error()))
			sleepWithContext(ctx, 500*time.Millisecond)
			continue
		}
		for _, msg := range msgs {
			drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
			cmd := decodeScrapeCommand(msg.Payload())
			_, scrapeErr := w.ScrapeOnce(drainCtx, cmd)
			if scrapeErr != nil && !errors.Is(scrapeErr, model.ErrDraining) {
				w.logger.Warn("cmd.intel.scrape execution failed",
					slog.String("msg_id", msg.ID()),
					slog.String("error", scrapeErr.Error()),
				)
				if nakErr := msg.Nak(drainCtx); nakErr != nil {
					w.logger.Warn("nak cmd.intel.scrape failed", slog.String("error", nakErr.Error()))
				}
			} else if ackErr := msg.Ack(drainCtx); ackErr != nil {
				w.logger.Warn("ack cmd.intel.scrape failed", slog.String("error", ackErr.Error()))
			}
			cancel()
		}
	}
}

func (w *Worker) consumeConfigLoop(ctx context.Context) {
	for ctx.Err() == nil && !w.draining.Load() {
		msgs, err := w.deps.ConfigConsumer.Fetch(ctx, 8)
		if err != nil {
			if errors.Is(err, model.ErrDraining) || ctx.Err() != nil {
				return
			}
			w.logger.Warn("fetch evt.config.updated failed", slog.String("error", err.Error()))
			sleepWithContext(ctx, 500*time.Millisecond)
			continue
		}
		if len(msgs) == 0 {
			continue
		}
		drainCtx, cancel := context.WithTimeout(context.Background(), w.cfg.DrainTimeout)
		_, reloadErr := w.ReloadConfig(drainCtx)
		for _, msg := range msgs {
			if reloadErr != nil {
				w.logger.Warn("config reload on evt.config.updated failed",
					slog.String("msg_id", msg.ID()),
					slog.String("error", reloadErr.Error()),
				)
				if nakErr := msg.Nak(drainCtx); nakErr != nil {
					w.logger.Warn("nak evt.config.updated failed", slog.String("error", nakErr.Error()))
				}
			} else if ackErr := msg.Ack(drainCtx); ackErr != nil {
				w.logger.Warn("ack evt.config.updated failed", slog.String("error", ackErr.Error()))
			}
		}
		cancel()
	}
}

func decodeScrapeCommand(raw []byte) ScrapeCommand {
	if len(raw) == 0 {
		return ScrapeCommand{}
	}
	payload := raw
	if env, err := envelope.Unmarshal(raw); err == nil && len(env.GetPayload()) > 0 {
		payload = env.GetPayload()
	}
	var cmd ScrapeCommand
	if err := json.Unmarshal(payload, &cmd); err != nil {
		return ScrapeCommand{}
	}
	return cmd
}

func selectSources(sources []SourceConfig, filterKeys []string) []SourceConfig {
	filter := make(map[string]struct{}, len(filterKeys))
	for _, k := range filterKeys {
		trimmed := strings.TrimSpace(k)
		if trimmed != "" {
			filter[trimmed] = struct{}{}
		}
	}
	out := make([]SourceConfig, 0, len(sources))
	for _, src := range sources {
		if !src.Enabled || strings.TrimSpace(src.SourceURL) == "" {
			continue
		}
		if len(filter) > 0 {
			if _, ok := filter[src.SourceKey]; !ok {
				continue
			}
		}
		out = append(out, src)
	}
	return out
}

func boolToUint8(v bool) uint8 {
	if v {
		return 1
	}
	return 0
}

func sleepWithContext(ctx context.Context, d time.Duration) {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

// Run 启动 intel-scraper 工作循环并在 ctx 取消时优雅排水退出（供独立进程与 worker-bundle 装配）。
func Run(ctx context.Context, cfg Config, deps Deps, logger *slog.Logger) error {
	return New(cfg, deps, logger).runLoop(ctx)
}
