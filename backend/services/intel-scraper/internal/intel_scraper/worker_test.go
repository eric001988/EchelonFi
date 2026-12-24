package intel_scraper

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"echelonfi/internal/model/envelope"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/metrics"
)

type fakeConfigLoader struct {
	mu         sync.Mutex
	sources    []SourceConfig
	categories []CategoryTaxonomy
	aliases    []AssetAlias
	healthLog  []healthCall
}

type healthCall struct {
	sourceKey   string
	succeeded   bool
	itemsSynced int64
	lastError   string
}

func (f *fakeConfigLoader) ListSources(_ context.Context) ([]SourceConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]SourceConfig, len(f.sources))
	copy(out, f.sources)
	return out, nil
}

func (f *fakeConfigLoader) ListActiveCategories(_ context.Context) ([]CategoryTaxonomy, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]CategoryTaxonomy, len(f.categories))
	copy(out, f.categories)
	return out, nil
}

func (f *fakeConfigLoader) ListActiveAssetAliases(_ context.Context, _ string) ([]AssetAlias, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]AssetAlias, len(f.aliases))
	copy(out, f.aliases)
	return out, nil
}

func (f *fakeConfigLoader) UpdateSourceHealth(_ context.Context, sourceKey string, succeeded bool, itemsSynced int64, lastError string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.healthLog = append(f.healthLog, healthCall{
		sourceKey:   sourceKey,
		succeeded:   succeeded,
		itemsSynced: itemsSynced,
		lastError:   lastError,
	})
	return nil
}

type fakeMediaWriter struct {
	mu        sync.Mutex
	media     []MediaItem
	events    []AssetCategoryEvent
	macros    []MacroIndexItem
	failTimes int
}

func (f *fakeMediaWriter) WriteMediaItems(_ context.Context, items []MediaItem) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failTimes > 0 {
		f.failTimes--
		return errors.New("ch temporarily unavailable")
	}
	f.media = append(f.media, items...)
	return nil
}

func (f *fakeMediaWriter) WriteAssetCategoryEvents(_ context.Context, events []AssetCategoryEvent) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events = append(f.events, events...)
	return nil
}

func (f *fakeMediaWriter) WriteMacroIndices(_ context.Context, items []MacroIndexItem) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.macros = append(f.macros, items...)
	return nil
}

type publishedMsg struct {
	subject string
	msgID   string
	payload []byte
}

type fakePublisher struct {
	mu   sync.Mutex
	msgs []publishedMsg
}

func (f *fakePublisher) Publish(_ context.Context, subject, msgID string, payload []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.msgs = append(f.msgs, publishedMsg{subject: subject, msgID: msgID, payload: payload})
	return nil
}

type fakeMessage struct {
	id      string
	subject string
	payload []byte
	acked   atomic.Bool
	naked   atomic.Bool
}

func (m *fakeMessage) ID() string                         { return m.id }
func (m *fakeMessage) Subject() string                    { return m.subject }
func (m *fakeMessage) Payload() []byte                    { return m.payload }
func (m *fakeMessage) Ack(_ context.Context) error        { m.acked.Store(true); return nil }
func (m *fakeMessage) Nak(_ context.Context) error        { m.naked.Store(true); return nil }
func (m *fakeMessage) InProgress(_ context.Context) error { return nil }

type fakeConsumer struct {
	ch      chan mq.Message
	drained atomic.Bool
}

func newFakeConsumer(buf int) *fakeConsumer {
	return &fakeConsumer{ch: make(chan mq.Message, buf)}
}

