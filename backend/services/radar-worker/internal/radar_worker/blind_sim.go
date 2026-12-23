package radar_worker

import (
	"math"
	"sort"
	"strings"
)

const (
	blindSimFeeBps  = 4.5
	blindSimSlipBps = 5.0
	thirtyDaysMs    = int64(30 * 24 * 60 * 60 * 1000)
	fifteenDaysMs   = int64(15 * 24 * 60 * 60 * 1000)
)

type blindSizingMode string

const (
	sizingFixedMargin  blindSizingMode = "fixed_margin"
	sizingProportional blindSizingMode = "proportional"
)

type blindSimConfig struct {
	name        string
	mode        blindSizingMode
	initEq      float64
	marginRatio float64 // fixed_margin 模式使用
	scaleFactor float64 // proportional 模式使用
	leverage    float64
	stopLossPct float64
}

var fixedMarginConfigs30d = []blindSimConfig{
	{name: "C1_3x_sl10", mode: sizingFixedMargin, initEq: 10000, marginRatio: 0.05, leverage: 3, stopLossPct: 0.10},
	{name: "C2_5x_sl6", mode: sizingFixedMargin, initEq: 10000, marginRatio: 0.05, leverage: 5, stopLossPct: 0.06},
	{name: "C3_10x_sl6", mode: sizingFixedMargin, initEq: 10000, marginRatio: 0.10, leverage: 10, stopLossPct: 0.06},
	{name: "C4_1k_10x", mode: sizingFixedMargin, initEq: 1000, marginRatio: 0.10, leverage: 10, stopLossPct: 0.06},
}

const fixedMarginRepIdx = 1 // C2_5x_sl6

var proportionalConfigs30d = []blindSimConfig{
	{name: "P1_5x_sl6", mode: sizingProportional, initEq: 10000, scaleFactor: 1.0, leverage: 5, stopLossPct: 0.06},
	{name: "P2_3x_sl10", mode: sizingProportional, initEq: 10000, scaleFactor: 1.0, leverage: 3, stopLossPct: 0.10},
}

const proportionalRepIdx = 0 // P1_5x_sl6

type blindThresholds struct {
	minRet          float64
	maxDD           float64
	minTrades       int
	minExMaxRet     float64
	minRet7d        float64
	minRetH1        float64
	minRetH2        float64
	requireOneHalfW bool
	minHalfWin      float64
}

var entryThresholds = blindThresholds{
	minRet:          0.01,  // +1.0%
	maxDD:           0.40,  // 40%
	minTrades:       10,    // 近 30d 至少 10 笔
	minExMaxRet:     0.0,   // 去最大单笔盈利后 >= 0
	minRet7d:        0.0,   // 近 7d >= 0
	minRetH1:        -0.05, // 前 15d > -5%
	minRetH2:        -0.02, // 后 15d > -2%
	requireOneHalfW: true,
	minHalfWin:      0.005, // 至少一个半窗 > +0.5%
}

var retainThresholds = blindThresholds{
	minRet:          0.0,   // > 0%
	maxDD:           0.50,  // 50%
	minTrades:       8,     // 近 30d 至少 8 笔
	minExMaxRet:     -0.02, // 去最大单笔盈利后 > -2%
	minRet7d:        -0.03, // 近 7d > -3%
	minRetH1:        -0.10, // 前 15d > -10%
	minRetH2:        -0.06, // 后 15d > -6%
	requireOneHalfW: false,
}

type blindSimResult struct {
	ret      float64
	exMaxRet float64
	maxDD    float64
	trades   int
	liqs     int
	stops    int
	fundNet  float64
}

// ModeMatrixOutcome 记录单个仓位模式（fixed_margin 或 proportional）的 30d/15d/7d/去极值评估结果。
type ModeMatrixOutcome struct {
	Mode       string  `json:"mode"`
	EntryPass  bool    `json:"entry_pass"`
	RetainPass bool    `json:"retain_pass"`
	Ret5x      float64 `json:"ret_5x"`
	MinRet     float64 `json:"min_ret"`
	Ret7d      float64 `json:"ret_7d"`
	RetH1      float64 `json:"ret_h1"`
	RetH2      float64 `json:"ret_h2"`
	ExMaxRet   float64 `json:"ex_max_ret"`
	MaxDD      float64 `json:"max_dd"`
	Liqs       int     `json:"liqs"`
	Trades     int     `json:"trades"`
	FundNet    float64 `json:"fund_net"`
}

