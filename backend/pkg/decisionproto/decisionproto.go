// Package decisionproto 收口回测与实盘共享的决策协议、匿名化 PIT Prompt、策略映射与分布健康监控。
// 零 IO、零业务版本号；问题集变更通过规范化 JSON 的 SHA-256 摘要自然区分缓存键。
package decisionproto

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
)

const (
	// SlippageOptionA 对应 <0.5% (strict_50bps)。
	SlippageOptionA = "A"
	// SlippageOptionB 对应 <1.0% (normal_100bps)。
	SlippageOptionB = "B"
	// SlippageOptionC 对应 <1.5% (loose_150bps)。
	SlippageOptionC = "C"
	// SlippageOptionD 对应 任何情况都不跟进 (reject)。
	SlippageOptionD = "D"

	// SlippageBandStrict50 对应 50 bps。
	SlippageBandStrict50 = "strict_50bps"
	// SlippageBandNormal100 对应 100 bps。
	SlippageBandNormal100 = "normal_100bps"
	// SlippageBandLoose150 对应 150 bps。
	SlippageBandLoose150 = "loose_150bps"
	// SlippageBandReject 对应拒单。
	SlippageBandReject = "reject"

	// RiskKeyTailLoss 是 Gemini Decisions API 单问风险评分键。
	RiskKeyTailLoss = "tail_loss_risk"

	// MaxSizeMultiplierHardCap 严锁仓位乘数上限为 1.0（跨多窗实证否决 >1.0 放大）。
	MaxSizeMultiplierHardCap = 1.0
)

// DefaultQuestions 返回经跨多窗独立样本外实证选出的 296B 单问 tail_loss_risk 定义（0..4）。
func DefaultQuestions() map[string]any {
	return map[string]any{
		RiskKeyTailLoss: map[string]any{
			"type":         "score",
			"instructions": "Tail-loss risk 0-4. Heavy pen:add=true,EXTREME.",
			"criteria": []string{
				"0:FRESH,MKR,LOW,FAV,low al",
				"1:FRESH,LOW/MID,ok al,ok w10",
				"2:FRESH HIGH/TKR/CROWD/vr/wk;calm ADD",
				"3:ADD MID+/CROWD/TKR/aa;FRESH EXTREME",
				"4:ADD dd/run/wk+vr/hi al;EXTREME cascade",
			},
		},
	}
}

// EnhancedQuestions 返回带显式 fd/w10/is_add/adv_add 锚点的强化单问（默认关闭，仅在配置显式启用时使用）。
func EnhancedQuestions() map[string]any {
	return map[string]any{
		RiskKeyTailLoss: map[string]any{
			"type":         "score",
			"instructions": "Tail-loss risk 0-4. Penalize is_add=true/adv_add=true, neg fd (crowded funding), COLD w10, EXTREME ATR; favor FRESH, pos fd, HOT/OK w10, MKR, LOW ATR.",
			"criteria": []string{
				"0:is_add=false,MKR,LOW,pos fd,HOT/OK w10,low al",
				"1:is_add=false,LOW/MID,fd>=0,OK w10,ok al",
				"2:FRESH HIGH/TKR/neg fd/COLD w10;or calm non-adv ADD",
				"3:is_add=true MID+/neg fd/COLD w10/TKR;FRESH EXTREME",
				"4:adv_add=true or ADD+neg fd+COLD w10/hi al;EXTREME cascade",
			},
		},
	}
}

// CanonicalQuestions 计算规范化问题集 JSON 与 SHA-256 hex 摘要（Go map 按键字典序确定性序列化）。
func CanonicalQuestions() (canonicalJSON, questionsHash string) {
	return marshalAndHash(DefaultQuestions())
}

// CanonicalQuestionsFor 根据是否启用强化锚点行返回对应规范化问题集 JSON 与 SHA-256 摘要。
func CanonicalQuestionsFor(enhanced bool) (canonicalJSON, questionsHash string) {
	if enhanced {
		return marshalAndHash(EnhancedQuestions())
	}
	return CanonicalQuestions()
}

func marshalAndHash(v any) (string, string) {
	raw, err := json.Marshal(v)
	if err != nil {
		raw = []byte("{}")
	}
	sum := sha256.Sum256(raw)
	return string(raw), hex.EncodeToString(sum[:])
}