func (c *fakeConsumer) Fetch(ctx context.Context, _ int) ([]mq.Message, error) {
	select {
	case msg := <-c.ch:
		return []mq.Message{msg}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *fakeConsumer) Drain(_ context.Context) error {
	c.drained.Store(true)
	return nil
}

func TestValidateSourceURL(t *testing.T) {
	cases := []struct {
		name         string
		url          string
		allowPrivate bool
		wantErr      bool
	}{
		{name: "https_public", url: "https://www.coindesk.com/arc/outboundfeeds/rss/", wantErr: false},
		{name: "file_scheme_blocked", url: "file:///etc/passwd", wantErr: true},
		{name: "userinfo_blocked", url: "https://user:pass@example.com/rss", wantErr: true},
		{name: "localhost_blocked", url: "http://localhost:8080/feed", wantErr: true},
		{name: "loopback_ip_blocked", url: "http://127.0.0.1:8080/feed", wantErr: true},
		{name: "private_ip_blocked", url: "http://10.0.0.5/feed", wantErr: true},
		{name: "metadata_ip_blocked", url: "http://169.254.169.254/latest/meta-data/", wantErr: true},
		{name: "loopback_allowed_in_test", url: "http://127.0.0.1:8080/feed", allowPrivate: true, wantErr: false},
		{name: "empty_blocked", url: "   ", wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ValidateSourceURL(tc.url, tc.allowPrivate)
			if (err != nil) != tc.wantErr {
				t.Fatalf("ValidateSourceURL(%q) err=%v wantErr=%v", tc.url, err, tc.wantErr)
			}
		})
	}
}

func TestParseRSSAtomAndJSON(t *testing.T) {
	rssXML := `<?xml version="1.0" encoding="UTF-8"?>
<rss><channel>
  <item>
    <guid>rss-1</guid>
    <title>Bitcoin ETF Sees &amp; Record Inflow</title>
    <link>https://example.com/btc-etf</link>
    <description>&lt;p&gt;BlackRock buys more BTC&lt;/p&gt;</description>
    <pubDate>Mon, 21 Dec 2026 10:00:00 +0000</pubDate>
  </item>
</channel></rss>`
	rssItems, err := ParseFeed([]byte(rssXML), "application/rss+xml", SourceConfig{SourceKey: "coindesk_rss"})
	if err != nil {
		t.Fatalf("parse rss failed: %v", err)
	}
	if len(rssItems) != 1 || rssItems[0].SourceItemID != "rss-1" || !strings.Contains(rssItems[0].Summary, "BlackRock buys more BTC") {
		t.Fatalf("unexpected rss items: %+v", rssItems)
	}
	if rssItems[0].PublishedAtMs <= 0 {
		t.Fatalf("expected positive published_at_ms, got %d", rssItems[0].PublishedAtMs)
	}

	atomXML := `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>atom-1</id>
    <title>Nvidia launches AI chip</title>
    <link rel="alternate" href="https://example.com/nvda"/>
    <summary>Strong demand</summary>
    <published>2026-12-21T09:30:00Z</published>
  </entry>
</feed>`
	atomItems, err := ParseFeed([]byte(atomXML), "application/atom+xml", SourceConfig{SourceKey: "theblock_rss"})
	if err != nil {
		t.Fatalf("parse atom failed: %v", err)
	}
	if len(atomItems) != 1 || atomItems[0].URL != "https://example.com/nvda" {
		t.Fatalf("unexpected atom items: %+v", atomItems)
	}

	fngJSON := `{"data":[{"value":"28","value_classification":"Fear","timestamp":"1797847200"}]}`
	fngItems, err := ParseFeed([]byte(fngJSON), "application/json", SourceConfig{SourceKey: "alternative_fng", SourceCategory: "macro_index"})
	if err != nil {
		t.Fatalf("parse fng json failed: %v", err)
	}
	if len(fngItems) != 1 || !fngItems[0].IsMacroIndex || fngItems[0].IndexValue != 28 || fngItems[0].Classification != "Fear" {
		t.Fatalf("unexpected fng items: %+v", fngItems)
	}

	cmsJSON := `{"data":{"catalogs":[{"articles":[{"id":123,"code":"abc","title":"Binance Will List HYPE Perpetual","releaseDate":1797847200000}]}]}}`
	cmsItems, err := ParseFeed([]byte(cmsJSON), "application/json", SourceConfig{SourceKey: "binance_cms", SourceCategory: "exchange_announcement"})
	if err != nil {
		t.Fatalf("parse binance cms failed: %v", err)
	}
	if len(cmsItems) != 1 || cmsItems[0].SourceItemID != "123" || !strings.HasSuffix(cmsItems[0].URL, "/abc") {
		t.Fatalf("unexpected cms items: %+v", cmsItems)
	}

	listJSON := `{"items":[{"id":"j1","title":"SEC files lawsuit against exchange","summary":"Enforcement action","url":"https://example.com/sec","timestamp":1797847200}]}`
	listItems, err := ParseFeed([]byte(listJSON), "application/json", SourceConfig{SourceKey: "custom_json"})
	if err != nil {
		t.Fatalf("parse generic json failed: %v", err)
	}
	if len(listItems) != 1 || listItems[0].SourceItemID != "j1" || listItems[0].PublishedAtMs != 1797847200*1000 {
		t.Fatalf("unexpected generic json items: %+v", listItems)
	}
}

