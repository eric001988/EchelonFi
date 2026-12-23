package trade_collector

import (
	"context"
	"log/slog"
	"math"
	"strings"
	"sync"
	"time"

	"echelonfi/pkg/hlsdk"
)

const (
	l2MinActiveDays14d = 3
	l2MinVlm14dUSD     = 20_000.0
	l2MaxMakerRatioMM  = 0.85
	l2MinEquityUSDC    = 1_000.0
	l2MinMonthVlmUSD   = 50_000.0
	l2MinWeekVlmUSD    = 15_000.0
	l2MinEdgeBpsNoise  = 3.0
)

// L2FeesStats 汇总 userFees 解析出的近 14~15 天活跃度与做市商特征。
type L2FeesStats struct {
	ActiveDays14d int
	TotalCrossUSD float64
	TotalAddUSD   float64
	TotalVlm14d   float64
	MakerRatio14d float64
	TakerRatio14d float64
	UserAddRate   float64
	UserCrossRate float64
}

// L2PrefilterDecision 描述单步 L2 评估结论（供短路判断与落库使用）。
type L2PrefilterDecision struct {
	BackfillStatus  string // l2_passed | l2_pruned
	AntiCheatStatus string
	Reasons         []string
	PriorityScore   float64
	TakerRatio      *float64
	Metrics         map[string]any
}

// L2PrefilterSummary 汇总单轮 L2 预筛执行统计。
type L2PrefilterSummary struct {
	Checked        int
	Passed         int
	Pruned         int
	PrunedMM       int
	PrunedInactive int
	PrunedNoise    int
	ShortCircuited int
	Errors         int
}

// EvaluateUserFeesL2 执行 L2 Step A（先查 userFees 20 weight，命中即短路不查 portfolio）。
func EvaluateUserFeesL2(resp hlsdk.UserFeesResponse) (L2FeesStats, *L2PrefilterDecision) {
	var st L2FeesStats
	st.UserAddRate = parseFloatSafe(resp.UserAddRate)
	st.UserCrossRate = parseFloatSafe(resp.UserCrossRate)

	for _, d := range resp.DailyUserVlm {
		cross := math.Max(parseFloatSafe(d.UserCross), 0)
		add := math.Max(parseFloatSafe(d.UserAdd), 0)
		st.TotalCrossUSD += cross
		st.TotalAddUSD += add
		if cross+add > 0 {
			st.ActiveDays14d++
		}
	}
	st.TotalVlm14d = st.TotalCrossUSD + st.TotalAddUSD
	if st.TotalVlm14d > 0 {
		st.MakerRatio14d = st.TotalAddUSD / st.TotalVlm14d
		st.TakerRatio14d = st.TotalCrossUSD / st.TotalVlm14d
	}

	metrics := map[string]any{
		"l2_active_days_14d": st.ActiveDays14d,
		"l2_vlm_14d_usd":     round2(st.TotalVlm14d),
		"l2_maker_ratio_14d": round4(st.MakerRatio14d),
		"l2_taker_ratio_14d": round4(st.TakerRatio14d),
		"l2_user_add_rate":   st.UserAddRate,
	}
	var trPtr *float64
	if st.TotalVlm14d > 0 {
		tr := st.TakerRatio14d
		trPtr = &tr
	}

	switch {
	case st.UserAddRate < 0:
		return st, &L2PrefilterDecision{
			BackfillStatus:  "l2_pruned",
			AntiCheatStatus: "rejected_mm",
			Reasons:         []string{"l2_mm_negative_fee_rebate"},
			TakerRatio:      trPtr,
			Metrics:         metrics,
		}
	case st.TotalVlm14d > 0 && st.MakerRatio14d >= l2MaxMakerRatioMM:
		return st, &L2PrefilterDecision{
			BackfillStatus:  "l2_pruned",
			AntiCheatStatus: "rejected_mm",
			Reasons:         []string{"l2_mm_high_maker_ratio"},
			TakerRatio:      trPtr,
			Metrics:         metrics,
		}
	case st.ActiveDays14d < l2MinActiveDays14d || st.TotalVlm14d < l2MinVlm14dUSD:
		return st, &L2PrefilterDecision{
			BackfillStatus:  "l2_pruned",
			AntiCheatStatus: "rejected_inactive",
			Reasons:         []string{"l2_inactive_low_days_or_vlm"},
			TakerRatio:      trPtr,
			Metrics:         metrics,
		}
	default:
		return st, nil
	}
}