// HashText 返回文本的 SHA-256 小写 hex 摘要。
func HashText(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// Candle 是用于纯数值指标计算的去重已收盘 K 线结构。
type Candle struct {
	OpenMs  int64
	CloseMs int64
	Open    float64
	High    float64
	Low     float64
	Close   float64
	Volume  float64
}

// DedupSortedCandles 按 CloseMs 升序排列并去重（同 CloseMs 保留最后一条有效 bar）。
func DedupSortedCandles(raw []Candle) []Candle {
	if len(raw) == 0 {
		return nil
	}
	cp := make([]Candle, len(raw))
	copy(cp, raw)
	sort.SliceStable(cp, func(i, j int) bool {
		return cp[i].CloseMs < cp[j].CloseMs
	})
	out := make([]Candle, 0, len(cp))
	for _, c := range cp {
		if c.CloseMs <= 0 {
			continue
		}
		if n := len(out); n > 0 && out[n-1].CloseMs == c.CloseMs {
			out[n-1] = c
			continue
		}
		out = append(out, c)
	}
	return out
}

// CandleIndicators 描述从去重已收盘 K 线计算出的匿名相对指标。
type CandleIndicators struct {
	ATR14_1hPct   float64
	ATR14_15mPct  float64
	Vol1hAnnPct   float64
	RSI14_1h      float64
	ZScore20_1h   float64
	VolRatio1h    float64
	Range24hPos   float64
	DDFrom24hHigh float64
	RunFrom24hLow float64
	WickRatio15m  float64
}

// ComputeCandleIndicators 基于已去重升序排列且均 <= cutoffMs 的 1h 与可选 15m K 线计算相对指标。
func ComputeCandleIndicators(c1h, c15m []Candle) CandleIndicators {
	ind := CandleIndicators{
		RSI14_1h:    50,
		VolRatio1h:  1,
		Range24hPos: 0.5,
	}
	if len(c15m) > 0 {
		last := c15m[len(c15m)-1]
		if rng := last.High - last.Low; rng > 0 {
			ind.WickRatio15m = ClampFloat(1-math.Abs(last.Close-last.Open)/rng, 0, 1)
		}
		ind.ATR14_15mPct = computeATRPct(c15m, 14)
	}
	if len(c1h) > 0 {
		last := c1h[len(c1h)-1]
		ind.ATR14_1hPct = computeATRPct(c1h, 14)
		ind.RSI14_1h = computeRSI(c1h, 14)
		ind.ZScore20_1h = computeZScore(c1h, 20)
		ind.Vol1hAnnPct = computeRealizedVolAnnPct(c1h, 24)
		ind.VolRatio1h = computeVolRatio(c1h, 24)

		win24 := c1h
		if len(win24) > 24 {
			win24 = win24[len(win24)-24:]
		}
		hi, lo := win24[0].High, win24[0].Low
		for _, c := range win24 {
			if c.High > hi {
				hi = c.High
			}
			if lo == 0 || (c.Low > 0 && c.Low < lo) {
				lo = c.Low
			}
		}
		if hi > lo {
			ind.Range24hPos = ClampFloat((last.Close-lo)/(hi-lo), 0, 1)
		}
		if hi > 0 {
			ind.DDFrom24hHigh = ClampFloat((last.Close/hi-1)*100, -80, 0)
		}
		if lo > 0 {
			ind.RunFrom24hLow = ClampFloat((last.Close/lo-1)*100, 0, 200)
		}
	}
	return ind
}

// ClassifyAssetClass 将币种符号映射为匿名资产类别（杜绝明文币名进入 Prompt）。
func ClassifyAssetClass(coin string) string {
	c := strings.ToUpper(strings.TrimSpace(coin))
	switch {
	case strings.HasPrefix(c, "XYZ:"):
		return "hip3_synth"
	case c == "BTC" || c == "ETH":
		return "major"
	case c == "SOL" || c == "BNB" || c == "XRP" || c == "AVAX" || c == "ADA" || c == "LINK" || c == "SUI" || c == "HYPE" || c == "APT" || c == "ARB" || c == "OP":
		return "l1_l2"
	case strings.Contains(c, "DOGE") || strings.Contains(c, "PEPE") || strings.Contains(c, "WIF") || strings.Contains(c, "SHIB") || strings.Contains(c, "BONK") || strings.Contains(c, "FART") || strings.Contains(c, "PUMP") || strings.Contains(c, "MEME"):
		return "meme"
	default:
		return "alt"
	}
}

// PITInput 封装严格 PIT 且 100% 匿名化的提示词渲染入参。
// 严禁包含：交易者地址、币种名、绝对日期/时间戳、绝对价格、绝对 USD 金额。
type PITInput struct {
	AssetClass         string
	Action             string // open_long / open_short / add_long / add_short / flip_open_long / flip_open_short
	Side               string // LONG / SHORT
	IsAdd              bool
	IsAdvAdd           bool
	IsTaker            bool
	TrRelSize          float64
	HourOfDayUTC       int
	TrFillsTotal       int
	TrFills24h         int
	TrTradesPerDay     float64
	TrClosedCount      int
	TrWinRate          float64
	TrProfitFactor     float64
	TrAvgWinBps        float64
	TrAvgLossBps       float64
	TrTakerRatio       float64
	TrDrawdownPct      float64
	TrRecent10WR       float64
	TrRecent30WR       float64
	TrConsecWins       int
	TrConsecLosses     int
	TrCoinClosedCount  int
	TrCoinWinRate      float64
	TrCoinRecentPnLSig float64
	TrAdverseAddCount  int
	TrSinceLastMin     float64
	ATR14_15mPct       float64
	ATR14_1hPct        float64
	Vol1hAnnPct        float64
	RSI14_1h           float64
	ZScore20_1h        float64
	VolRatio1h         float64
	Range24hPos        float64
	DDFrom24hHigh      float64
	RunFrom24hLow      float64
	WickRatio15m       float64
	FundingBpsPer8h    float64
	Funding24hAvgBps   float64
	FundingAligned     string // favorable / crowded_against / neutral
}

// FormatAnonymousPrompt 按精简匿名 S/T/R/V/F/Q/P 格式渲染确定性 Prompt（约 391B，~447 input tokens）。
// enhanced=true 时在 P: 行前插入显式 E:fd/w10/is_add/adv_add 锚点行。
func FormatAnonymousPrompt(f PITInput, enhanced bool) string {
	var b strings.Builder
	b.WriteString("Anon PIT risk guard.\n")
	fmt.Fprintf(&b, "S:%s %s add=%t tk=%t sz=%.1f h=%d\n",
		nonEmpty(f.AssetClass, "alt"), nonEmpty(f.Action, "open_long"), f.IsAdd, f.IsTaker, f.TrRelSize, f.HourOfDayUTC)
	fmt.Fprintf(&b, "T:n=%d d24=%d tpd=%.0f cl=%d wr=%.0f%% pf=%.1f aw=%.0f al=%.0f tk=%.2f dd=%.0f%%\n",
		f.TrFillsTotal, f.TrFills24h, f.TrTradesPerDay, f.TrClosedCount,
		f.TrWinRate*100, f.TrProfitFactor, f.TrAvgWinBps, f.TrAvgLossBps, f.TrTakerRatio, f.TrDrawdownPct)
	fmt.Fprintf(&b, "R:w10=%.0f%% w30=%.0f%% cw=%d cl=%d cn=%d cwr=%.0f%% cs=%.0f aa=%d gap=%.0fm\n",
		f.TrRecent10WR*100, f.TrRecent30WR*100, f.TrConsecWins, f.TrConsecLosses,
		f.TrCoinClosedCount, f.TrCoinWinRate*100, f.TrCoinRecentPnLSig, f.TrAdverseAddCount, f.TrSinceLastMin)
	fmt.Fprintf(&b, "V:a15=%.1f a1h=%.1f va=%.0f rsi=%.0f z=%+.1f vr=%.1f pos=%.2f dd=%.1f run=%+.1f wk=%.2f\n",
		f.ATR14_15mPct, f.ATR14_1hPct, f.Vol1hAnnPct, f.RSI14_1h, f.ZScore20_1h,
		f.VolRatio1h, f.Range24hPos, f.DDFrom24hHigh, f.RunFrom24hLow, f.WickRatio15m)
	fmt.Fprintf(&b, "F:f8=%+.1f f24=%+.1f %s\n",
		f.FundingBpsPer8h, f.Funding24hAvgBps, nonEmpty(f.FundingAligned, "neutral"))

	atrTier := "LOW"
	switch {
	case f.ATR14_1hPct >= 3.0:
		atrTier = "EXTREME"
	case f.ATR14_1hPct >= 2.0:
		atrTier = "HIGH"
	case f.ATR14_1hPct >= 1.2:
		atrTier = "MID"
	}
	fd := f.FundingBpsPer8h
	if strings.EqualFold(f.Side, "LONG") {
		fd = -fd
	}
	carryTier := "NEU"
	if fd >= 1.5 {
		carryTier = "FAV"
	} else if fd <= -2.0 {
		carryTier = "CROWD"
	}
	ex := "MKR"
	if f.IsTaker {
		ex = "TKR"
	}
	epType := "FRESH"
	if f.IsAdd {
		epType = "ADD"
	}
	fmt.Fprintf(&b, "Q:atr=%s carry=%s ex=%s typ=%s\n", atrTier, carryTier, ex, epType)

	if enhanced {
		w10Tag := "OK"
		if f.TrRecent10WR < 0.40 {
			w10Tag = "COLD"
		} else if f.TrRecent10WR >= 0.60 {
			w10Tag = "HOT"
		}
		fmt.Fprintf(&b, "E:fd=%+.1fbps w10=%.0f%%(%s) is_add=%t adv_add=%t\n",
			fd, f.TrRecent10WR*100.0, w10Tag, f.IsAdd, f.IsAdvAdd)
	}

	b.WriteString("P:Penalize ADD/a15/dd/run;favor FRESH+MKR+LOW.\n")
	return b.String()
}

// FormatAnonymousPromptWithSkills 在无 skillBlocks 时与 FormatAnonymousPrompt 字节级一致（保障 prompt_cache 共享）；
// 有匹配 Skill 英文块时附加精简 Sx 区块供动态规则生效。
func FormatAnonymousPromptWithSkills(f PITInput, enhanced bool, skillBlocks []string) string {
	base := FormatAnonymousPrompt(f, enhanced)
	var valid []string
	for _, blk := range skillBlocks {
		if trimmed := strings.TrimSpace(blk); trimmed != "" {
			valid = append(valid, trimmed)
		}
	}
	if len(valid) == 0 {
		return base
	}
	var b strings.Builder
	b.WriteString(base)
	b.WriteString("SK:\n")
	for _, blk := range valid {
		b.WriteString("- ")
		b.WriteString(blk)
		b.WriteByte('\n')
	}
	return b.String()
}

// FillSnapshot 描述严格匿名化的单笔成交特征快照（供回测与实盘共享 PIT 画像计算）。
type FillSnapshot struct {
	TraderAddress string
	Tid           uint64
	Coin          string
	Side          string // B/buy 或 A/sell
	Dir           string
	Px            float64
	NotionalUSD   float64
	StartPosition float64
	ClosedPnl     float64
	Crossed       bool
	FillTimeMs    int64
}

// BuildPITInput 基于严格 <= cutoffMs 的同交易者历史成交与已去重 K 线构造确定性匿名 PITInput。
// 内部强制双校验 fill_time_ms <= cutoffMs 且同毫秒 tid < signal.Tid，确保零未来泄漏且回测/实盘字节级一致。
func BuildPITInput(
	cutoffMs int64,
	signal FillSnapshot,
	priorFills []FillSnapshot,
	candles1h, candles15m []Candle,
) (PITInput, int) {
	sigTrader := strings.ToLower(strings.TrimSpace(signal.TraderAddress))
	isBuy := isBuySideSnap(signal.Side)
	isAdd := (isBuy && signal.StartPosition > 0) || (!isBuy && signal.StartPosition < 0)
	dirLower := strings.ToLower(strings.TrimSpace(signal.Dir))
	isFlip := strings.Contains(dirLower, ">")
	action := "open_long"
	if !isBuy {
		action = "open_short"
	}
	if isFlip {
		if isBuy {
			action = "flip_open_long"
		} else {
			action = "flip_open_short"
		}
	} else if isAdd {
		if isBuy {
			action = "add_long"
		} else {
			action = "add_short"
		}
	}
	sideStr := "LONG"
	if !isBuy {
		sideStr = "SHORT"
	}

	sec := cutoffMs / 1000
	if sec < 0 {
		sec = 0
	}
	hod := int((sec % 86400) / 3600)

	cut24h := cutoffMs - 24*3600*1000
	cut7d := cutoffMs - 7*24*3600*1000
	var (
		histCount, fills24h, fills7d          int
		closedTrades, wins, losses, takers    int
		coinClosed, coinWins, adverseAddCount int
		grossP, grossL, eq, peakEq, maxDDAbs  float64
		coinPnlSum, winBpsSum, lossBpsSum     float64
		lastSameCoinPx                        float64
		lastSameCoinSide                      string
		lastFillMs                            int64
		sizes                                 []float64
		recentClosed                          []bool
		lastSameSidePx                        float64
		hasLastSameSide                       bool
	)
	for _, f := range priorFills {
		if strings.ToLower(strings.TrimSpace(f.TraderAddress)) != sigTrader {
			continue
		}
		if f.FillTimeMs <= 0 || f.FillTimeMs > cutoffMs {
			continue
		}
		if f.FillTimeMs == signal.FillTimeMs && signal.Tid > 0 && f.Tid >= signal.Tid {
			continue
		}
		histCount++
		if f.FillTimeMs >= cut24h {
			fills24h++
		}
		if f.FillTimeMs >= cut7d {
			fills7d++
		}
		if f.Crossed {
			takers++
		}
		notionalF := math.Abs(f.NotionalUSD)
		if notionalF > 0 {
			sizes = append(sizes, notionalF)
		}
		if f.FillTimeMs > lastFillMs {
			lastFillMs = f.FillTimeMs
		}
		fIsBuy := isBuySideSnap(f.Side)
		if f.Coin == signal.Coin {
			fDirLower := strings.ToLower(strings.TrimSpace(f.Dir))
			fOpenOrAdd := !strings.Contains(fDirLower, "close") && fDirLower != "sell"
			normSide := "A"
			if fIsBuy {
				normSide = "B"
			}
			if lastSameCoinSide == normSide && fOpenOrAdd && lastSameCoinPx > 0 && f.Px > 0 {
				if (fIsBuy && f.Px < lastSameCoinPx*0.995) || (!fIsBuy && f.Px > lastSameCoinPx*1.005) {
					adverseAddCount++
				}
			}
			lastSameCoinPx = f.Px
			lastSameCoinSide = normSide
			if fIsBuy == isBuy && f.Px > 0 {
				lastSameSidePx = f.Px
				hasLastSameSide = true
			}
		}

		if f.ClosedPnl != 0 {
			closedTrades++
			isWin := f.ClosedPnl > 0
			recentClosed = append(recentClosed, isWin)
			if isWin {
				wins++
				grossP += f.ClosedPnl
				if notionalF > 0 {
					winBpsSum += (f.ClosedPnl / notionalF) * 10000
				}
			} else {
				losses++
				grossL += math.Abs(f.ClosedPnl)
				if notionalF > 0 {
					lossBpsSum += (math.Abs(f.ClosedPnl) / notionalF) * 10000
				}
			}
			eq += f.ClosedPnl
			if eq > peakEq {
				peakEq = eq
			}
			if dd := peakEq - eq; dd > maxDDAbs {
				maxDDAbs = dd
			}
			if f.Coin == signal.Coin {
				coinClosed++
				coinPnlSum += f.ClosedPnl
				if isWin {
					coinWins++
				}
			}
		}
	}

	isAdvAdd := false
	if isAdd && hasLastSameSide && signal.Px > 0 {
		if (isBuy && signal.Px < lastSameSidePx*0.995) || (!isBuy && signal.Px > lastSameSidePx*1.005) {
			isAdvAdd = true
		}
	}

	var takerRatio, tradesPerDay, sinceLastMin, winRate, avgWinBps, avgLossBps, pf, coinWR, coinPnlSig float64
	pf = 1.0
	if histCount > 0 {
		takerRatio = float64(takers) / float64(histCount)
		tradesPerDay = float64(fills7d) / 7.0
		sinceLastMin = math.Max(0, float64(cutoffMs-lastFillMs)/60000.0)
	}
	if closedTrades > 0 {
		winRate = float64(wins) / float64(closedTrades)
	}
	if wins > 0 {
		avgWinBps = ClampFloat(winBpsSum/float64(wins), 0, 2000)
	}
	if losses > 0 {
		avgLossBps = ClampFloat(lossBpsSum/float64(losses), 0, 2000)
	}
	if grossL > 0 {
		pf = ClampFloat(grossP/grossL, 0, 10.0)
	} else if wins > 0 {
		pf = 10.0
	}
	if coinClosed > 0 {
		coinWR = float64(coinWins) / float64(coinClosed)
		if coinPnlSum > 0 {
			coinPnlSig = 1
		} else if coinPnlSum < 0 {
			coinPnlSig = -1
		}
	}
	ddDenom := max(peakEq, math.Abs(eq), 1.0)
	ddPct := ClampFloat((maxDDAbs/ddDenom)*100.0, 0, 100)

	var rec10WR, rec30WR float64
	var consecWins, consecLosses int
	if n := len(recentClosed); n > 0 {
		w10, c10 := 0, min(10, n)
		for i := n - c10; i < n; i++ {
			if recentClosed[i] {
				w10++
			}
		}
		rec10WR = float64(w10) / float64(c10)
		w30, c30 := 0, min(30, n)
		for i := n - c30; i < n; i++ {
			if recentClosed[i] {
				w30++
			}
		}
		rec30WR = float64(w30) / float64(c30)
		for i := n - 1; i >= 0; i-- {
			if !recentClosed[i] {
				consecLosses++
			} else {
				break
			}
		}
		for i := n - 1; i >= 0; i-- {
			if recentClosed[i] {
				consecWins++
			} else {
				break
			}
		}
	}

	relSize := 1.0
	sigNotionalF := math.Abs(signal.NotionalUSD)
	if len(sizes) > 0 && sigNotionalF > 0 {
		tail := sizes
		if len(tail) > 100 {
			tail = tail[len(tail)-100:]
		}
		cp := make([]float64, len(tail))
		copy(cp, tail)
		sort.Float64s(cp)
		if med := cp[len(cp)/2]; med > 0 {
			relSize = ClampFloat(sigNotionalF/med, 0.01, 20.0)
		}
	}

	ind := ComputeCandleIndicators(candles1h, candles15m)
	return PITInput{
		AssetClass:         ClassifyAssetClass(signal.Coin),
		Action:             action,
		Side:               sideStr,
		IsAdd:              isAdd,
		IsAdvAdd:           isAdvAdd,
		IsTaker:            signal.Crossed,
		TrRelSize:          relSize,
		HourOfDayUTC:       hod,
		TrFillsTotal:       histCount,
		TrFills24h:         fills24h,
		TrTradesPerDay:     tradesPerDay,
		TrClosedCount:      closedTrades,
		TrWinRate:          winRate,
		TrProfitFactor:     pf,
		TrAvgWinBps:        avgWinBps,
		TrAvgLossBps:       avgLossBps,
		TrTakerRatio:       takerRatio,
		TrDrawdownPct:      ddPct,
		TrRecent10WR:       rec10WR,
		TrRecent30WR:       rec30WR,
		TrConsecWins:       consecWins,
		TrConsecLosses:     consecLosses,
		TrCoinClosedCount:  coinClosed,
		TrCoinWinRate:      coinWR,
		TrCoinRecentPnLSig: coinPnlSig,
		TrAdverseAddCount:  adverseAddCount,
		TrSinceLastMin:     sinceLastMin,
		ATR14_15mPct:       ind.ATR14_15mPct,
		ATR14_1hPct:        ind.ATR14_1hPct,
		Vol1hAnnPct:        ind.Vol1hAnnPct,
		RSI14_1h:           ind.RSI14_1h,
		ZScore20_1h:        ind.ZScore20_1h,
		VolRatio1h:         ind.VolRatio1h,
		Range24hPos:        ind.Range24hPos,
		DDFrom24hHigh:      ind.DDFrom24hHigh,
		RunFrom24hLow:      ind.RunFrom24hLow,
		WickRatio15m:       ind.WickRatio15m,
		FundingAligned:     "neutral",
	}, histCount
}

func isBuySideSnap(side string) bool {
	s := strings.ToUpper(strings.TrimSpace(side))
	return s == "B" || s == "BUY" || s == "LONG"
}

// PolicyConfig 定义基于 tail_loss_risk 的协同风控与仓位缩放配置。
type PolicyConfig struct {
	MaxRiskConservative    float64
	MaxRiskBalanced        float64
	MaxRiskAggressive      float64
	AddMaxRiskConservative float64
	AddMaxRiskBalanced     float64
	AddMaxRiskAggressive   float64
	AddMult                float64
	MaxMult                float64
	RiskScaleStart         float64
	RiskScaleSpan          float64
	RiskMinMult            float64
	VolTargetATR1hPct      float64
	CascadeDropVeto        float64
	CascadePumpVeto        float64
	MaxConsecLossVeto      int
	MaxConsecLossMult      float64
	ConsecLossHardSkip     int
	RiskTightenStopAt      float64
	TightStopLossPct       float64
	EnableEnhancedLine     bool
}

// DefaultPolicyConfig 返回经跨独立时间窗验证通过的默认协同配置（上限严锁 1.0）。
func DefaultPolicyConfig() PolicyConfig {
	return PolicyConfig{
		MaxRiskConservative:    2.8,
		MaxRiskBalanced:        3.1,
		MaxRiskAggressive:      3.5,
		AddMaxRiskConservative: 1.5,
		AddMaxRiskBalanced:     1.8,
		AddMaxRiskAggressive:   2.2,
		AddMult:                0.45,
		MaxMult:                MaxSizeMultiplierHardCap,
		RiskScaleStart:         1.0,
		RiskScaleSpan:          2.2,
		RiskMinMult:            0.30,
		VolTargetATR1hPct:      1.7,
		CascadeDropVeto:        10.0,
		CascadePumpVeto:        12.0,
		MaxConsecLossVeto:      3,
		MaxConsecLossMult:      0.50,
		ConsecLossHardSkip:     10,
		RiskTightenStopAt:      1.8,
		TightStopLossPct:       0.04,
		EnableEnhancedLine:     false,
	}
}

// PolicyDecision 描述策略层综合评估后的最终放行/缩仓/止损收紧结论。
type PolicyDecision struct {
	Skip             bool
	SizeMultiplier   float64
	SlippageOption   string
	SlippageBand     string
	TightStopLossPct float64 // >0 表示建议将本笔止损收紧至此比例（且不超过 0.8 * 强平距离）
	Reason           string
}

// EvaluatePolicy 叠加非对称加仓重罚、连续风险缩放、逆波动率定仓与瀑布/连亏护盾。
func (p PolicyConfig) EvaluatePolicy(riskPref string, risk float64, f PITInput) PolicyDecision {
	r := ClampFloat(risk, 0, 4)
	pref := strings.ToLower(strings.TrimSpace(riskPref))
	maxRisk := p.MaxRiskBalanced
	addMaxRisk := p.AddMaxRiskBalanced
	switch pref {
	case "conservative":
		maxRisk = p.MaxRiskConservative
		addMaxRisk = p.AddMaxRiskConservative
	case "aggressive":
		maxRisk = p.MaxRiskAggressive
		addMaxRisk = p.AddMaxRiskAggressive
	}

	// 1. 瀑布/连亏硬护盾
	isLong := strings.EqualFold(f.Side, "LONG")
	if isLong && p.CascadeDropVeto > 0 && f.DDFrom24hHigh <= -p.CascadeDropVeto {
		return rejectDecision(fmt.Sprintf("cascade_drop_veto(dd=%.1f%%)", f.DDFrom24hHigh))
	}
	if !isLong && p.CascadePumpVeto > 0 && f.RunFrom24hLow >= p.CascadePumpVeto {
		return rejectDecision(fmt.Sprintf("cascade_pump_veto(run=+%.1f%%)", f.RunFrom24hLow))
	}
	if p.ConsecLossHardSkip > 0 && f.TrConsecLosses >= p.ConsecLossHardSkip {
		return rejectDecision(fmt.Sprintf("consec_loss_hard_skip(%d)", f.TrConsecLosses))
	}

	// 2. 非对称风险上限：对全部 is_add 统一施加更严硬顶
	effCap := maxRisk
	if f.IsAdd && addMaxRisk > 0 && addMaxRisk < effCap {
		effCap = addMaxRisk
	}
	if r >= effCap {
		tag := "risk_veto"
		if f.IsAdd {
			tag = "add_risk_veto"
		}
		return rejectDecision(fmt.Sprintf("%s(%.2f>=%.2f)", tag, r, effCap))
	}

	// 3. 连续风险逆缩放
	mult := 1.0
	if p.RiskScaleSpan > 0 && r > p.RiskScaleStart {
		frac := (r - p.RiskScaleStart) / p.RiskScaleSpan
		mult = math.Max(p.RiskMinMult, 1.0-frac*(1.0-p.RiskMinMult))
	}
	if f.IsAdd && p.AddMult > 0 {
		mult *= p.AddMult
	}
	if p.MaxConsecLossVeto > 0 && f.TrConsecLosses >= p.MaxConsecLossVeto && p.MaxConsecLossMult > 0 {
		mult *= p.MaxConsecLossMult
	}
	if p.VolTargetATR1hPct > 0 && f.ATR14_1hPct > p.VolTargetATR1hPct {
		mult *= p.VolTargetATR1hPct / f.ATR14_1hPct
	}

	maxMult := p.MaxMult
	if maxMult <= 0 || maxMult > MaxSizeMultiplierHardCap {
		maxMult = MaxSizeMultiplierHardCap
	}
	mult = math.Round(ClampFloat(mult, 0, maxMult)*10000) / 10000
	if mult <= 0 {
		return rejectDecision("scaled_mult_zero")
	}

	opt, band := BandForRisk(r)
	tightSL := 0.0
	if p.RiskTightenStopAt > 0 && p.TightStopLossPct > 0 && r >= p.RiskTightenStopAt {
		tightSL = p.TightStopLossPct
	}
	return PolicyDecision{
		Skip:             false,
		SizeMultiplier:   mult,
		SlippageOption:   opt,
		SlippageBand:     band,
		TightStopLossPct: tightSL,
		Reason:           fmt.Sprintf("tail_loss_risk=%.3f mult=%.2f", r, mult),
	}
}

func rejectDecision(reason string) PolicyDecision {
	return PolicyDecision{
		Skip:           true,
		SizeMultiplier: 0,
		SlippageOption: SlippageOptionD,
		SlippageBand:   SlippageBandReject,
		Reason:         reason,
	}
}

// BandForRisk 将 0..4 风险分映射为标准 4 档追价选项与 band（上限 <3.1）。
func BandForRisk(risk float64) (option, band string) {
	switch {
	case risk >= 3.1:
		return SlippageOptionD, SlippageBandReject
	case risk >= 2.2:
		return SlippageOptionA, SlippageBandStrict50
	case risk >= 1.2:
		return SlippageOptionB, SlippageBandNormal100
	default:
		return SlippageOptionC, SlippageBandLoose150
	}
}

// MapScoreToStandardJSON 将 Gemini Decisions API 的 tail_loss_risk（0..4）映射为统一标准 JSON。
func MapScoreToStandardJSON(risk, confidence float64) ([]byte, error) {
	r := ClampFloat(risk, 0, 4)
	conf := ClampFloat(confidence, 0, 1)
	risk1To5 := int(math.Round(r + 1.0))
	if risk1To5 < 1 {
		risk1To5 = 1
	}
	if risk1To5 > 5 {
		risk1To5 = 5
	}

	opt, band := BandForRisk(r)
	var mult float64
	switch {
	case r >= 3.1:
		mult = 0
	case r >= 2.2:
		mult = math.Round((0.65-0.30*(r-2.2)/0.9)*100) / 100
	case r >= 1.2:
		mult = math.Round((0.95-0.30*(r-1.2))*100) / 100
	default:
		mult = 1.0
	}
	mult = ClampFloat(mult, 0, MaxSizeMultiplierHardCap)

	return json.Marshal(map[string]any{
		"slippage_option":   opt,
		"slippage_band":     band,
		"size_multiplier":   mult,
		"confidence":        math.Round(conf*10000) / 10000,
		"risk_score_1_to_5": risk1To5,
		"tail_loss_risk":    math.Round(r*10000) / 10000,
		"reasoning":         fmt.Sprintf("decisions tail_loss_risk=%.3f (0-4) -> %s mult=%.2f", r, band, mult),
	})
}

// ScoreHealthStatus 描述滚动窗口内 tail_loss_risk 分布健康状态。
type ScoreHealthStatus struct {
	SampleCount int
	StdDev      float64
	IQR         float64
	RejectRate  float64
	Healthy     bool
	AlertReason string
}

// ScoreHealthMonitor 并发安全跟踪最近 N 笔风险分，防分布坍缩静默上线。
type ScoreHealthMonitor struct {
	mu          sync.Mutex
	window      []float64
	maxSamples  int
	rejectLevel float64
}

// NewScoreHealthMonitor 构造滚动风险分健康监测器（默认窗口 100 笔，拒单线 3.1）。
func NewScoreHealthMonitor(maxSamples int, rejectLevel float64) *ScoreHealthMonitor {
	if maxSamples <= 0 {
		maxSamples = 100
	}
	if rejectLevel <= 0 {
		rejectLevel = 3.1
	}
	return &ScoreHealthMonitor{
		window:      make([]float64, 0, maxSamples),
		maxSamples:  maxSamples,
		rejectLevel: rejectLevel,
	}
}

// Record 记录一笔真实风险分并返回最新健康评估（样本 <30 视为预热期保持 Healthy=true）。
func (m *ScoreHealthMonitor) Record(score float64) ScoreHealthStatus {
	s := ClampFloat(score, 0, 4)
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.window) >= m.maxSamples {
		copy(m.window, m.window[1:])
		m.window[len(m.window)-1] = s
	} else {
		m.window = append(m.window, s)
	}
	return m.evaluateLocked()
}