// BlindSimSummary 汇总单个交易员在正向与反向双模式真实历史盲跟矩阵下的综合结果。
type BlindSimSummary struct {
	Precision string `json:"precision"` // "1h" | "15m"

	ForwardPass       bool     `json:"forward_pass"`
	ForwardRetainPass bool     `json:"forward_retain_pass"`
	FwdVerifiedModes  []string `json:"fwd_verified_modes"`
	Fwd5xRet          float64  `json:"fwd_5x_ret"`
	FwdMinRet         float64  `json:"fwd_min_ret"`
	Fwd7dRet          float64  `json:"fwd_7d_ret"`
	FwdH1Ret          float64  `json:"fwd_h1_ret"`
	FwdH2Ret          float64  `json:"fwd_h2_ret"`
	FwdExMaxRet       float64  `json:"fwd_ex_max_ret"`
	FwdMaxDD          float64  `json:"fwd_max_dd"`
	FwdLiqs           int      `json:"fwd_liqs"`
	FwdTrades         int      `json:"fwd_trades"`
	FwdFundNet        float64  `json:"fwd_fund_net"`

	ReversePass       bool     `json:"reverse_pass"`
	ReverseRetainPass bool     `json:"reverse_retain_pass"`
	RevVerifiedModes  []string `json:"rev_verified_modes"`
	Rev5xRet          float64  `json:"rev_5x_ret"`
	RevMinRet         float64  `json:"rev_min_ret"`
	Rev7dRet          float64  `json:"rev_7d_ret"`
	RevH1Ret          float64  `json:"rev_h1_ret"`
	RevH2Ret          float64  `json:"rev_h2_ret"`
	RevExMaxRet       float64  `json:"rev_ex_max_ret"`
	RevMaxDD          float64  `json:"rev_max_dd"`
	RevLiqs           int      `json:"rev_liqs"`
	RevTrades         int      `json:"rev_trades"`
	RevFundNet        float64  `json:"rev_fund_net"`
}

// AnyCandidatePass 判断当前初筛结果是否存在任意可能通过入榜或同向保级的方向（用于触发 15m 精验）。
func (s BlindSimSummary) AnyCandidatePass(existingDir string) bool {
	if s.ForwardPass || s.ReversePass {
		return true
	}
	if existingDir == FollowDirectionForward && s.ForwardRetainPass {
		return true
	}
	if existingDir == FollowDirectionReverse && s.ReverseRetainPass {
		return true
	}
	return false
}

type blindSimPos struct {
	isLong bool
	size   float64
	entry  float64
	margin float64
	mark   float64
	sl     float64
	liq    float64
}

func isFilteredCoin(coin string) bool {
	c := strings.TrimSpace(coin)
	return c == "" || strings.HasPrefix(c, "@") || strings.HasPrefix(c, "#")
}

func flipFillSideDir(side, dir string) (string, string) {
	s2 := "B"
	switch strings.ToUpper(strings.TrimSpace(side)) {
	case "B", "BUY":
		s2 = "A"
	case "A", "S", "SELL":
		s2 = "B"
	}
	d := strings.TrimSpace(dir)
	switch {
	case strings.EqualFold(d, "Open Long"):
		return s2, "Open Short"
	case strings.EqualFold(d, "Open Short"):
		return s2, "Open Long"
	case strings.EqualFold(d, "Close Long"):
		return s2, "Close Short"
	case strings.EqualFold(d, "Close Short"):
		return s2, "Close Long"
	case strings.EqualFold(d, "Long > Short"):
		return s2, "Short > Long"
	case strings.EqualFold(d, "Short > Long"):
		return s2, "Long > Short"
	case strings.EqualFold(d, "Buy"):
		return s2, "Sell"
	case strings.EqualFold(d, "Sell"):
		return s2, "Buy"
	default:
		return s2, d
	}
}

func groupFundingsByCoin(fundings []FundingPayment) map[string][]FundingPayment {
	if len(fundings) == 0 {
		return nil
	}
	out := make(map[string][]FundingPayment, 16)
	for _, fp := range fundings {
		if isFilteredCoin(fp.Coin) || fp.FundingRate == 0 {
			continue
		}
		out[fp.Coin] = append(out[fp.Coin], fp)
	}
	for c := range out {
		arr := out[c]
		sort.Slice(arr, func(i, j int) bool {
			return arr[i].FundingTimeMs < arr[j].FundingTimeMs
		})
	}
	return out
}

