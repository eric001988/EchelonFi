package decision_worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"echelonfi/pkg/copymath"
	"echelonfi/pkg/decisionproto"
)

const promptTemplateSignature = "echelonfi-decision-prompt-slippage-4band-pit"

// SkillSnapshot 表示不可变的活跃 Skill 快照，由 atomic.Pointer 无锁切换。
type SkillSnapshot struct {
	Skills   []PromptSkill
	Digest   string
	LoadedAt time.Time
}

// SkillRegistry 维护通过 atomic.Pointer 热更新的活跃 Prompt Skill 缓存。
type SkillRegistry struct {
	store    SkillStore
	snapshot atomic.Pointer[SkillSnapshot]
	now      func() time.Time
}

// NewSkillRegistry 构造动态 Skill 注册表。
func NewSkillRegistry(store SkillStore, now func() time.Time) *SkillRegistry {
	if now == nil {
		now = time.Now
	}
	reg := &SkillRegistry{
		store: store,
		now:   now,
	}
	reg.snapshot.Store(&SkillSnapshot{
		Skills:   []PromptSkill{},
		Digest:   computeSkillsDigest(nil),
		LoadedAt: now().UTC(),
	})
	return reg
}

// Reload 从 SkillStore 重新加载活跃模板并原子替换快照。
// 失败时保留旧快照不受影响。
func (r *SkillRegistry) Reload(ctx context.Context) (*SkillSnapshot, error) {
	if r.store == nil {
		return r.Snapshot(), fmt.Errorf("%w: skill store is nil", ErrNilDependency)
	}
	skills, err := r.store.ListActiveSkills(ctx)
	if err != nil {
		return r.Snapshot(), fmt.Errorf("list active prompt skills: %w", err)
	}
	copied := make([]PromptSkill, len(skills))
	copy(copied, skills)
	sort.Slice(copied, func(i, j int) bool {
		if copied[i].Priority != copied[j].Priority {
			return copied[i].Priority < copied[j].Priority
		}
		return copied[i].SkillID < copied[j].SkillID
	})
	snap := &SkillSnapshot{
		Skills:   copied,
		Digest:   computeSkillsDigest(copied),
		LoadedAt: r.now().UTC(),
	}
	r.snapshot.Store(snap)
	return snap, nil
}

// Snapshot 无锁获取当前不可变活跃 Skill 快照。
func (r *SkillRegistry) Snapshot() *SkillSnapshot {
	snap := r.snapshot.Load()
	if snap == nil {
		return &SkillSnapshot{
			Skills: []PromptSkill{},
			Digest: computeSkillsDigest(nil),
		}
	}
	return snap
}

// StoreForTest 直接替换快照，供单元测试使用。
func (r *SkillRegistry) StoreForTest(skills []PromptSkill) {
	copied := make([]PromptSkill, len(skills))
	copy(copied, skills)
	sort.Slice(copied, func(i, j int) bool {
		if copied[i].Priority != copied[j].Priority {
			return copied[i].Priority < copied[j].Priority
		}
		return copied[i].SkillID < copied[j].SkillID
	})
	r.snapshot.Store(&SkillSnapshot{
		Skills:   copied,
		Digest:   computeSkillsDigest(copied),
		LoadedAt: r.now().UTC(),
	})
}

func computeSkillsDigest(skills []PromptSkill) string {
	var b strings.Builder
	for _, s := range skills {
		b.WriteString(s.SkillID)
		b.WriteByte(':')
		b.WriteString(s.SkillDigest)
		b.WriteByte('\n')
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:8])
}

type triggerRule struct {
	Coins           []string `json:"coins,omitempty"`
	AssetClasses    []string `json:"asset_classes,omitempty"`
	Sides           []string `json:"sides,omitempty"`
	SignalActions   []string `json:"signal_actions,omitempty"`
	RiskPreferences []string `json:"risk_preferences,omitempty"`
}

// MatchSkills 按优先级匹配 trigger_dsl 并自动剔除互斥 Skill。
func MatchSkills(req EvalRequest, skills []PromptSkill) []PromptSkill {
	matched := make([]PromptSkill, 0, len(skills))
	excluded := make(map[string]struct{})
	coinUpper := strings.ToUpper(strings.TrimSpace(req.Coin))

	for _, s := range skills {
		if _, skip := excluded[s.SkillID]; skip {
			continue
		}
		if !matchesTrigger(req, coinUpper, s.TriggerDSL) {
			continue
		}
		matched = append(matched, s)
		for _, incompat := range s.IncompatibleSkills {
			excluded[incompat] = struct{}{}
		}
	}
	return matched
}