func (m *ScoreHealthMonitor) evaluateLocked() ScoreHealthStatus {
	n := len(m.window)
	if n == 0 {
		return ScoreHealthStatus{Healthy: true}
	}
	sum := 0.0
	rej := 0
	for _, v := range m.window {
		sum += v
		if v >= m.rejectLevel {
			rej++
		}
	}
	mean := sum / float64(n)
	vsum := 0.0
	for _, v := range m.window {
		d := v - mean
		vsum += d * d
	}
	sd := math.Sqrt(vsum / float64(n))
	cp := make([]float64, n)
	copy(cp, m.window)
	sort.Float64s(cp)
	p25 := cp[(n-1)/4]
	p75 := cp[((n-1)*3)/4]
	iqr := p75 - p25
	rejRate := float64(rej) / float64(n)

	st := ScoreHealthStatus{
		SampleCount: n,
		StdDev:      sd,
		IQR:         iqr,
		RejectRate:  rejRate,
		Healthy:     true,
	}
	if n < 30 {
		return st
	}
	switch {
	case sd < 0.50:
		st.Healthy = false
		st.AlertReason = fmt.Sprintf("score_stddev_collapsed(%.3f<0.50)", sd)
	case iqr < 0.70:
		st.Healthy = false
		st.AlertReason = fmt.Sprintf("score_iqr_collapsed(%.3f<0.70)", iqr)
	case rejRate == 0:
		st.Healthy = false
		st.AlertReason = "score_reject_rate_zero"
	}
	return st
}