func simulateBlind(
	fills []TraderFill,
	fundingsByCoin map[string][]FundingPayment,
	candlesByCoin map[string][]CandleBar,
	whaleEquity float64,
	startMs, endMs int64,
	reverse bool,
	cfg blindSimConfig,
) blindSimResult {
	cash := cfg.initEq
	peak := cfg.initEq
	maxDD := 0.0
	positions := make(map[string]*blindSimPos, 8)
	trades := 0
	liqs := 0
	stops := 0
	fundNet := 0.0
	maxSingleWin := 0.0

	feeR := blindSimFeeBps / 10000.0
	slipR := blindSimSlipBps / 10000.0
	mmr := math.Max(0.5/cfg.leverage, 0.005)
	invLev := 1.0 / cfg.leverage
	effStop := 0.0
	if cfg.stopLossPct > 0 {
		effStop = math.Min(cfg.stopLossPct, math.Abs(invLev-mmr)*0.8)
	}
	effectiveWhaleEq := math.Max(whaleEquity, 10000.0)

	equity := func() float64 {
		eq := cash
		for _, p := range positions {
			upnl := (p.entry - p.mark) * p.size
			if p.isLong {
				upnl = (p.mark - p.entry) * p.size
			}
			eq += p.margin + upnl
		}
		return eq
	}

	updateDD := func() {
		eq := equity()
		if eq > peak {
			peak = eq
		}
		if peak > 0 {
			dd := (peak - eq) / peak
			if dd > maxDD {
				maxDD = dd
			}
		}
	}

	applyFundingWindow := func(coin string, p *blindSimPos, t0, t1 int64) {
		if len(fundingsByCoin) == 0 || t1 <= t0 {
			return
		}
		fps := fundingsByCoin[coin]
		if len(fps) == 0 {
			return
		}
		i0 := sort.Search(len(fps), func(i int) bool { return fps[i].FundingTimeMs > t0 })
		i1 := sort.Search(len(fps), func(i int) bool { return fps[i].FundingTimeMs > t1 })
		for idx := i0; idx < i1; idx++ {
			notional := p.size * p.mark
			if notional <= 0 {
				continue
			}
			// 多头在正费率下支付资金费，空头在正费率下收取资金费。
			delta := notional * fps[idx].FundingRate
			if p.isLong {
				delta = -delta
			}
			cash += delta
			fundNet += delta
		}
	}

	scanBars := func(t0, t1 int64) {
		if len(positions) == 0 || t1 <= t0 {
			return
		}
		for coin, p := range positions {
			bars := candlesByCoin[coin]
			if len(bars) == 0 {
				applyFundingWindow(coin, p, t0, t1)
				continue
			}
			i0 := sort.Search(len(bars), func(i int) bool { return bars[i].CloseTimeMs > t0 })
			i1 := sort.Search(len(bars), func(i int) bool { return bars[i].CloseTimeMs > t1 })
			if i0 >= i1 {
				applyFundingWindow(coin, p, t0, t1)
				continue
			}
			prevT := t0
			closed := false
			for idx := i0; idx < i1; idx++ {
				b := bars[idx]
				applyFundingWindow(coin, p, prevT, b.CloseTimeMs)
				prevT = b.CloseTimeMs
				p.mark = b.Close
				if p.isLong {
					if p.liq > 0 && b.Low <= p.liq {
						liqs++
						delete(positions, coin)
						closed = true
						break
					}
					if p.sl > 0 && b.Low <= p.sl {
						execPx := p.sl * (1 - slipR)
						pnl := (execPx - p.entry) * p.size
						fee := execPx * p.size * feeR
						realized := pnl - fee
						if realized > maxSingleWin {
							maxSingleWin = realized
						}
						cash += math.Max(p.margin+realized, 0)
						stops++
						delete(positions, coin)
						closed = true
						break
					}
				} else {
					if p.liq > 0 && b.High >= p.liq {
						liqs++
						delete(positions, coin)
						closed = true
						break
					}
					if p.sl > 0 && b.High >= p.sl {
						execPx := p.sl * (1 + slipR)
						pnl := (p.entry - execPx) * p.size
						fee := execPx * p.size * feeR
						realized := pnl - fee
						if realized > maxSingleWin {
							maxSingleWin = realized
						}
						cash += math.Max(p.margin+realized, 0)
						stops++
						delete(positions, coin)
						closed = true
						break
					}
				}
			}
			if !closed && prevT < t1 {
				applyFundingWindow(coin, p, prevT, t1)
			}
		}
	}

	closePos := func(coin string, px float64) {
		p, ok := positions[coin]
		if !ok {
			return
		}
		delete(positions, coin)
		execPx := px * (1 + slipR)
		pnl := (p.entry - execPx) * p.size
		if p.isLong {
			execPx = px * (1 - slipR)
			pnl = (execPx - p.entry) * p.size
		}
		fee := execPx * p.size * feeR
		realized := pnl - fee
		if realized > maxSingleWin {
			maxSingleWin = realized
		}
		cash += math.Max(p.margin+realized, 0)
		trades++
	}

	lastT := startMs
	for _, f := range fills {
		if f.FillTimeMs < startMs || f.FillTimeMs > endMs {
			continue
		}
		if isFilteredCoin(f.Coin) || f.Px <= 0 || f.Sz <= 0 {
			continue
		}
		scanBars(lastT, f.FillTimeMs)
		lastT = f.FillTimeMs
		if p, ok := positions[f.Coin]; ok {
			p.mark = f.Px
		}
		side, dir := f.Side, f.Dir
		if reverse {
			side, dir = flipFillSideDir(side, dir)
		}
		upperSide := strings.ToUpper(strings.TrimSpace(side))
		isBuy := upperSide == "B" || upperSide == "BUY"
		dl := strings.ToLower(strings.TrimSpace(dir))
		isClose := strings.Contains(dl, "close") || dl == "sell"
		isFlip := strings.Contains(dl, ">")

		if isClose {
			closePos(f.Coin, f.Px)
			updateDD()
			continue
		}
		if isFlip {
			if p, ok := positions[f.Coin]; ok && p.isLong != isBuy {
				closePos(f.Coin, f.Px)
			}
		}
		if p, ok := positions[f.Coin]; ok && p.isLong != isBuy {
			continue
		}

		eq := equity()
		if eq <= 0 || cash <= 10 {
			continue
		}
		usedMargin := 0.0
		for _, p := range positions {
			usedMargin += p.margin
		}
		if usedMargin >= eq*0.70 {
			continue
		}

		var targetMargin float64
		if cfg.mode == sizingProportional {
			fillNtl := math.Abs(f.NotionalUSD)
			if fillNtl <= 0 {
				fillNtl = f.Px * f.Sz
			}
			whaleMargin := fillNtl / cfg.leverage
			scale := cfg.scaleFactor
			if scale <= 0 {
				scale = 1.0
			}
			targetMargin = eq * (whaleMargin / effectiveWhaleEq) * scale
			coinRemain := eq*0.25 - 0
			if p, ok := positions[f.Coin]; ok {
				coinRemain = eq*0.25 - p.margin
			}
			if coinRemain <= 0 {
				continue
			}
			targetMargin = math.Min(targetMargin, math.Min(cash*0.95, coinRemain))
		} else {
			targetMargin = math.Min(cfg.initEq*cfg.marginRatio, cash*0.95)
			if p, ok := positions[f.Coin]; ok && p.margin+targetMargin > eq*0.25 {
				continue
			}
		}
		if targetMargin <= 0 {
			continue
		}
		notional := targetMargin * cfg.leverage
		if notional < 10 {
			continue
		}
		execPx := f.Px * (1 - slipR)
		if isBuy {
			execPx = f.Px * (1 + slipR)
		}
		fee := notional * feeR
		if cash < targetMargin+fee {
			continue
		}
		addSz := notional / execPx
		cash -= targetMargin + fee
		if p, ok := positions[f.Coin]; ok {
			newSz := p.size + addSz
			p.entry = (p.entry*p.size + execPx*addSz) / newSz
			p.size = newSz
			p.margin += targetMargin
			p.mark = f.Px
		} else {
			liq := execPx * (1 + invLev) / (1 + mmr)
			sl := 0.0
			if isBuy {
				liq = execPx * (1 - invLev) / (1 - mmr)
				if effStop > 0 {
					sl = execPx * (1 - effStop)
				}
			} else if effStop > 0 {
				sl = execPx * (1 + effStop)
			}
			positions[f.Coin] = &blindSimPos{
				isLong: isBuy,
				size:   addSz,
				entry:  execPx,
				margin: targetMargin,
				mark:   f.Px,
				sl:     sl,
				liq:    liq,
			}
		}
		trades++
		updateDD()
	}

	scanBars(lastT, endMs)
	for coin, p := range positions {
		bars := candlesByCoin[coin]
		if len(bars) > 0 {
			idx := sort.Search(len(bars), func(i int) bool { return bars[i].CloseTimeMs > endMs }) - 1
			if idx >= 0 {
				p.mark = bars[idx].Close
			}
		}
	}
	updateDD()

	finalEq := equity()
	ret := 0.0
	exMaxRet := 0.0
	if cfg.initEq > 0 {
		ret = (finalEq - cfg.initEq) / cfg.initEq
		exMaxRet = (finalEq - cfg.initEq - maxSingleWin) / cfg.initEq
	}
	return blindSimResult{
		ret:      finiteSanitize(ret),
		exMaxRet: finiteSanitize(exMaxRet),
		maxDD:    finiteClamp(maxDD, 0, 1),
		trades:   trades,
		liqs:     liqs,
		stops:    stops,
		fundNet:  finiteSanitize(fundNet),
	}
}