func matchesTrigger(req EvalRequest, coinUpper string, rawDSL []byte) bool {
	trimmed := strings.TrimSpace(string(rawDSL))
	if trimmed == "" || trimmed == "{}" || trimmed == "null" {
		return true
	}
	var rule triggerRule
	if err := json.Unmarshal([]byte(trimmed), &rule); err != nil {
		// 非法 DSL 安全跳过，不阻断整体评估。
		return false
	}
	if len(rule.Coins) > 0 && !containsFold(rule.Coins, coinUpper) {
		return false
	}
	if len(rule.AssetClasses) > 0 && !containsFold(rule.AssetClasses, req.AssetClass) {
		return false
	}
	if len(rule.Sides) > 0 && !containsFold(rule.Sides, req.Side) {
		return false
	}
	if len(rule.SignalActions) > 0 && !containsFold(rule.SignalActions, req.SignalAction) {
		return false
	}
	if len(rule.RiskPreferences) > 0 && !containsFold(rule.RiskPreferences, req.RiskPreference) {
		return false
	}
	return true
}

func containsFold(items []string, target string) bool {
	for _, item := range items {
		if strings.EqualFold(strings.TrimSpace(item), strings.TrimSpace(target)) {
			return true
		}
	}
	return false
}

// AssembledPrompt 保存归一化提示词、规范化问题集与内容哈希。
type AssembledPrompt struct {
	PromptText      string
	PromptHash      string
	QuestionsJSON   string
	QuestionsHash   string
	AssemblerHash   string
	FeaturesJSON    string
	MatchedSkillIDs []string
	SkillDigests    []string
}

type questionOptionSpec struct {
	Option      string `json:"option"`
	Band        string `json:"band"`
	MaxBps      uint16 `json:"max_bps"`
	Description string `json:"description"`
}

type canonicalQuestions struct {
	SlippageOptions []questionOptionSpec `json:"slippage_options"`
	OutputFields    []string             `json:"output_fields"`
}

// CanonicalQuestionsJSON 返回与回测共享的单问尾险评估规范化 JSON 与 SHA-256 hash。
func CanonicalQuestionsJSON() (jsonStr string, hashHex string) {
	return decisionproto.CanonicalQuestions()
}