func TestExtractAssetsAndClassifyEvent(t *testing.T) {
	aliases := []AssetAlias{
		{AliasNormalized: "bitcoin", AssetSymbol: "BTC", AssetClass: "major", MatchMode: "word_boundary", Priority: 10, IsActive: true},
		{AliasNormalized: "比特币", AssetSymbol: "BTC", AssetClass: "major", MatchMode: "substring", Priority: 10, IsActive: true},
		{AliasNormalized: "ether", AssetSymbol: "ETH", AssetClass: "major", MatchMode: "word_boundary", Priority: 20, IsActive: true},
		{AliasNormalized: "nvidia", AssetSymbol: "xyz:NVDA", AssetClass: "HIP-3", MatchMode: "word_boundary", Priority: 10, IsActive: true},
		{AliasNormalized: "英伟达", AssetSymbol: "xyz:NVDA", AssetClass: "HIP-3", MatchMode: "substring", Priority: 10, IsActive: true},
	}
	categories := map[string]CategoryTaxonomy{
		categoryRegulatoryEnforcement: {
			EventCategory:      categoryRegulatoryEnforcement,
			DefaultImpactScope: "market_wide",
			DefaultPubLagMs:    300_000,
			DefaultSeverity:    3,
			IsActive:           true,
		},
	}

	// "together" 不应误命中 "ether"
	tags, _ := ExtractAssets("Traders work together as Bitcoin and 英伟达 surge", aliases)
	if len(tags) != 2 || tags[0] != "BTC" || tags[1] != "xyz:NVDA" {
		t.Fatalf("unexpected extracted tags: %+v", tags)
	}

	// 去重检查：同一币种中英文同时出现只输出一次
	tagsZH, _ := ExtractAssets("Bitcoin 比特币 大涨", aliases)
	if len(tagsZH) != 1 || tagsZH[0] != "BTC" {
		t.Fatalf("expected deduplicated [BTC], got %+v", tagsZH)
	}

	cls := ClassifyEvent("SEC lawsuit targets exchange over Bitcoin custody", "Enforcement news", categories, aliases)
	if cls.EventCategory != categoryRegulatoryEnforcement || cls.SeverityLevel != 3 || cls.PrimaryAsset != "BTC" || cls.SentimentScore >= 0 {
		t.Fatalf("unexpected classification: %+v", cls)
	}
}

