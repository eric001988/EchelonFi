package trade_collector

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/shopspring/decimal"
)

const (
	hlLeaderboardURL          = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard"
	hlVaultsURL               = "https://stats-data.hyperliquid.xyz/Mainnet/vaults"
	leaderboardSyncInterval   = 6 * time.Hour
	leaderboardHTTPTimeout    = 90 * time.Second
	leaderboardMinAccountUSDC = 1000.0
	leaderboardMinWeekVlmUSD  = 10000.0
	leaderboardMinMonthVlmUSD = 50000.0
	leaderboardMaxBatchSize   = 500
	vaultMinTVLUSDC           = 1000.0
)

type hlLeaderboardEntry struct {
	EthAddress         string              `json:"ethAddress"`
	AccountValue       string              `json:"accountValue"`
	WindowPerformances [][]json.RawMessage `json:"windowPerformances"`
}

type hlWindowPerf struct {
	PnL string `json:"pnl"`
	ROI string `json:"roi"`
	Vlm string `json:"vlm"`
}

type hlVaultEntry struct {
	Summary struct {
		Leader   string `json:"leader"`
		TVL      string `json:"tvl"`
		IsClosed bool   `json:"isClosed"`
	} `json:"summary"`
}

// runLeaderboardDiscoveryLoop 在启动后快速执行一次官榜与金库发现导入，随后每 6 小时增量刷新。
func (w *Worker) runLeaderboardDiscoveryLoop(ctx context.Context) {
	if w.traderReg == nil || !strings.EqualFold(w.cfg.Network, "mainnet") {
		return
	}
	initTimer := time.NewTimer(3 * time.Second)
	select {
	case <-ctx.Done():
		initTimer.Stop()
		return
	case <-initTimer.C:
	}

	if err := w.SyncLeaderboardAndVaultsOnce(ctx); err != nil && ctx.Err() == nil {
		w.logger.Warn("trade_collector initial leaderboard/vaults discovery failed", slog.String("error", err.Error()))
	}

	ticker := time.NewTicker(leaderboardSyncInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := w.SyncLeaderboardAndVaultsOnce(ctx); err != nil && ctx.Err() == nil {
				w.logger.Warn("trade_collector periodic leaderboard/vaults discovery failed", slog.String("error", err.Error()))
			}
		}
	}
}

// SyncLeaderboardAndVaultsOnce 流式拉取 Hyperliquid 官方 leaderboard 与 vaults 大榜单并批量幂等写入候选池。
func (w *Worker) SyncLeaderboardAndVaultsOnce(ctx context.Context) error {
	if w.traderReg == nil || !strings.EqualFold(w.cfg.Network, "mainnet") {
		return nil
	}
	nowMs := w.nowFn().UnixMilli()
	client := &http.Client{Timeout: leaderboardHTTPTimeout}

	lbCount, lbErr := w.importHLLeaderboard(ctx, client, nowMs)
	if lbErr != nil {
		w.logger.Warn("import hl leaderboard failed", slog.String("error", lbErr.Error()))
	}
	vaultCount, vErr := w.importHLVaults(ctx, client, nowMs)
	if vErr != nil {
		w.logger.Warn("import hl vaults failed", slog.String("error", vErr.Error()))
	}
	w.logger.Info("trade_collector leaderboard/vaults discovery completed",
		slog.Int("leaderboard_candidates", lbCount),
		slog.Int("vault_leader_candidates", vaultCount),
	)
	if lbErr != nil && vErr != nil {
		return fmt.Errorf("leaderboard: %w; vaults: %v", lbErr, vErr)
	}
	return nil
}

func openHLStatsJSON(ctx context.Context, client *http.Client, url string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "EchelonFi/0.2")
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("http %d from %s", resp.StatusCode, url)
	}
	if strings.EqualFold(resp.Header.Get("Content-Encoding"), "gzip") {
		gr, gErr := gzip.NewReader(resp.Body)
		if gErr != nil {
			_ = resp.Body.Close()
			return nil, gErr
		}
		return &multiCloser{Reader: gr, closers: []io.Closer{gr, resp.Body}}, nil
	}
	return resp.Body, nil
}

type multiCloser struct {
	io.Reader
	closers []io.Closer
}