// BuildDecisionPrompt 使用共享 decisionproto 组装严格 PIT 且 100% 匿名化的提示词与哈希。
func BuildDecisionPrompt(req EvalRequest, features PITFeatures, skills []PromptSkill) AssembledPrompt {
	matched := MatchSkills(req, skills)
	matchedIDs := make([]string, 0, len(matched))
	skillDigests := make([]string, 0, len(matched))
	for _, s := range matched {
		matchedIDs = append(matchedIDs, s.SkillID)
		skillDigests = append(skillDigests, s.SkillDigest)
	}

	protoCandles := make([]decisionproto.Candle, 0, len(features.Candles))
	for _, c := range features.Candles {
		if !c.IsClosed || c.CloseTimeMs <= 0 || c.CloseTimeMs > req.SignalTimeMs {
			continue
		}
		o, _ := c.Open.Float64()
		h, _ := c.High.Float64()
		l, _ := c.Low.Float64()
		cl, _ := c.Close.Float64()
		v, _ := c.Volume.Float64()
		protoCandles = append(protoCandles, decisionproto.Candle{
			OpenMs:  c.OpenTimeMs,
			CloseMs: c.CloseTimeMs,
			Open:    o,
			High:    h,
			Low:     l,
			Close:   cl,
			Volume:  v,
		})
	}
	dedupCandles := decisionproto.DedupSortedCandles(protoCandles)
	ind := decisionproto.ComputeCandleIndicators(dedupCandles, nil)

	sideStr := "LONG"
	actionStr := "open_long"
	isAdd := strings.EqualFold(req.SignalAction, "add")
	isFlip := strings.EqualFold(req.SignalAction, "flip_open")
	if strings.EqualFold(req.Side, "short") || strings.EqualFold(req.Side, "A") || strings.EqualFold(req.Side, "sell") {
		sideStr = "SHORT"
		if isFlip {
			actionStr = "flip_open_short"
		} else if isAdd {
			actionStr = "add_short"
		} else {
			actionStr = "open_short"
		}
	} else if isFlip {
		actionStr = "flip_open_long"
	} else if isAdd {
		actionStr = "add_long"
	}

	ws := features.WhaleStats
	sec := req.SignalTimeMs / 1000
	if sec < 0 {
		sec = 0
	}
	sinceMin := 0.0
	if ws.LatestFillMs > 0 && req.SignalTimeMs > ws.LatestFillMs {
		sinceMin = float64(req.SignalTimeMs-ws.LatestFillMs) / 60000.0
	}
	protoIn := decisionproto.PITInput{
		AssetClass:        decisionproto.ClassifyAssetClass(req.Coin),
		Action:            actionStr,
		Side:              sideStr,
		IsAdd:             isAdd,
		TrRelSize:         1.0,
		HourOfDayUTC:      int((sec % 86400) / 3600),
		TrFillsTotal:      ws.TotalFills,
		TrTradesPerDay:    float64(ws.TotalFills) / 7.0,
		TrClosedCount:     ws.ClosingFills,
		TrWinRate:         ws.WinRate,
		TrProfitFactor:    1.0,
		TrTakerRatio:      ws.TakerRatio,
		TrCoinClosedCount: ws.SameCoinFills,
		TrSinceLastMin:    sinceMin,
		ATR14_1hPct:       ind.ATR14_1hPct,
		Vol1hAnnPct:       ind.Vol1hAnnPct,
		RSI14_1h:          ind.RSI14_1h,
		ZScore20_1h:       ind.ZScore20_1h,
		VolRatio1h:        ind.VolRatio1h,
		Range24hPos:       ind.Range24hPos,
		DDFrom24hHigh:     ind.DDFrom24hHigh,
		RunFrom24hLow:     ind.RunFrom24hLow,
		FundingAligned:    "neutral",
	}

	promptText := decisionproto.FormatAnonymousPrompt(protoIn, false)
	promptHash := decisionproto.HashText(promptText)
	questionsJSON, questionsHash := CanonicalQuestionsJSON()
	assemblerSum := sha256.Sum256([]byte(promptTemplateSignature))

	featuresBytes, err := json.Marshal(features)
	if err != nil {
		featuresBytes = []byte("{}")
	}

	return AssembledPrompt{
		PromptText:      promptText,
		PromptHash:      promptHash,
		QuestionsJSON:   questionsJSON,
		QuestionsHash:   questionsHash,
		AssemblerHash:   hex.EncodeToString(assemblerSum[:8]),
		FeaturesJSON:    string(featuresBytes),
		MatchedSkillIDs: matchedIDs,
		SkillDigests:    skillDigests,
	}
}

func normalizePrompt(raw string) string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		out = append(out, strings.TrimRight(line, " \t"))
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// StructuredDecision 表示从模型响应或缓存中解析出的标准化 4 档决策结果。
type StructuredDecision struct {
	Option                string
	Band                  string
	ModelCap              copymath.ValidatedSlippageBps
	HasModelCap           bool
	EffectiveCap          copymath.ValidatedSlippageBps
	HasEffectiveCap       bool
	FinalAction           string
	SizeMultiplier        float64
	Confidence            *float64
	RiskScore1To5         *uint8
	RawExpectedMultiplier *float64
	IsBoosted             bool
	Reasoning             string
}

// MapSlippageOption 将模型返回的 A/B/C/D 或 band 字符串严格映射为标准选项与 band。
func MapSlippageOption(rawOption, rawBand string) (option, band string, rejected bool, err error) {
	cand := strings.TrimSpace(rawOption)
	if cand == "" {
		cand = strings.TrimSpace(rawBand)
	}
	switch strings.ToUpper(cand) {
	case SlippageOptionA:
		return SlippageOptionA, SlippageBandStrict50, false, nil
	case SlippageOptionB:
		return SlippageOptionB, SlippageBandNormal100, false, nil
	case SlippageOptionC:
		return SlippageOptionC, SlippageBandLoose150, false, nil
	case SlippageOptionD:
		return SlippageOptionD, SlippageBandReject, true, nil
	}

	switch strings.ToLower(cand) {
	case SlippageBandStrict50, "0.5%", "<0.5%", "normal":
		return SlippageOptionA, SlippageBandStrict50, false, nil
	case SlippageBandNormal100, "1.0%", "<1.0%", "wide":
		return SlippageOptionB, SlippageBandNormal100, false, nil
	case SlippageBandLoose150, "1.5%", "<1.5%", "extended":
		return SlippageOptionC, SlippageBandLoose150, false, nil
	case SlippageBandReject, "0%", "none", "skip":
		return SlippageOptionD, SlippageBandReject, true, nil
	default:
		return "", "", false, fmt.Errorf("%w: %q", ErrInvalidOption, cand)
	}
}

