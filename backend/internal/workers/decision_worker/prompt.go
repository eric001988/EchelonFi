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

// CanonicalQuestionsJSON 返回强约束 4 档追价容忍选项的规范化 JSON 与 SHA-256 hash。
func CanonicalQuestionsJSON() (jsonStr string, hashHex string) {
	spec := canonicalQuestions{
		SlippageOptions: []questionOptionSpec{
			{Option: SlippageOptionA, Band: SlippageBandStrict50, MaxBps: 50, Description: "<0.5%"},
			{Option: SlippageOptionB, Band: SlippageBandNormal100, MaxBps: 100, Description: "<1.0%"},
			{Option: SlippageOptionC, Band: SlippageBandLoose150, MaxBps: 150, Description: "<1.5%"},
			{Option: SlippageOptionD, Band: SlippageBandReject, MaxBps: 0, Description: "任何情况都不跟进"},
		},
		OutputFields: []string{"confidence", "reasoning", "risk_score_1_to_5", "size_multiplier", "slippage_band", "slippage_option"},
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		raw = []byte("{}")
	}
	sum := sha256.Sum256(raw)
	return string(raw), hex.EncodeToString(sum[:])
}

// BuildDecisionPrompt 组装包含市场/锦鲤/K线/情报/用户风控/活跃 Skill 及 4 档追价选项的确定性提示词。
func BuildDecisionPrompt(req EvalRequest, features PITFeatures, skills []PromptSkill) AssembledPrompt {
	matched := MatchSkills(req, skills)
	matchedIDs := make([]string, 0, len(matched))
	skillDigests := make([]string, 0, len(matched))

	var b strings.Builder
	b.WriteString("You are a disciplined crypto copy-trading risk decision engine.\n")
	b.WriteString("Evaluate strictly using ONLY the Point-In-Time facts provided below.\n\n")

	b.WriteString("[SIGNAL]\n")
	fmt.Fprintf(&b, "coin=%s\n", strings.TrimSpace(req.Coin))
	fmt.Fprintf(&b, "asset_class=%s\n", strings.TrimSpace(req.AssetClass))
	fmt.Fprintf(&b, "side=%s\n", req.Side)
	fmt.Fprintf(&b, "action=%s\n", req.SignalAction)
	fmt.Fprintf(&b, "current_price=%s\n", req.CurrentPx.String())
	if req.WhalePx.IsPositive() {
		fmt.Fprintf(&b, "whale_fill_price=%s\n", req.WhalePx.String())
	}
	if req.WhaleSz.IsPositive() {
		fmt.Fprintf(&b, "whale_fill_size=%s\n", req.WhaleSz.String())
	}
	fmt.Fprintf(&b, "signal_network=%s\n", req.SignalNetwork)
	fmt.Fprintf(&b, "signal_time_ms=%d\n\n", req.SignalTimeMs)

	b.WriteString("[USER_RISK_PROFILE]\n")
	fmt.Fprintf(&b, "risk_preference=%s\n", req.RiskPreference)
	fmt.Fprintf(&b, "max_leverage=%d\n", req.MaxLeverage)
	fmt.Fprintf(&b, "user_max_open_slippage_bps=%d\n", req.UserMaxOpenSlippageBps)
	antiKnife := req.AntiKnifeFloorBps
	if antiKnife == 0 {
		antiKnife = DefaultAntiKnifeFloorBps
	}
	fmt.Fprintf(&b, "anti_knife_floor_bps=%d\n\n", antiKnife)

	b.WriteString("[WHALE_PIT_FEATURES]\n")
	ws := features.WhaleStats
	fmt.Fprintf(&b, "total_fills=%d closing_fills=%d win_rate=%.4f taker_ratio=%.4f total_notional_usd=%s total_closed_pnl_usd=%s total_fees_usd=%s same_coin_fills=%d latest_fill_ms=%d\n\n",
		ws.TotalFills, ws.ClosingFills, ws.WinRate, ws.TakerRatio,
		ws.TotalNotional.String(), ws.TotalClosedPnl.String(), ws.TotalFees.String(),
		ws.SameCoinFills, ws.LatestFillMs,
	)

	b.WriteString("[CLOSED_CANDLES_PIT]\n")
	cs := features.CandleSummary
	if cs.Count == 0 {
		b.WriteString("none\n")
	} else {
		fmt.Fprintf(&b, "count=%d last_close=%s period_high=%s period_low=%s period_return_pct=%.4f avg_range_pct=%.4f latest_close_ms=%d\n",
			cs.Count, cs.LastClose.String(), cs.PeriodHigh.String(), cs.PeriodLow.String(),
			cs.PeriodReturnPct, cs.AvgRangePct, cs.LatestCloseMs,
		)
		for _, c := range features.Candles {
			fmt.Fprintf(&b, "  close_ms=%d o=%s h=%s l=%s c=%s v=%s\n",
				c.CloseTimeMs, c.Open.String(), c.High.String(), c.Low.String(), c.Close.String(), c.Volume.String(),
			)
		}
	}
	b.WriteString("\n")

	b.WriteString("[ANONYMIZED_INTEL_PIT]\n")
	if len(features.IntelEvents) == 0 && len(features.MacroIndices) == 0 {
		b.WriteString("none\n")
	} else {
		for _, m := range features.MacroIndices {
			fmt.Fprintf(&b, "  macro index=%s value=%.2f class=%s avail_ms=%d\n",
				m.IndexName, m.ValueNum, m.Classification, m.EffectiveAvailableAtMs,
			)
		}
		for _, item := range features.IntelEvents {
			fmt.Fprintf(&b, "  event category=%s scope=%s asset=%s severity=%d sentiment=%.3f avail_ms=%d\n",
				item.EventCategory, item.ImpactScope, item.PrimaryAsset, item.SeverityLevel, item.SentimentScore, item.EffectiveAvailableAtMs,
			)
		}
	}
	b.WriteString("\n")

	if len(matched) > 0 {
		b.WriteString("[ACTIVE_SKILLS]\n")
		for _, s := range matched {
			matchedIDs = append(matchedIDs, s.SkillID)
			skillDigests = append(skillDigests, s.SkillDigest)
			fmt.Fprintf(&b, "### Skill %s (%s)\n%s\n", s.SkillID, s.Category, strings.TrimSpace(s.PromptBlockEn))
			if strings.TrimSpace(s.CounterExamplesEn) != "" {
				fmt.Fprintf(&b, "Counter-examples:\n%s\n", strings.TrimSpace(s.CounterExamplesEn))
			}
			b.WriteString("\n")
		}
	}

	b.WriteString("[REQUIRED_SLIPPAGE_OPTIONS]\n")
	b.WriteString("You MUST choose exactly ONE option for chase-price slippage tolerance:\n")
	b.WriteString("- A: <0.5% (strict_50bps) - follow only if adverse drift is strictly below 0.5%\n")
	b.WriteString("- B: <1.0% (normal_100bps) - follow only if adverse drift is strictly below 1.0%\n")
	b.WriteString("- C: <1.5% (loose_150bps) - follow only if adverse drift is strictly below 1.5%\n")
	b.WriteString("- D: 任何情况都不跟进 (reject) - do not follow under any price\n\n")
	b.WriteString("Respond strictly in JSON with keys: slippage_option (\"A\"|\"B\"|\"C\"|\"D\"), slippage_band (\"strict_50bps\"|\"normal_100bps\"|\"loose_150bps\"|\"reject\"), size_multiplier (number in [0, 1.25]), confidence (number in [0, 1]), risk_score_1_to_5 (integer 1..5), reasoning (string).\n")

	promptText := normalizePrompt(b.String())
	promptHashSum := sha256.Sum256([]byte(promptText))
	questionsJSON, questionsHash := CanonicalQuestionsJSON()
	assemblerSum := sha256.Sum256([]byte(promptTemplateSignature))

	featuresBytes, err := json.Marshal(features)
	if err != nil {
		featuresBytes = []byte("{}")
	}

	return AssembledPrompt{
		PromptText:      promptText,
		PromptHash:      hex.EncodeToString(promptHashSum[:]),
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
	if sizeMultiplier > 1.25 {
		sizeMultiplier = 1.25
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
		return 1.25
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
