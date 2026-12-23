package intel_scraper

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
)

const (
	categoryMacroRateCPI          = "macro_rate_cpi"
	categoryRegulatoryEnforcement = "regulatory_enforcement"
	categoryExchangeHack          = "exchange_or_protocol_hack"
	categoryStablecoinDepeg       = "stablecoin_depeg"
	categoryLiquidationCascade    = "liquidation_cascade"
	categoryETFInstitutional      = "etf_or_institutional_flow"
	categoryMarketStructure       = "market_structure_other"
	categoryNone                  = "none"

	defaultPubLagMs int64 = 300_000 // 5m
)

type keywordRule struct {
	category  string
	keywords  []string
	scope     string
	severity  uint8
	sentiment float32
}

var classificationRules = []keywordRule{
	{
		category:  categoryStablecoinDepeg,
		keywords:  []string{"depeg", "de-peg", "lost its peg", "脱锚", "锚定偏离", "stablecoin crisis", "reserve audit"},
		scope:     "market_wide",
		severity:  3,
		sentiment: -0.9,
	},
	{
		category:  categoryExchangeHack,
		keywords:  []string{"hack", "hacked", "exploit", "exploited", "stolen", "drain", "drained", "breach", "suspend withdraw", "暂停提现", "黑客", "被盗", "漏洞攻击", "攻击者", "资不抵债", "insolvent"},
		scope:     "market_wide",
		severity:  3,
		sentiment: -0.85,
	},
	{
		category:  categoryRegulatoryEnforcement,
		keywords:  []string{"sec ", "sec'", "cftc", "lawsuit", "sues", "enforcement", "sanction", "indict", "ban crypto", "regulator", "监管", "起诉", "制裁", "禁令", "合规调查", "罚款"},
		scope:     "market_wide",
		severity:  3,
		sentiment: -0.6,
	},
	{
		category:  categoryMacroRateCPI,
		keywords:  []string{"fomc", "federal reserve", "fed rate", "interest rate", "rate cut", "rate hike", "cpi", "inflation", "nonfarm", "payroll", "tariff", "recession", "powell", "美联储", "利率决议", "降息", "加息", "通胀", "非农", "关税", "衰退"},
		scope:     "market_wide",
		severity:  2,
		sentiment: -0.1,
	},
	{
		category:  categoryLiquidationCascade,
		keywords:  []string{"liquidation", "liquidated", "wiped out", "flash crash", "cascade", "爆仓", "清算", "插针", "闪崩", "踩踏"},
		scope:     "market_wide",
		severity:  2,
		sentiment: -0.75,
	},
	{
		category:  categoryETFInstitutional,
		keywords:  []string{"etf", "inflow", "outflow", "blackrock", "fidelity", "microstrategy", "treasury purchase", "institutional", "净流入", "净流出", "增持", "减持", "机构买入"},
		scope:     "major_only",
		severity:  1,
		sentiment: 0.45,
	},
	{
		category:  categoryMarketStructure,
		keywords:  []string{"listing", "delist", "perpetual", "mainnet", "upgrade", "token unlock", "airdrop", "上线", "下架", "永续", "解锁", "主网升级", "硬分叉"},
		scope:     "single_asset_isolated",
		severity:  1,
		sentiment: 0.1,
	},
}

var positiveSentimentWords = []string{"inflow", "rally", "surge", "record high", "approve", "approved", "bullish", "launch", "gain", "净流入", "突破", "新高", "获批", "利好", "上涨", "增持"}
var negativeSentimentWords = []string{"outflow", "crash", "plunge", "dump", "hack", "lawsuit", "ban", "depeg", "liquidation", "fear", "delist", "净流出", "暴跌", "崩盘", "利空", "下架", "亏损", "起诉", "被盗"}

// ClassificationResult 描述单条情报分类与资产标签提取结果。
type ClassificationResult struct {
	EventCategory  string
	ImpactScope    string
	PrimaryAsset   string
	AssetClass     string
	SeverityLevel  uint8
	SentimentScore float32
	AssetTags      []string
}