// ApplyUserSlippageCap 对模型 4 档输出叠加用户否决上限裁剪（min(modelCap, userCap)）并归一化仓位系数。
func ApplyUserSlippageCap(rawOption, rawBand string, sizeMultiplier float64, userCap copymath.ValidatedSlippageBps) (StructuredDecision, error) {
	opt, band, rejected, err := MapSlippageOption(rawOption, rawBand)
	if err != nil {
		return StructuredDecision{}, err
	}
	if rejected {
		return StructuredDecision{
			Option:         SlippageOptionD,
			Band:           SlippageBandReject,
			FinalAction:    ActionSkip,
			SizeMultiplier: 0,
		}, nil
	}
	modelCap, err := copymath.ValidatedSlippageFromBand(band)
	if err != nil {
		return StructuredDecision{}, fmt.Errorf("map band %q to validated slippage: %w", band, err)
	}
	effective := copymath.EffectiveOpenSlippageBps(modelCap, userCap)

	rawMult := sizeMultiplier
	if sizeMultiplier < 0 {
		sizeMultiplier = 0
	}
	if sizeMultiplier > decisionproto.MaxSizeMultiplierHardCap {
		sizeMultiplier = decisionproto.MaxSizeMultiplierHardCap
	}
	finalAction := ActionFollow
	if sizeMultiplier == 0 {
		return StructuredDecision{
			Option:                SlippageOptionD,
			Band:                  SlippageBandReject,
			ModelCap:              modelCap,
			HasModelCap:           true,
			FinalAction:           ActionSkip,
			SizeMultiplier:        0,
			RawExpectedMultiplier: &rawMult,
		}, nil
	}
	if sizeMultiplier < 1.0 {
		finalAction = ActionReduce
	}
	return StructuredDecision{
		Option:                opt,
		Band:                  band,
		ModelCap:              modelCap,
		HasModelCap:           true,
		EffectiveCap:          effective,
		HasEffectiveCap:       true,
		FinalAction:           finalAction,
		SizeMultiplier:        sizeMultiplier,
		RawExpectedMultiplier: &rawMult,
		IsBoosted:             sizeMultiplier > 1.0,
	}, nil
}