func (m *multiCloser) Close() error {
	var first error
	for _, c := range m.closers {
		if err := c.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

func (w *Worker) importHLLeaderboard(ctx context.Context, client *http.Client, nowMs int64) (int, error) {
	body, err := openHLStatsJSON(ctx, client, hlLeaderboardURL)
	if err != nil {
		return 0, err
	}
	defer func() { _ = body.Close() }()

	dec := json.NewDecoder(body)
	// 流式定位到 {"leaderboardRows": [ ... ]}
	tok, err := dec.Token()
	if err != nil {
		return 0, fmt.Errorf("decode root token: %w", err)
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return 0, fmt.Errorf("unexpected leaderboard root token: %v", tok)
	}
	found := false
	for dec.More() {
		keyTok, kErr := dec.Token()
		if kErr != nil {
			return 0, fmt.Errorf("decode root key: %w", kErr)
		}
		key, _ := keyTok.(string)
		if key == "leaderboardRows" {
			found = true
			break
		}
		var discard json.RawMessage
		if dErr := dec.Decode(&discard); dErr != nil {
			return 0, fmt.Errorf("skip root field %s: %w", key, dErr)
		}
	}
	if !found {
		return 0, fmt.Errorf("leaderboardRows field missing")
	}
	arrTok, err := dec.Token()
	if err != nil {
		return 0, fmt.Errorf("decode leaderboardRows start: %w", err)
	}
	if d, ok := arrTok.(json.Delim); !ok || d != '[' {
		return 0, fmt.Errorf("expected array for leaderboardRows, got %v", arrTok)
	}

	batch := make([]DiscoveredCandidateInput, 0, leaderboardMaxBatchSize)
	total := 0
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		n, bErr := w.traderReg.BatchUpsertDiscoveredCandidates(ctx, w.cfg.Network, batch)
		total += n
		batch = batch[:0]
		return bErr
	}

	for dec.More() {
		if ctx.Err() != nil {
			return total, ctx.Err()
		}
		var row hlLeaderboardEntry
		if dErr := dec.Decode(&row); dErr != nil {
			return total, fmt.Errorf("decode leaderboard row: %w", dErr)
		}
		addr := strings.ToLower(strings.TrimSpace(row.EthAddress))
		if len(addr) != 42 || !strings.HasPrefix(addr, "0x") {
			continue
		}
		av := parseFloatSafe(row.AccountValue)
		if av < leaderboardMinAccountUSDC {
			continue
		}
		var weekVlm, monthVlm, weekROI, monthROI float64
		for _, pair := range row.WindowPerformances {
			if len(pair) < 2 {
				continue
			}
			var winName string
			if json.Unmarshal(pair[0], &winName) != nil {
				continue
			}
			var perf hlWindowPerf
			if json.Unmarshal(pair[1], &perf) != nil {
				continue
			}
			switch winName {
			case "week":
				weekVlm = parseFloatSafe(perf.Vlm)
				weekROI = parseFloatSafe(perf.ROI)
			case "month":
				monthVlm = parseFloatSafe(perf.Vlm)
				monthROI = parseFloatSafe(perf.ROI)
			}
		}
		if weekVlm < leaderboardMinWeekVlmUSD && monthVlm < leaderboardMinMonthVlmUSD {
			continue
		}
		// 去偏置的方向性优先分：高 ROI（无论正负）优先，超高频巨量机构降权，留头排给正向高手和反向稳定反指。
		absROI := math.Min(math.Max(math.Abs(monthROI), math.Abs(weekROI)), 5.0)
		eqScore := math.Min(math.Log10(math.Max(av, 1.0)), 7.0) * 50.0
		priority := 1000.0 + absROI*500.0 + eqScore
		if monthVlm > 500_000_000 {
			priority *= 0.1
		}
		ntlDec := decimal.NewFromFloat(math.Max(weekVlm, 0))
		if ntlDec.IsZero() {
			ntlDec = decimal.NewFromFloat(math.Max(monthVlm/4.0, 0))
		}
		batch = append(batch, DiscoveredCandidateInput{
			Address:         addr,
			DiscoverySource: "hl_leaderboard",
			FirstSeenMs:     nowMs,
			LastSeenMs:      nowMs,
			NotionalUSD24h:  ntlDec.Div(decimal.NewFromInt(7)).Round(2),
			PriorityScore:   priority,
		})
		if len(batch) >= leaderboardMaxBatchSize {
			if fErr := flush(); fErr != nil {
				return total, fErr
			}
		}
	}
	if fErr := flush(); fErr != nil {
		return total, fErr
	}
	return total, nil
}

func (w *Worker) importHLVaults(ctx context.Context, client *http.Client, nowMs int64) (int, error) {
	body, err := openHLStatsJSON(ctx, client, hlVaultsURL)
	if err != nil {
		return 0, err
	}
	defer func() { _ = body.Close() }()

	dec := json.NewDecoder(body)
	arrTok, err := dec.Token()
	if err != nil {
		return 0, fmt.Errorf("decode vaults start: %w", err)
	}
	if d, ok := arrTok.(json.Delim); !ok || d != '[' {
		return 0, fmt.Errorf("expected array for vaults, got %v", arrTok)
	}

	seen := make(map[string]struct{}, 2048)
	batch := make([]DiscoveredCandidateInput, 0, leaderboardMaxBatchSize)
	total := 0
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		n, bErr := w.traderReg.BatchUpsertDiscoveredCandidates(ctx, w.cfg.Network, batch)
		total += n
		batch = batch[:0]
		return bErr
	}

	for dec.More() {
		if ctx.Err() != nil {
			return total, ctx.Err()
		}
		var v hlVaultEntry
		if dErr := dec.Decode(&v); dErr != nil {
			return total, fmt.Errorf("decode vault entry: %w", dErr)
		}
		if v.Summary.IsClosed {
			continue
		}
		tvl := parseFloatSafe(v.Summary.TVL)
		if tvl < vaultMinTVLUSDC {
			continue
		}
		leader := strings.ToLower(strings.TrimSpace(v.Summary.Leader))
		if len(leader) != 42 || !strings.HasPrefix(leader, "0x") {
			continue
		}
		if _, dup := seen[leader]; dup {
			continue
		}
		seen[leader] = struct{}{}
		priority := 1200.0 + math.Min(math.Log10(math.Max(tvl, 1.0)), 7.0)*80.0
		batch = append(batch, DiscoveredCandidateInput{
			Address:         leader,
			DiscoverySource: "hl_vaults",
			FirstSeenMs:     nowMs,
			LastSeenMs:      nowMs,
			PriorityScore:   priority,
		})
		if len(batch) >= leaderboardMaxBatchSize {
			if fErr := flush(); fErr != nil {
				return total, fErr
			}
		}
	}
	if fErr := flush(); fErr != nil {
		return total, fErr
	}
	return total, nil
}

func parseFloatSafe(raw string) float64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}