func checkThresholds(
	allRetPass bool,
	minRet float64,
	maxDD float64,
	totalLiqs int,
	rep blindSimResult,
	res7d blindSimResult,
	resH1 blindSimResult,
	resH2 blindSimResult,
	th blindThresholds,
) bool {
	if !allRetPass || minRet <= th.minRet || totalLiqs != 0 || maxDD >= th.maxDD {
		return false
	}
	if rep.trades < th.minTrades || rep.exMaxRet < th.minExMaxRet {
		return false
	}
	if res7d.ret < th.minRet7d {
		return false
	}
	if resH1.trades >= 2 && resH1.ret <= th.minRetH1 {
		return false
	}
	if resH2.trades >= 2 && resH2.ret <= th.minRetH2 {
		return false
	}
	if th.requireOneHalfW && resH1.ret <= th.minHalfWin && resH2.ret <= th.minHalfWin {
		return false
	}
	return true
}

func evalModeGroup(
	mode blindSizingMode,
	configs []blindSimConfig,
	repIdx int,
	fills []TraderFill,
	fundingsByCoin map[string][]FundingPayment,
	candlesByCoin map[string][]CandleBar,
	whaleEquity float64,
	asOfMs int64,
	reverse bool,
) ModeMatrixOutcome {
	from30d := asOfMs - thirtyDaysMs
	mid15d := asOfMs - fifteenDaysMs
	from7d := asOfMs - sevenDaysMs

	var (
		rep       blindSimResult
		minRet    = math.Inf(1)
		maxDD     float64
		totalLiqs int
		entryAll  = true
		retainAll = true
	)
	for i, cfg := range configs {
		res := simulateBlind(fills, fundingsByCoin, candlesByCoin, whaleEquity, from30d, asOfMs, reverse, cfg)
		if i == repIdx {
			rep = res
		}
		if res.ret < minRet {
			minRet = res.ret
		}
		if res.maxDD > maxDD {
			maxDD = res.maxDD
		}
		totalLiqs += res.liqs
		if res.ret <= entryThresholds.minRet || res.liqs != 0 || res.maxDD >= entryThresholds.maxDD {
			entryAll = false
		}
		if res.ret <= retainThresholds.minRet || res.liqs != 0 || res.maxDD >= retainThresholds.maxDD {
			retainAll = false
		}
	}
	if math.IsInf(minRet, 0) || math.IsNaN(minRet) {
		minRet = 0
	}

	repCfg := configs[repIdx]
	res7d := simulateBlind(fills, fundingsByCoin, candlesByCoin, whaleEquity, from7d, asOfMs, reverse, repCfg)
	resH1 := simulateBlind(fills, fundingsByCoin, candlesByCoin, whaleEquity, from30d, mid15d, reverse, repCfg)
	resH2 := simulateBlind(fills, fundingsByCoin, candlesByCoin, whaleEquity, mid15d, asOfMs, reverse, repCfg)

	entryPass := checkThresholds(entryAll, minRet, maxDD, totalLiqs, rep, res7d, resH1, resH2, entryThresholds)
	retainPass := checkThresholds(retainAll, minRet, maxDD, totalLiqs, rep, res7d, resH1, resH2, retainThresholds)

	return ModeMatrixOutcome{
		Mode:       string(mode),
		EntryPass:  entryPass,
		RetainPass: retainPass,
		Ret5x:      rep.ret,
		MinRet:     minRet,
		Ret7d:      res7d.ret,
		RetH1:      resH1.ret,
		RetH2:      resH2.ret,
		ExMaxRet:   rep.exMaxRet,
		MaxDD:      maxDD,
		Liqs:       totalLiqs,
		Trades:     rep.trades,
		FundNet:    rep.fundNet,
	}
}