func TestAtomicPointerHotReloadAndScrapePipeline(t *testing.T) {
	rssSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/rss+xml")
		_, _ = io.WriteString(w, `<rss><channel>
<item><guid>id-1</guid><title>Protocol hack drained $50M in Bitcoin</title><link>https://example.com/1</link><description>Exploit alert</description><pubDate>Mon, 21 Dec 2026 10:00:00 +0000</pubDate></item>
<item><guid>id-2</guid><title>比特币 ETF 获批净流入创新高</title><link>https://example.com/2</link><description>机构买入</description><pubDate>Mon, 21 Dec 2026 10:05:00 +0000</pubDate></item>
</channel></rss>`)
	}))
	defer rssSrv.Close()

	fngSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[{"value":"72","value_classification":"Greed","timestamp":"1797847200"}]}`)
	}))
	defer fngSrv.Close()

	loader := &fakeConfigLoader{
		sources: []SourceConfig{
			{SourceKey: "test_rss", SourceCategory: "global_media", Lang: "multi", SourceURL: rssSrv.URL, PubLagMs: 300_000, Enabled: true},
			{SourceKey: "alternative_fng", SourceCategory: "macro_index", Lang: "en", SourceURL: fngSrv.URL, PubLagMs: 3_600_000, Enabled: true},
		},
		categories: []CategoryTaxonomy{
			{EventCategory: categoryExchangeHack, DefaultImpactScope: "market_wide", DefaultSeverity: 4, IsActive: true},
			{EventCategory: categoryETFInstitutional, DefaultImpactScope: "major_only", DefaultSeverity: 1, IsActive: true},
		},
		aliases: []AssetAlias{
			{AliasNormalized: "bitcoin", AssetSymbol: "BTC", AssetClass: "major", MatchMode: "word_boundary", Priority: 10, IsActive: true},
			{AliasNormalized: "比特币", AssetSymbol: "BTC", AssetClass: "major", MatchMode: "substring", Priority: 10, IsActive: true},
		},
	}
	writer := &fakeMediaWriter{}
	pub := &fakePublisher{}
	cmdCons := newFakeConsumer(4)
	cfgCons := newFakeConsumer(4)
	reg := metrics.NewRegistry("intel-scraper")
	nowTime := time.Date(2026, 12, 21, 10, 10, 0, 0, time.UTC)

	w := New(Config{
		Network:              "mainnet",
		Concurrency:          2,
		AllowPrivateHosts:    true,
		MaxRetries:           1,
		RetryBaseDelay:       10 * time.Millisecond,
		PollInterval:         time.Hour,
		ConfigReloadInterval: time.Hour,
		DrainTimeout:         2 * time.Second,
	}, Deps{
		ConfigLoader:   loader,
		MediaWriter:    writer,
		Publisher:      pub,
		CmdConsumer:    cmdCons,
		ConfigConsumer: cfgCons,
		Metrics:        reg,
		Now:            func() time.Time { return nowTime },
	}, slog.New(slog.DiscardHandler))

	rc1, err := w.ReloadConfig(context.Background())
	if err != nil {
		t.Fatalf("reload config failed: %v", err)
	}

	// 并发读写验证 atomic.Pointer 无竞争
	var raceWG sync.WaitGroup
	raceWG.Add(2)
	go func() {
		defer raceWG.Done()
		for range 50 {
			next := CompileRuntimeConfig("mainnet", loader.sources, loader.categories, loader.aliases, nowTime)
			w.SetRuntimeConfig(next)
		}
	}()
	go func() {
		defer raceWG.Done()
		for range 50 {
			snap := w.CurrentConfig()
			if snap == nil || snap.Network != "mainnet" {
				t.Errorf("invalid snapshot: %+v", snap)
			}
		}
	}()
	raceWG.Wait()

	// 验证热更新后 ConfigDigest 发生变化
	loader.mu.Lock()
	loader.aliases = append(loader.aliases, AssetAlias{
		AliasNormalized: "solana", AssetSymbol: "SOL", AssetClass: "major", MatchMode: "word_boundary", Priority: 10, IsActive: true,
	})
	loader.mu.Unlock()
	rc2, err := w.ReloadConfig(context.Background())
	if err != nil {
		t.Fatalf("second reload failed: %v", err)
	}
	if rc1.ConfigDigest == rc2.ConfigDigest {
		t.Fatalf("expected config_digest to change after hot reload")
	}

	// 首轮抓取：2 media + 1 macro
	report, err := w.ScrapeOnce(context.Background(), ScrapeCommand{})
	if err != nil {
		t.Fatalf("scrape once failed: %v", err)
	}
	if report.SourcesSucceeded != 2 || report.MediaWritten != 2 || report.EventsWritten != 2 || report.MacroWritten != 1 || report.OutboxPublished != 2 {
		t.Fatalf("unexpected scrape report: %+v", report)
	}

	// 验证脱敏发布主题与 envelope 解码（严禁泄漏原文标题/URL）
	for _, m := range pub.msgs {
		if !strings.HasPrefix(m.subject, SubjectEvtIntelIngestedPrefix) {
			t.Fatalf("unexpected subject: %s", m.subject)
		}
		envMsg, uErr := envelope.Unmarshal(m.payload)
		if uErr != nil {
			t.Fatalf("unmarshal envelope failed: %v", uErr)
		}
		var evt IntelIngestedEvent
		if jErr := json.Unmarshal(envMsg.GetPayload(), &evt); jErr != nil {
			t.Fatalf("unmarshal event payload failed: %v", jErr)
		}
		if evt.EffectiveAvailableAtMs < evt.IngestedAtMs {
			t.Fatalf("PIT violated: effective_available_at_ms=%d < ingested_at_ms=%d", evt.EffectiveAvailableAtMs, evt.IngestedAtMs)
		}
	}

	// 二次抓取全部命中去重
	report2, err := w.ScrapeOnce(context.Background(), ScrapeCommand{})
	if err != nil {
		t.Fatalf("second scrape failed: %v", err)
	}
	if report2.MediaWritten != 0 || report2.MacroWritten != 0 || report2.DedupSkipped != 3 {
		t.Fatalf("expected all 3 skipped by dedup, got %+v", report2)
	}

	// 测试 CH 暂不可用时缓冲保留，并在 Drain 时成功排空
	writer.failTimes = 1
	w.enqueueMedia(MediaItem{ItemID: "drain-1", EventCategory: categoryNone}, nil)
	if flushErr := w.Flush(context.Background()); flushErr == nil {
		t.Fatalf("expected first flush to fail")
	}
	if drainErr := w.Drain(context.Background()); drainErr != nil {
		t.Fatalf("drain failed: %v", drainErr)
	}
	if !cmdCons.drained.Load() || !cfgCons.drained.Load() {
		t.Fatalf("expected consumers to be drained")
	}
	found := false
	for _, item := range writer.media {
		if item.ItemID == "drain-1" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected buffered item drain-1 to be flushed during Drain")
	}
}

func TestConfigEventTriggersReload(t *testing.T) {
	loader := &fakeConfigLoader{
		sources: []SourceConfig{{SourceKey: "s1", SourceURL: "https://example.com/rss", Enabled: true}},
	}
	cfgCons := newFakeConsumer(4)
	ctx, cancel := context.WithCancel(context.Background())

	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, Config{
			Network:              "mainnet",
			PollInterval:         time.Hour,
			ConfigReloadInterval: time.Hour,
			DrainTimeout:         2 * time.Second,
		}, Deps{
			ConfigLoader:   loader,
			ConfigConsumer: cfgCons,
		}, slog.New(slog.DiscardHandler))
	}()

	time.Sleep(50 * time.Millisecond)
	loader.mu.Lock()
	loader.aliases = []AssetAlias{{AliasNormalized: "hype", AssetSymbol: "HYPE", AssetClass: "altcoin", MatchMode: "word_boundary", IsActive: true}}
	loader.mu.Unlock()

	msg := &fakeMessage{id: "cfg-1", subject: SubjectEvtConfigUpdated, payload: []byte(`{"namespace":"intel.sources"}`)}
	cfgCons.ch <- msg

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if msg.acked.Load() {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !msg.acked.Load() {
		t.Fatalf("expected evt.config.updated message to be acked")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("run returned error: %v", err)
	}
}

type selectiveFailWriter struct {
	fakeMediaWriter
	failEvents bool
}

func (s *selectiveFailWriter) WriteAssetCategoryEvents(ctx context.Context, events []AssetCategoryEvent) error {
	if s.failEvents {
		return errors.New("events write failed")
	}
	return s.fakeMediaWriter.WriteAssetCategoryEvents(ctx, events)
}

func TestDueSourceKeysAndPartialFlushRetry(t *testing.T) {
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	writer := &selectiveFailWriter{failEvents: true}
	w := New(Config{Network: "mainnet"}, Deps{
		MediaWriter: writer,
		Now:         func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))
	w.SetRuntimeConfig(CompileRuntimeConfig("mainnet", []SourceConfig{
		{SourceKey: "fast", SourceURL: "https://a.example/rss", PollIntervalSec: 60, Enabled: true},
		{SourceKey: "slow", SourceURL: "https://b.example/rss", PollIntervalSec: 900, Enabled: true},
		{SourceKey: "off", SourceURL: "https://c.example/rss", PollIntervalSec: 60, Enabled: false},
	}, nil, nil, now))

	if due := w.dueSourceKeys(now); len(due) != 2 {
		t.Fatalf("expected 2 initial due sources, got %v", due)
	}
	if due := w.dueSourceKeys(now.Add(120 * time.Second)); len(due) != 1 || due[0] != "fast" {
		t.Fatalf("expected only fast due after 120s, got %v", due)
	}
	if due := w.dueSourceKeys(now.Add(900 * time.Second)); len(due) != 2 {
		t.Fatalf("expected both due after 900s, got %v", due)
	}

	// 验证 events 写入失败时仅回填 eventBuf，不重放已成功的 mediaBuf。
	w.enqueueMedia(MediaItem{ItemID: "m1"}, []AssetCategoryEvent{{ItemID: "m1", AssetSymbol: "BTC"}})
	stats, err := w.FlushWithStats(context.Background())
	if err == nil || stats.media != 1 || stats.events != 0 {
		t.Fatalf("expected partial success media=1 events=0 err!=nil, got %+v err=%v", stats, err)
	}
	writer.failEvents = false
	stats2, err2 := w.FlushWithStats(context.Background())
	if err2 != nil || stats2.media != 0 || stats2.events != 1 {
		t.Fatalf("expected retry only events=1 media=0, got %+v err=%v", stats2, err2)
	}
	if len(writer.media) != 1 {
		t.Fatalf("expected media written exactly once, got %d", len(writer.media))
	}
}

type fakeIntelLoaderWithRTC struct {
	fakeConfigLoader
	rtcJSON []byte
}

func (f *fakeIntelLoaderWithRTC) GetActiveRuntimeConfigJSON(_ context.Context, _ string) ([]byte, error) {
	return f.rtcJSON, nil
}

type conflictOutboxWriter struct{}

func (conflictOutboxWriter) InsertOutboxEvent(_ context.Context, _ OutboxEvent) error {
	return pg.ErrNotFound
}

func TestIntelWorker_HotReloadConcurrencyFromDB(t *testing.T) {
	loader := &fakeIntelLoaderWithRTC{
		fakeConfigLoader: fakeConfigLoader{
			sources: []SourceConfig{{SourceKey: "s1", SourceURL: "https://example.com/rss", Enabled: true}},
		},
		rtcJSON: []byte(`{"concurrency":9,"http_proxy_pool":[]}`),
	}
	reg := metrics.NewRegistry("intel-scraper")
	w := New(Config{Network: "mainnet", Concurrency: 4}, Deps{
		ConfigLoader: loader,
		OutboxWriter: conflictOutboxWriter{},
		Metrics:      reg,
	}, slog.New(slog.DiscardHandler))
	if _, err := w.ReloadConfig(context.Background()); err != nil {
		t.Fatalf("ReloadConfig failed: %v", err)
	}
	if got := w.concurrency.Load(); got != 9 {
		t.Fatalf("expected hot reloaded concurrency=9, got %d", got)
	}
	// 无变更再次重载不应虚增 reload 计数。
	if _, err := w.ReloadConfig(context.Background()); err != nil {
		t.Fatalf("second ReloadConfig failed: %v", err)
	}
	if w.mReloads.Load() != 1 {
		t.Fatalf("expected reload count stay 1 on unchanged digest, got %d", w.mReloads.Load())
	}
	// Outbox event_id 冲突返回 pg.ErrNotFound 应计入去重跳过而不报错。
	pubCount, pubErr := w.publishIngestedEvents(context.Background(), []IntelIngestedEvent{{ItemID: "dup-1", EventCategory: categoryNone}})
	if pubErr != nil || pubCount != 0 || w.mDedup.Load() != 1 {
		t.Fatalf("expected outbox conflict skipped cleanly, pub=%d dedup=%d err=%v", pubCount, w.mDedup.Load(), pubErr)
	}
}

func TestSafeRedirectAndCGNATBlock(t *testing.T) {
	if _, err := ValidateSourceURL("http://100.64.0.1/feed", false); !errors.Is(err, ErrUnsafeURL) {
		t.Fatalf("expected CGNAT 100.64.0.1 blocked, got %v", err)
	}
	check := newSafeCheckRedirect(false)
	prevReq, _ := http.NewRequest(http.MethodGet, "https://example.com/rss", nil)
	nextLocal, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:28222/jsz", nil)
	if err := check(nextLocal, []*http.Request{prevReq}); !errors.Is(err, ErrUnsafeURL) {
		t.Fatalf("expected redirect to loopback blocked, got %v", err)
	}
	nextHTTP, _ := http.NewRequest(http.MethodGet, "http://example.com/rss2", nil)
	if err := check(nextHTTP, []*http.Request{prevReq}); !errors.Is(err, ErrUnsafeURL) {
		t.Fatalf("expected https->http downgrade blocked, got %v", err)
	}
	nextOK, _ := http.NewRequest(http.MethodGet, "https://news.example.com/feed", nil)
	if err := check(nextOK, []*http.Request{prevReq}); err != nil {
		t.Fatalf("expected valid https redirect allowed, got %v", err)
	}
}