// ClampFloat 将浮点数夹紧在 [lo, hi] 区间（NaN/Inf 归零后再夹紧）。
func ClampFloat(v, lo, hi float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func nonEmpty(s, fallback string) string {
	if trimmed := strings.TrimSpace(s); trimmed != "" {
		return trimmed
	}
	return fallback
}

func computeATRPct(list []Candle, period int) float64 {
	if len(list) < 2 {
		return 0
	}
	start := max(1, len(list)-period)
	sum := 0.0
	cnt := 0
	for i := start; i < len(list); i++ {
		pc := list[i-1].Close
		if pc <= 0 {
			continue
		}
		tr := max(list[i].High-list[i].Low, math.Abs(list[i].High-pc), math.Abs(list[i].Low-pc))
		sum += tr / pc * 100
		cnt++
	}
	if cnt == 0 {
		return 0
	}
	return ClampFloat(sum/float64(cnt), 0, 50)
}

func computeRSI(list []Candle, period int) float64 {
	if len(list) < 2 {
		return 50
	}
	start := max(1, len(list)-period)
	gains, losses := 0.0, 0.0
	for i := start; i < len(list); i++ {
		d := list[i].Close - list[i-1].Close
		if d > 0 {
			gains += d
		} else {
			losses -= d
		}
	}
	if losses == 0 {
		if gains == 0 {
			return 50
		}
		return 100
	}
	return ClampFloat(100-100/(1+gains/losses), 0, 100)
}

func computeZScore(list []Candle, period int) float64 {
	if len(list) < 5 {
		return 0
	}
	start := max(0, len(list)-period)
	n := float64(len(list) - start)
	sum := 0.0
	for i := start; i < len(list); i++ {
		sum += list[i].Close
	}
	mean := sum / n
	vsum := 0.0
	for i := start; i < len(list); i++ {
		d := list[i].Close - mean
		vsum += d * d
	}
	sd := math.Sqrt(vsum / n)
	if sd == 0 {
		return 0
	}
	return ClampFloat((list[len(list)-1].Close-mean)/sd, -6, 6)
}

func computeRealizedVolAnnPct(list []Candle, period int) float64 {
	if len(list) < 3 {
		return 0
	}
	start := max(1, len(list)-period)
	rets := make([]float64, 0, len(list)-start)
	sum := 0.0
	for i := start; i < len(list); i++ {
		if list[i-1].Close <= 0 || list[i].Close <= 0 {
			continue
		}
		r := math.Log(list[i].Close / list[i-1].Close)
		rets = append(rets, r)
		sum += r
	}
	if len(rets) < 2 {
		return 0
	}
	mean := sum / float64(len(rets))
	v := 0.0
	for _, r := range rets {
		d := r - mean
		v += d * d
	}
	sd := math.Sqrt(v / float64(len(rets)-1))
	return ClampFloat(sd*math.Sqrt(24*365)*100, 0, 500)
}

func computeVolRatio(list []Candle, period int) float64 {
	if len(list) < 3 {
		return 1
	}
	last := list[len(list)-1].Volume
	start := max(0, len(list)-1-period)
	sum := 0.0
	cnt := 0
	for i := start; i < len(list)-1; i++ {
		sum += list[i].Volume
		cnt++
	}
	if cnt == 0 || sum == 0 {
		return 1
	}
	return ClampFloat(last/(sum/float64(cnt)), 0, 20)
}