// CompileRuntimeConfig 规范化源、分类字典与别名表，计算确定性 ConfigDigest 与 ClassifierHash。
func CompileRuntimeConfig(network string, sources []SourceConfig, categories []CategoryTaxonomy, aliases []AssetAlias, now time.Time) *RuntimeConfig {
	if network == "" {
		network = DefaultNetwork
	}
	srcCopy := make([]SourceConfig, len(sources))
	copy(srcCopy, sources)
	sort.Slice(srcCopy, func(i, j int) bool {
		return srcCopy[i].SourceKey < srcCopy[j].SourceKey
	})

	catMap := make(map[string]CategoryTaxonomy, len(categories))
	catList := make([]CategoryTaxonomy, 0, len(categories))
	for _, cat := range categories {
		if !cat.IsActive {
			continue
		}
		catMap[cat.EventCategory] = cat
		catList = append(catList, cat)
	}
	sort.Slice(catList, func(i, j int) bool {
		return catList[i].EventCategory < catList[j].EventCategory
	})

	aliasCopy := make([]AssetAlias, 0, len(aliases))
	for _, a := range aliases {
		if !a.IsActive {
			continue
		}
		a.AliasNormalized = strings.ToLower(strings.TrimSpace(a.AliasNormalized))
		if a.AliasNormalized == "" {
			a.AliasNormalized = strings.ToLower(strings.TrimSpace(a.AliasRaw))
		}
		if a.AliasNormalized == "" || strings.TrimSpace(a.AssetSymbol) == "" {
			continue
		}
		aliasCopy = append(aliasCopy, a)
	}
	sort.Slice(aliasCopy, func(i, j int) bool {
		if aliasCopy[i].Priority != aliasCopy[j].Priority {
			return aliasCopy[i].Priority < aliasCopy[j].Priority
		}
		if len(aliasCopy[i].AliasNormalized) != len(aliasCopy[j].AliasNormalized) {
			return len(aliasCopy[i].AliasNormalized) > len(aliasCopy[j].AliasNormalized)
		}
		if aliasCopy[i].AliasNormalized != aliasCopy[j].AliasNormalized {
			return aliasCopy[i].AliasNormalized < aliasCopy[j].AliasNormalized
		}
		return aliasCopy[i].AssetSymbol < aliasCopy[j].AssetSymbol
	})

	classifierHash := computeShortHash(struct {
		Categories []CategoryTaxonomy `json:"categories"`
		Aliases    []AssetAlias       `json:"aliases"`
	}{
		Categories: catList,
		Aliases:    aliasCopy,
	})
	configDigest := computeShortHash(struct {
		Network    string             `json:"network"`
		Sources    []SourceConfig     `json:"sources"`
		Categories []CategoryTaxonomy `json:"categories"`
		Aliases    []AssetAlias       `json:"aliases"`
	}{
		Network:    network,
		Sources:    srcCopy,
		Categories: catList,
		Aliases:    aliasCopy,
	})

	return &RuntimeConfig{
		Network:        network,
		ConfigDigest:   configDigest,
		ClassifierHash: classifierHash,
		Sources:        srcCopy,
		Categories:     catMap,
		Aliases:        aliasCopy,
		LoadedAt:       now.UTC(),
	}
}