func aggregateDirectionOutcomes(fixed, prop ModeMatrixOutcome) (entryPass, retainPass bool, verifiedModes []string, best ModeMatrixOutcome) {
	verifiedModes = make([]string, 0, 2)
	if fixed.EntryPass {
		verifiedModes = append(verifiedModes, fixed.Mode)
	}
	if prop.EntryPass {
		verifiedModes = append(verifiedModes, prop.Mode)
	}
	entryPass = len(verifiedModes) > 0
	retainPass = fixed.RetainPass || prop.RetainPass

	// 优先选严入榜通过的模式；若双过或双未过，取 minRet 更高者作为展示代表。
	switch {
	case fixed.EntryPass && !prop.EntryPass:
		best = fixed
	case prop.EntryPass && !fixed.EntryPass:
		best = prop
	case fixed.RetainPass && !prop.RetainPass:
		best = fixed
	case prop.RetainPass && !fixed.RetainPass:
		best = prop
	case prop.MinRet > fixed.MinRet:
		best = prop
	default:
		best = fixed
	}
	return entryPass, retainPass, verifiedModes, best
}

// RunBlindCopyMatrix 对已按时间升序排列的成交序列执行路线 2 双模式（fixed_margin + proportional）+ 真实资金费 + 跨期去极值 + 双阈值迟滞矩阵测试。
func RunBlindCopyMatrix(
	sortedFills []TraderFill,
	fundings []FundingPayment,
	whaleEquity float64,
	candlesByCoin map[string][]CandleBar,
	asOfMs int64,
	precision string,
) BlindSimSummary {
	if precision == "" {
		precision = "1h"
	}
	fundByCoin := groupFundingsByCoin(fundings)

	fwdFixed := evalModeGroup(sizingFixedMargin, fixedMarginConfigs30d, fixedMarginRepIdx, sortedFills, fundByCoin, candlesByCoin, whaleEquity, asOfMs, false)
	fwdProp := evalModeGroup(sizingProportional, proportionalConfigs30d, proportionalRepIdx, sortedFills, fundByCoin, candlesByCoin, whaleEquity, asOfMs, false)
	fwdEntry, fwdRetain, fwdModes, fwdBest := aggregateDirectionOutcomes(fwdFixed, fwdProp)

	revFixed := evalModeGroup(sizingFixedMargin, fixedMarginConfigs30d, fixedMarginRepIdx, sortedFills, fundByCoin, candlesByCoin, whaleEquity, asOfMs, true)
	revProp := evalModeGroup(sizingProportional, proportionalConfigs30d, proportionalRepIdx, sortedFills, fundByCoin, candlesByCoin, whaleEquity, asOfMs, true)
	revEntry, revRetain, revModes, revBest := aggregateDirectionOutcomes(revFixed, revProp)

	return BlindSimSummary{
		Precision: precision,

		ForwardPass:       fwdEntry,
		ForwardRetainPass: fwdRetain,
		FwdVerifiedModes:  fwdModes,
		Fwd5xRet:          fwdBest.Ret5x,
		FwdMinRet:         fwdBest.MinRet,
		Fwd7dRet:          fwdBest.Ret7d,
		FwdH1Ret:          fwdBest.RetH1,
		FwdH2Ret:          fwdBest.RetH2,
		FwdExMaxRet:       fwdBest.ExMaxRet,
		FwdMaxDD:          fwdBest.MaxDD,
		FwdLiqs:           fwdBest.Liqs,
		FwdTrades:         fwdBest.Trades,
		FwdFundNet:        fwdBest.FundNet,

		ReversePass:       revEntry,
		ReverseRetainPass: revRetain,
		RevVerifiedModes:  revModes,
		Rev5xRet:          revBest.Ret5x,
		RevMinRet:         revBest.MinRet,
		Rev7dRet:          revBest.Ret7d,
		RevH1Ret:          revBest.RetH1,
		RevH2Ret:          revBest.RetH2,
		RevExMaxRet:       revBest.ExMaxRet,
		RevMaxDD:          revBest.MaxDD,
		RevLiqs:           revBest.Liqs,
		RevTrades:         revBest.Trades,
		RevFundNet:        revBest.FundNet,
	}
}