// ParseDecisionResponseJSON 解析精简缓存/模型响应 JSON（同时兼容 answers 包装格式与直铺 4 档 JSON）。
func ParseDecisionResponseJSON(raw []byte, userCap copymath.ValidatedSlippageBps) (StructuredDecision, error) {
	var envelope struct {
		SlippageOption string          `json:"slippage_option"`
		SlippageBand   string          `json:"slippage_band"`
		SizeMultiplier *float64        `json:"size_multiplier"`
		Confidence     *float64        `json:"confidence"`
		RiskScore1To5  *float64        `json:"risk_score_1_to_5"`
		Reasoning      string          `json:"reasoning"`
		Answers        json.RawMessage `json:"answers"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return StructuredDecision{}, fmt.Errorf("unmarshal decision response json: %w", err)
	}

	if envelope.SlippageOption != "" || envelope.SlippageBand != "" {
		mult := 1.0
		if envelope.SizeMultiplier != nil {
			mult = *envelope.SizeMultiplier
		}
		res, err := ApplyUserSlippageCap(envelope.SlippageOption, envelope.SlippageBand, mult, userCap)
		if err != nil {
			return StructuredDecision{}, err
		}
		res.Confidence = envelope.Confidence
		res.Reasoning = envelope.Reasoning
		if envelope.RiskScore1To5 != nil {
			score := clampRiskScore(*envelope.RiskScore1To5)
			res.RiskScore1To5 = &score
		}
		return res, nil
	}

	if len(envelope.Answers) > 0 && string(envelope.Answers) != "null" {
		return parseLegacyAnswersJSON(envelope.Answers, userCap)
	}

	return StructuredDecision{}, fmt.Errorf("%w: missing slippage_option/slippage_band and answers", ErrInvalidOption)
}

func parseLegacyAnswersJSON(rawAnswers []byte, userCap copymath.ValidatedSlippageBps) (StructuredDecision, error) {
	// 1. 优先尝试解析直铺 4 档结构化 JSON（GeminiHTTPClient 精简缓存格式）。
	var direct struct {
		SlippageOption string   `json:"slippage_option"`
		SlippageBand   string   `json:"slippage_band"`
		SizeMultiplier *float64 `json:"size_multiplier"`
		Confidence     *float64 `json:"confidence"`
		RiskScore1To5  *float64 `json:"risk_score_1_to_5"`
		Reasoning      string   `json:"reasoning"`
	}
	if err := json.Unmarshal(rawAnswers, &direct); err == nil && (direct.SlippageOption != "" || direct.SlippageBand != "") {
		mult := 1.0
		if direct.SizeMultiplier != nil {
			mult = *direct.SizeMultiplier
		}
		res, applyErr := ApplyUserSlippageCap(direct.SlippageOption, direct.SlippageBand, mult, userCap)
		if applyErr != nil {
			return StructuredDecision{}, applyErr
		}
		res.Confidence = direct.Confidence
		res.Reasoning = direct.Reasoning
		if direct.RiskScore1To5 != nil {
			score := clampRiskScore(*direct.RiskScore1To5)
			res.RiskScore1To5 = &score
		}
		return res, nil
	}

	// 2. 回退兼容旧版 decision.prompt_cache 嵌套 choice 对象格式。
	var answers struct {
		SlippageOption struct {
			Choice string `json:"choice"`
		} `json:"slippage_option"`
		SlippageBand struct {
			Choice string `json:"choice"`
		} `json:"slippage_band"`
		PositionTier struct {
			Choice     string   `json:"choice"`
			Confidence *float64 `json:"confidence"`
		} `json:"position_tier"`
		FollowEdge struct {
			Noul *float64 `json:"noul"`
		} `json:"follow_edge"`
		RiskSeverity struct {
			Score *float64 `json:"score"`
		} `json:"risk_severity"`
	}
	if err := json.Unmarshal(rawAnswers, &answers); err != nil {
		return StructuredDecision{}, fmt.Errorf("unmarshal answers json: %w", err)
	}

	opt := answers.SlippageOption.Choice
	band := answers.SlippageBand.Choice
	if opt == "" && band == "" {
		// 兼容历史 decision.prompt_cache（无 slippage_band 字段时根据 risk_severity 谨慎映射到 4 档）。
		switch {
		case answers.PositionTier.Choice == "0%":
			opt, band = SlippageOptionD, SlippageBandReject
		case answers.RiskSeverity.Score != nil && *answers.RiskSeverity.Score >= 3.0:
			opt, band = SlippageOptionD, SlippageBandReject
		case answers.RiskSeverity.Score != nil && *answers.RiskSeverity.Score >= 2.0:
			opt, band = SlippageOptionA, SlippageBandStrict50
		case slices.Contains([]string{"25%", "50%", "75%", "100%", "125%"}, answers.PositionTier.Choice):
			opt, band = SlippageOptionB, SlippageBandNormal100
		default:
			return StructuredDecision{}, fmt.Errorf("%w: answers missing slippage choice", ErrInvalidOption)
		}
	}

	mult := parseTierMultiplier(answers.PositionTier.Choice)
	res, err := ApplyUserSlippageCap(opt, band, mult, userCap)
	if err != nil {
		return StructuredDecision{}, err
	}
	if answers.FollowEdge.Noul != nil {
		res.Confidence = answers.FollowEdge.Noul
	} else {
		res.Confidence = answers.PositionTier.Confidence
	}
	if answers.RiskSeverity.Score != nil {
		score := clampRiskScore(*answers.RiskSeverity.Score + 1.0)
		res.RiskScore1To5 = &score
	}
	return res, nil
}

func parseTierMultiplier(choice string) float64 {
	trimmed := strings.TrimSpace(choice)
	switch trimmed {
	case "0%":
		return 0
	case "25%":
		return 0.25
	case "50%":
		return 0.50
	case "75%":
		return 0.75
	case "100%":
		return 1.0
	case "125%":
		return decisionproto.MaxSizeMultiplierHardCap
	default:
		return 1.0
	}
}

func clampRiskScore(v float64) uint8 {
	if v < 1 {
		return 1
	}
	if v > 5 {
		return 5
	}
	return uint8(v)
}