// EvaluatePortfolioL2 执行 L2 Step B（在 userFees 过关后再查 portfolio 20 weight，宁松勿误杀）。
func EvaluatePortfolioL2(resp hlsdk.PortfolioResponse, fees L2FeesStats) L2PrefilterDecision {
	monthPeriod := pickPortfolioPeriod(resp, "perpMonth", "month")
	weekPeriod := pickPortfolioPeriod(resp, "perpWeek", "week")

	eqPerpMonth := lastPortfolioVal(resp["perpMonth"].AccountValueHistory)
	eqMonth := lastPortfolioVal(resp["month"].AccountValueHistory)
	currentEquity := math.Max(eqPerpMonth, eqMonth)

	monthVlm := math.Max(parseFloatSafe(monthPeriod.Vlm), 0)
	weekVlm := math.Max(parseFloatSafe(weekPeriod.Vlm), 0)
	monthPnL := portfolioDeltaPnL(monthPeriod.PnlHistory)
	weekPnL := portfolioDeltaPnL(weekPeriod.PnlHistory)

	var monthEdgeBps, weekEdgeBps float64
	if monthVlm > 0 {
		monthEdgeBps = math.Abs(monthPnL) / monthVlm * 10_000.0
	}
	if weekVlm > 0 {
		weekEdgeBps = math.Abs(weekPnL) / weekVlm * 10_000.0
	}
	curveMaxDD := math.Max(curveMaxDrawdown(monthPeriod.AccountValueHistory), curveMaxDrawdown(weekPeriod.AccountValueHistory))

	var trPtr *float64
	if fees.TotalVlm14d > 0 {
		tr := fees.TakerRatio14d
		trPtr = &tr
	}

	metrics := map[string]any{
		"l2_active_days_14d": fees.ActiveDays14d,
		"l2_vlm_14d_usd":     round2(fees.TotalVlm14d),
		"l2_maker_ratio_14d": round4(fees.MakerRatio14d),
		"l2_taker_ratio_14d": round4(fees.TakerRatio14d),
		"l2_user_add_rate":   fees.UserAddRate,
		"l2_equity_usdc":     round2(currentEquity),
		"l2_month_vlm_usd":   round2(monthVlm),
		"l2_week_vlm_usd":    round2(weekVlm),
		"l2_month_pnl_usdc":  round2(monthPnL),
		"l2_week_pnl_usdc":   round2(weekPnL),
		"l2_month_edge_bps":  round2(monthEdgeBps),
		"l2_week_edge_bps":   round2(weekEdgeBps),
		"l2_curve_max_dd":    round4(curveMaxDD),
	}

	switch {
	case currentEquity < l2MinEquityUSDC:
		return L2PrefilterDecision{
			BackfillStatus:  "l2_pruned",
			AntiCheatStatus: "rejected_inactive",
			Reasons:         []string{"l2_equity_below_min"},
			TakerRatio:      trPtr,
			Metrics:         metrics,
		}
	case monthVlm < l2MinMonthVlmUSD && weekVlm < l2MinWeekVlmUSD:
		return L2PrefilterDecision{
			BackfillStatus:  "l2_pruned",
			AntiCheatStatus: "rejected_inactive",
			Reasons:         []string{"l2_volume_below_min"},
			TakerRatio:      trPtr,
			Metrics:         metrics,
		}
	case monthVlm >= l2MinMonthVlmUSD && monthEdgeBps < l2MinEdgeBpsNoise && (weekVlm < 10_000.0 || weekEdgeBps < l2MinEdgeBpsNoise):
		return L2PrefilterDecision{
			BackfillStatus:  "l2_pruned",
			AntiCheatStatus: "rejected_mediocre_noise",
			Reasons:         []string{"l2_mediocre_zero_edge_noise"},
			TakerRatio:      trPtr,
			Metrics:         metrics,
		}
	default:
		bestEdge := math.Min(math.Max(monthEdgeBps, weekEdgeBps), 200.0)
		nextPriority := 2000.0 + bestEdge*10.0 + float64(fees.ActiveDays14d)*50.0
		return L2PrefilterDecision{
			BackfillStatus:  "l2_passed",
			AntiCheatStatus: "pending",
			Reasons:         []string{},
			PriorityScore:   nextPriority,
			TakerRatio:      trPtr,
			Metrics:         metrics,
		}
	}
}

func (w *Worker) runL2PrefilterLoop(ctx context.Context) {
	if w.traderReg == nil || w.extSource == nil {
		return
	}
	initTimer := time.NewTimer(6 * time.Second)
	select {
	case <-ctx.Done():
		initTimer.Stop()
		return
	case <-initTimer.C:
	}

	if _, err := w.RunL2PrefilterOnce(ctx); err != nil && ctx.Err() == nil {
		w.logger.Warn("trade_collector initial l2 prefilter failed", slog.String("error", err.Error()))
	}

	for {
		cfg := w.reloadTradersRuntimeConfig(ctx)
		interval := cfg.L2Interval
		if interval <= 0 {
			interval = 45 * time.Second
		}
		timer := time.NewTimer(interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			if !cfg.L2Enabled {
				continue
			}
			if _, err := w.RunL2PrefilterOnce(ctx); err != nil && ctx.Err() == nil {
				w.logger.Warn("trade_collector l2 prefilter failed", slog.String("error", err.Error()))
			}
		}
	}
}