func computeShortHash(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		sum := sha256.Sum256([]byte(fmt.Sprintf("%v", v)))
		return hex.EncodeToString(sum[:8])
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

// ExtractAssets 根据配置别名词典提取文本中命中的唯一资产符号及其资产类别。
func ExtractAssets(text string, aliases []AssetAlias) ([]string, map[string]string) {
	lowerText := strings.ToLower(text)
	seen := make(map[string]struct{})
	assetClasses := make(map[string]string)
	tags := make([]string, 0, 4)

	for _, alias := range aliases {
		if !alias.IsActive {
			continue
		}
		needle := strings.ToLower(strings.TrimSpace(alias.AliasNormalized))
		if needle == "" {
			continue
		}
		if !matchAlias(lowerText, needle, alias.MatchMode) {
			continue
		}
		if _, exists := seen[alias.AssetSymbol]; exists {
			continue
		}
		seen[alias.AssetSymbol] = struct{}{}
		tags = append(tags, alias.AssetSymbol)
		class := alias.AssetClass
		if class == "" {
			class = "altcoin"
		}
		assetClasses[alias.AssetSymbol] = class
	}

	return tags, assetClasses
}

func matchAlias(lowerText, needle, mode string) bool {
	switch mode {
	case "exact":
		return strings.TrimSpace(lowerText) == needle
	case "substring":
		return strings.Contains(lowerText, needle)
	case "word_boundary", "":
		return containsWordBoundary(lowerText, needle)
	default:
		return containsWordBoundary(lowerText, needle)
	}
}

func containsWordBoundary(text, needle string) bool {
	offset := 0
	for {
		idx := strings.Index(text[offset:], needle)
		if idx < 0 {
			return false
		}
		start := offset + idx
		end := start + len(needle)

		leftOK := start == 0 || !isWordRune(lastRuneBefore(text, start))
		rightOK := end == len(text) || !isWordRune(firstRuneAt(text, end))
		if leftOK && rightOK {
			return true
		}
		offset = start + 1
		if offset >= len(text) {
			return false
		}
	}
}

func isWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

func lastRuneBefore(s string, idx int) rune {
	for i := idx - 1; i >= 0; i-- {
		if (s[i] & 0xC0) != 0x80 {
			for _, r := range s[i:idx] {
				return r
			}
		}
	}
	return 0
}

func firstRuneAt(s string, idx int) rune {
	for _, r := range s[idx:] {
		return r
	}
	return 0
}

// ClassifyEvent 执行风险分类、影响范围判定、情绪打分与关联资产提取。
func ClassifyEvent(title, summary string, categories map[string]CategoryTaxonomy, aliases []AssetAlias) ClassificationResult {
	combined := strings.TrimSpace(title + " " + summary)
	lowerCombined := strings.ToLower(combined)

	tags, assetClasses := ExtractAssets(combined, aliases)
	primaryAsset := "MARKET"
	assetClass := "market_wide"
	if len(tags) > 0 {
		primaryAsset = tags[0]
		assetClass = assetClasses[primaryAsset]
	}

	res := ClassificationResult{
		EventCategory:  categoryNone,
		ImpactScope:    "market_wide",
		PrimaryAsset:   primaryAsset,
		AssetClass:     assetClass,
		SeverityLevel:  0,
		SentimentScore: scoreSentiment(lowerCombined, 0),
		AssetTags:      tags,
	}

	for _, rule := range classificationRules {
		if !containsAny(lowerCombined, rule.keywords) {
			continue
		}
		res.EventCategory = rule.category
		res.ImpactScope = rule.scope
		res.SeverityLevel = rule.severity
		res.SentimentScore = scoreSentiment(lowerCombined, rule.sentiment)
		break
	}

	if catCfg, ok := categories[res.EventCategory]; ok {
		if catCfg.DefaultImpactScope != "" {
			res.ImpactScope = catCfg.DefaultImpactScope
		}
		res.SeverityLevel = catCfg.DefaultSeverity
	}

	if len(res.AssetTags) == 0 {
		res.AssetTags = []string{}
	}
	return res
}

func containsAny(text string, needles []string) bool {
	for _, n := range needles {
		if strings.Contains(text, n) {
			return true
		}
	}
	return false
}

func scoreSentiment(lowerText string, base float32) float32 {
	score := base
	for _, w := range positiveSentimentWords {
		if strings.Contains(lowerText, w) {
			score += 0.15
		}
	}
	for _, w := range negativeSentimentWords {
		if strings.Contains(lowerText, w) {
			score -= 0.15
		}
	}
	if score > 1 {
		return 1
	}
	if score < -1 {
		return -1
	}
	return score
}

// ComputeItemID 生成确定性去重 item_id（基于 source、source_item_id 与规范化标题哈希）。
func ComputeItemID(source, sourceItemID, titleHash string) string {
	sum := sha256.Sum256([]byte(source + "|" + sourceItemID + "|" + titleHash))
	return hex.EncodeToString(sum[:16])
}

// ComputeTitleHash 计算规范化标题 SHA-256 hex。
func ComputeTitleHash(title string) string {
	normalized := strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(title)), " "))
	sum := sha256.Sum256([]byte(normalized))
	return hex.EncodeToString(sum[:])
}

