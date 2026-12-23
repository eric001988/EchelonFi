package decisionproto

import (
	"math"
	"strings"
	"testing"
)

func TestCanonicalQuestionsDeterministic(t *testing.T) {
	j1, h1 := CanonicalQuestions()
	j2, h2 := CanonicalQuestions()
	if j1 != j2 || h1 != h2 {
		t.Fatalf("expected deterministic canonical questions, got %s vs %s", h1, h2)
	}
	if !strings.Contains(j1, `"tail_loss_risk"`) {
		t.Fatalf("expected tail_loss_risk key in canonical questions: %s", j1)
	}
	_, hEnh := CanonicalQuestionsFor(true)
	if hEnh == h1 {
		t.Fatalf("expected enhanced questions hash to differ from default")
	}
}

func TestFormatAnonymousPromptNoPII(t *testing.T) {
	p := FormatAnonymousPrompt(PITInput{
		AssetClass:      ClassifyAssetClass("BTC"),
		Action:          "add_long",
		Side:            "LONG",
		IsAdd:           true,
		IsAdvAdd:        true,
		IsTaker:         true,
		TrRelSize:       1.4,
		HourOfDayUTC:    12,
		ATR14_1hPct:     2.3,
		FundingBpsPer8h: 4.5,
		FundingAligned:  "crowded_against",
		TrRecent10WR:    0.3,
	}, false)

	for _, forbidden := range []string{"BTC", "ETH", "SOL", "0x", "2026-", "QUESTIONS_JSON", "[REQUIRED_SLIPPAGE_OPTIONS]"} {
		if strings.Contains(p, forbidden) {
			t.Fatalf("prompt leaked forbidden token %q:\n%s", forbidden, p)
		}
	}
	if !strings.Contains(p, "Q:atr=HIGH carry=CROWD ex=TKR typ=ADD") {
		t.Fatalf("expected quant hint line in prompt:\n%s", p)
	}
	pEnh := FormatAnonymousPrompt(PITInput{
		AssetClass:      "major",
		Action:          "add_long",
		Side:            "LONG",
		IsAdd:           true,
		IsAdvAdd:        true,
		FundingBpsPer8h: 4.5,
		TrRecent10WR:    0.3,
	}, true)
	if !strings.Contains(pEnh, "E:fd=-4.5bps w10=30%(COLD) is_add=true adv_add=true") {
		t.Fatalf("expected enhanced line in prompt:\n%s", pEnh)
	}
}

func TestEvaluatePolicyAsymmetricAddAndCap(t *testing.T) {
	cfg := DefaultPolicyConfig()
	// Fresh 低风险：不得超过 1.0x
	fresh := cfg.EvaluatePolicy("balanced", 0.5, PITInput{Side: "LONG", IsAdd: false, ATR14_1hPct: 1.0})
	if fresh.Skip || fresh.SizeMultiplier != 1.0 {
		t.Fatalf("expected fresh low-risk follow 1.0x, got %+v", fresh)
	}
	// 普通加仓 risk=1.9 >= add_max_risk(1.8) 须拒单
	addSkip := cfg.EvaluatePolicy("balanced", 1.9, PITInput{Side: "LONG", IsAdd: true, ATR14_1hPct: 1.0})
	if !addSkip.Skip {
		t.Fatalf("expected add risk=1.9 to be vetoed under balanced add_max_risk=1.8, got %+v", addSkip)
	}
	// 逆波动率缩放 + 风险收紧止损
	highVol := cfg.EvaluatePolicy("balanced", 2.0, PITInput{Side: "LONG", IsAdd: false, ATR14_1hPct: 3.4})
	if highVol.Skip {
		t.Fatalf("expected fresh risk=2.0 to pass, got %+v", highVol)
	}
	if highVol.TightStopLossPct != 0.04 {
		t.Fatalf("expected tight stop 0.04 at risk=2.0, got %.4f", highVol.TightStopLossPct)
	}
	if highVol.SizeMultiplier >= 0.4 || math.IsNaN(highVol.SizeMultiplier) {
		t.Fatalf("expected inv-vol scaled mult < 0.4, got %.4f", highVol.SizeMultiplier)
	}
}

func TestScoreHealthMonitorCollapse(t *testing.T) {
	mon := NewScoreHealthMonitor(100, 3.1)
	var st ScoreHealthStatus
	for range 40 {
		st = mon.Record(2.0)
	}
	if st.Healthy {
		t.Fatalf("expected collapsed constant scores to trigger unhealthy alert: %+v", st)
	}
}