// RunL2PrefilterOnce 执行一轮 L2 userFees(短路) -> portfolio 漏斗预筛，将候选分流至 l2_passed 或 l2_pruned。
func (w *Worker) RunL2PrefilterOnce(ctx context.Context) (L2PrefilterSummary, error) {
	var sum L2PrefilterSummary
	if w.traderReg == nil || w.extSource == nil {
		return sum, nil
	}
	cfg := w.reloadTradersRuntimeConfig(ctx)
	if !cfg.L2Enabled {
		return sum, nil
	}
	batchSize := max(cfg.L2BatchSize, 1)
	addrs, err := w.traderReg.ListCandidatesForL2Check(ctx, w.cfg.Network, int32(batchSize)) //nolint:gosec // <= 64
	if err != nil {
		return sum, err
	}
	if len(addrs) == 0 {
		return sum, nil
	}

	workers := min(max(cfg.L2Concurrency, 1), len(addrs))
	jobs := make(chan string, len(addrs))
	for _, a := range addrs {
		jobs <- strings.ToLower(strings.TrimSpace(a))
	}
	close(jobs)

	var mu sync.Mutex
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for addr := range jobs {
				if ctx.Err() != nil || addr == "" {
					return
				}
				fees, fErr := w.extSource.FetchUserFees(ctx, addr)
				if fErr != nil {
					mu.Lock()
					sum.Errors++
					mu.Unlock()
					w.logger.Debug("l2 prefilter fetch userFees failed", slog.String("trader", addr), slog.String("error", fErr.Error()))
					continue
				}
				feesStats, shortDecision := EvaluateUserFeesL2(fees)
				var dec L2PrefilterDecision
				shortCircuited := false
				if shortDecision != nil {
					dec = *shortDecision
					shortCircuited = true
				} else {
					pf, pErr := w.extSource.FetchPortfolio(ctx, addr)
					if pErr != nil {
						mu.Lock()
						sum.Errors++
						mu.Unlock()
						w.logger.Debug("l2 prefilter fetch portfolio failed", slog.String("trader", addr), slog.String("error", pErr.Error()))
						continue
					}
					dec = EvaluatePortfolioL2(pf, feesStats)
				}

				if mErr := w.traderReg.MarkCandidateL2Result(ctx, w.cfg.Network, L2ResultInput{
					Address:          addr,
					BackfillStatus:   dec.BackfillStatus,
					TakerRatio:       dec.TakerRatio,
					AntiCheatStatus:  dec.AntiCheatStatus,
					AntiCheatReasons: dec.Reasons,
					MetricsSnapshot:  dec.Metrics,
					PriorityScore:    dec.PriorityScore,
				}); mErr != nil {
					mu.Lock()
					sum.Errors++
					mu.Unlock()
					w.logger.Warn("l2 prefilter mark result failed", slog.String("trader", addr), slog.String("error", mErr.Error()))
					continue
				}

				mu.Lock()
				sum.Checked++
				if shortCircuited {
					sum.ShortCircuited++
				}
				if dec.BackfillStatus == "l2_passed" {
					sum.Passed++
				} else {
					sum.Pruned++
					switch dec.AntiCheatStatus {
					case "rejected_mm":
						sum.PrunedMM++
					case "rejected_inactive":
						sum.PrunedInactive++
					case "rejected_mediocre_noise":
						sum.PrunedNoise++
					}
				}
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	if sum.Checked > 0 || sum.Errors > 0 {
		w.logger.Info("trade_collector l2 prefilter completed",
			slog.Int("checked", sum.Checked),
			slog.Int("passed", sum.Passed),
			slog.Int("pruned", sum.Pruned),
			slog.Int("pruned_mm", sum.PrunedMM),
			slog.Int("pruned_inactive", sum.PrunedInactive),
			slog.Int("pruned_noise", sum.PrunedNoise),
			slog.Int("short_circuited", sum.ShortCircuited),
			slog.Int("errors", sum.Errors),
		)
	}
	return sum, nil
}

func pickPortfolioPeriod(resp hlsdk.PortfolioResponse, primary, fallback string) hlsdk.PortfolioPeriod {
	if p, ok := resp[primary]; ok && (len(p.AccountValueHistory) > 0 || len(p.PnlHistory) > 0 || parseFloatSafe(p.Vlm) > 0) {
		return p
	}
	return resp[fallback]
}

func lastPortfolioVal(pts []hlsdk.PortfolioPoint) float64 {
	if len(pts) == 0 {
		return 0
	}
	return parseFloatSafe(pts[len(pts)-1].Value)
}

func portfolioDeltaPnL(pts []hlsdk.PortfolioPoint) float64 {
	if len(pts) == 0 {
		return 0
	}
	first := parseFloatSafe(pts[0].Value)
	last := parseFloatSafe(pts[len(pts)-1].Value)
	return last - first
}

func curveMaxDrawdown(pts []hlsdk.PortfolioPoint) float64 {
	var peak, maxDD float64
	for _, pt := range pts {
		v := parseFloatSafe(pt.Value)
		if v <= 0 {
			continue
		}
		if v > peak {
			peak = v
		}
		if peak > 0 {
			dd := (peak - v) / peak
			if dd > maxDD {
				maxDD = dd
			}
		}
	}
	if maxDD < 0 {
		return 0
	}
	if maxDD > 1 {
		return 1
	}
	return maxDD
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func round4(v float64) float64 {
	return math.Round(v*10000) / 10000
}