// BuildMediaItemAndEvents 基于原始条目与分类快照构建 CH 原文行与脱敏展开行。
// 严格遵循 Immutable First-Seen：effective_available_at_ms = max(published_at_ms + pub_lag_ms, ingested_at_ms)。
func BuildMediaItemAndEvents(
	src SourceConfig,
	entry RawEntry,
	rc *RuntimeConfig,
	ingestedAtMs int64,
	isBackfilled bool,
) (MediaItem, []AssetCategoryEvent) {
	pubMs := entry.PublishedAtMs
	if pubMs <= 0 {
		pubMs = ingestedAtMs
	}

	cls := ClassifyEvent(entry.Title, entry.Summary, rc.Categories, rc.Aliases)
	pubLagMs := src.PubLagMs
	if pubLagMs <= 0 {
		if catCfg, ok := rc.Categories[cls.EventCategory]; ok && catCfg.DefaultPubLagMs > 0 {
			pubLagMs = catCfg.DefaultPubLagMs
		} else {
			pubLagMs = defaultPubLagMs
		}
	}
	effectiveMs := max(pubMs+pubLagMs, ingestedAtMs)

	titleHash := ComputeTitleHash(entry.Title)
	srcItemID := strings.TrimSpace(entry.SourceItemID)
	if srcItemID == "" {
		srcItemID = titleHash[:24]
	}
	itemID := ComputeItemID(src.SourceKey, srcItemID, titleHash)
	hourBucket := pubMs / (3600 * 1000)
	dedupBucket := fmt.Sprintf("%s|%s|%d", cls.EventCategory, cls.PrimaryAsset, hourBucket)

	lang := src.Lang
	if lang == "" {
		lang = "en"
	}
	sourceCat := src.SourceCategory
	if sourceCat == "" {
		sourceCat = "global_media"
	}
	backfillFlag := uint8(0)
	if isBackfilled {
		backfillFlag = 1
	}

	item := MediaItem{
		ItemID:                 itemID,
		Source:                 src.SourceKey,
		SourceCategory:         sourceCat,
		SourceItemID:           srcItemID,
		Lang:                   lang,
		PublishedAtMs:          pubMs,
		IngestedAtMs:           ingestedAtMs,
		EffectiveAvailableAtMs: effectiveMs,
		PubLagMs:               pubLagMs,
		IsBackfilled:           backfillFlag,
		CanonicalURL:           strings.TrimSpace(entry.URL),
		RawTitle:               strings.TrimSpace(entry.Title),
		RawSummary:             strings.TrimSpace(entry.Summary),
		TitleHash:              titleHash,
		EventDedupBucket:       dedupBucket,
		EventCategory:          cls.EventCategory,
		ImpactScope:            cls.ImpactScope,
		PrimaryAsset:           cls.PrimaryAsset,
		AssetClass:             cls.AssetClass,
		SeverityLevel:          cls.SeverityLevel,
		SentimentScore:         cls.SentimentScore,
		AssetTags:              slices.Clone(cls.AssetTags),
		ClassifierHash:         rc.ClassifierHash,
	}

	symbols := cls.AssetTags
	if len(symbols) == 0 {
		symbols = []string{"MARKET"}
	}
	events := make([]AssetCategoryEvent, 0, len(symbols))
	for _, sym := range symbols {
		ac := cls.AssetClass
		if sym == "MARKET" {
			ac = "market_wide"
		} else {
			for _, a := range rc.Aliases {
				if a.AssetSymbol == sym && a.AssetClass != "" {
					ac = a.AssetClass
					break
				}
			}
		}
		events = append(events, AssetCategoryEvent{
			ItemID:                 itemID,
			Source:                 src.SourceKey,
			AssetSymbol:            sym,
			EventCategory:          cls.EventCategory,
			SourceCategory:         sourceCat,
			AssetClass:             ac,
			ImpactScope:            cls.ImpactScope,
			SeverityLevel:          cls.SeverityLevel,
			SentimentScore:         cls.SentimentScore,
			EventDedupBucket:       dedupBucket,
			PublishedAtMs:          pubMs,
			IngestedAtMs:           ingestedAtMs,
			EffectiveAvailableAtMs: effectiveMs,
			IsBackfilled:           backfillFlag,
			ClassifierHash:         rc.ClassifierHash,
		})
	}

	return item, events
}
