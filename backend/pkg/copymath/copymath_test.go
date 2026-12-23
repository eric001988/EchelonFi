package copymath

import (
	"errors"
	"strings"
	"testing"

	"github.com/shopspring/decimal"
)

func TestClampSlippageBps(t *testing.T) {
	if got := ClampSlippageBps(120, 100); got != 100 {
		t.Fatalf("ClampSlippageBps(120, 100) = %d, want 100", got)
	}
	if got := ClampSlippageBps(40, 100); got != 40 {
		t.Fatalf("ClampSlippageBps(40, 100) = %d, want 40", got)
	}
}

func TestValidatedSlippageBps(t *testing.T) {
	validCases := []uint32{1, 30, 50, 100, 150}
	for _, bps := range validCases {
		v, err := NewValidatedSlippageBps(bps)
		if err != nil {
			t.Fatalf("NewValidatedSlippageBps(%d) unexpected error: %v", bps, err)
		}
		if !v.IsValid() || v.Uint32() != bps {
			t.Fatalf("got valid=%v bps=%d, want true/%d", v.IsValid(), v.Uint32(), bps)
		}
	}

	invalidCases := []uint32{0, 151, 500}
	for _, bps := range invalidCases {
		_, err := NewValidatedSlippageBps(bps)
		if !errors.Is(err, ErrInvalidSlippageBps) {
			t.Fatalf("NewValidatedSlippageBps(%d) err=%v, want ErrInvalidSlippageBps", bps, err)
		}
	}

	// 零值直接调用 Uint32() 必须 panic，防止静默退化。
	defer func() {
		if recover() == nil {
			t.Fatal("expected panic on zero-value ValidatedSlippageBps.Uint32()")
		}
	}()
	var zero ValidatedSlippageBps
	_ = zero.Uint32()
}

func TestValidatedSlippageFromBand(t *testing.T) {
	tests := []struct {
		band    string
		wantBps uint32
		wantErr error
	}{
		{"0.3%", 30, nil},
		{"tight", 30, nil},
		{"OPEN_SLIPPAGE_BAND_TIGHT", 30, nil},
		{"0.5%", 50, nil},
		{"normal", 50, nil},
		{"strict_50bps", 50, nil},
		{"OPEN_SLIPPAGE_BAND_NORMAL", 50, nil},
		{"1.0%", 100, nil},
		{"wide", 100, nil},
		{"normal_100bps", 100, nil},
		{"OPEN_SLIPPAGE_BAND_WIDE", 100, nil},
		{"1.5%", 150, nil},
		{"extended", 150, nil},
		{"loose_150bps", 150, nil},
		{"OPEN_SLIPPAGE_BAND_EXTENDED", 150, nil},
		{"reject", 0, ErrSlippageBandReject},
		{"OPEN_SLIPPAGE_BAND_REJECT", 0, ErrSlippageBandReject},
		{"unknown", 0, ErrInvalidSlippageBps},
	}

	for _, tc := range tests {
		got, err := ValidatedSlippageFromBand(tc.band)
		if tc.wantErr != nil {
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("band=%q err=%v, want %v", tc.band, err, tc.wantErr)
			}
			continue
		}
		if err != nil {
			t.Fatalf("band=%q unexpected error: %v", tc.band, err)
		}
		if got.Uint32() != tc.wantBps {
			t.Fatalf("band=%q got=%d, want=%d", tc.band, got.Uint32(), tc.wantBps)
		}
	}

	if _, err := ValidateBandMatchesBps("normal_100bps", 50); !errors.Is(err, ErrSlippageBandMismatch) {
		t.Fatalf("expected ErrSlippageBandMismatch, got %v", err)
	}
	v, err := ValidateBandMatchesBps("strict_50bps", 50)
	if err != nil || v.Uint32() != 50 {
		t.Fatalf("ValidateBandMatchesBps failed: v=%v err=%v", v, err)
	}
}

func TestEffectiveOpenSlippageBps(t *testing.T) {
	modelWide, _ := ValidatedSlippageFromBand("normal_100bps")
	userStrict, _ := ValidatedSlippageFromBand("strict_50bps")
	if eff := EffectiveOpenSlippageBps(modelWide, userStrict); eff.Uint32() != 50 {
		t.Fatalf("expected user veto cap 50, got %d", eff.Uint32())
	}
	if eff := EffectiveOpenSlippageBps(userStrict, modelWide); eff.Uint32() != 50 {
		t.Fatalf("expected model cap 50, got %d", eff.Uint32())
	}
}

func TestEvaluateOpenSlippageGuard(t *testing.T) {
	capBps, _ := NewValidatedSlippageBps(100) // 1.0%
	whalePx := decimal.NewFromInt(100000)

	tests := []struct {
		name        string
		liveMid     string
		isBuy       bool
		wantAllowed bool
		wantReason  GuardReason
	}{
		{"long_ok_within_cap", "100900", true, true, GuardReasonOK},
		{"long_ok_exact_cap", "101000", true, true, GuardReasonOK},
		{"long_exceeds_cap", "101001", true, false, GuardReasonAdverseSlippageExceeded},
		{"long_ok_favorable_pullback", "98000", true, true, GuardReasonOK},
		{"long_anti_knife", "97999", true, false, GuardReasonAntiKnifeExtremeReversal},
		{"short_ok_within_cap", "99100", false, true, GuardReasonOK},
		{"short_exceeds_cap", "98999", false, false, GuardReasonAdverseSlippageExceeded},
		{"short_ok_favorable_bounce", "102000", false, true, GuardReasonOK},
		{"short_anti_knife", "102001", false, false, GuardReasonAntiKnifeExtremeReversal},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			mid := decimal.RequireFromString(tc.liveMid)
			res, err := EvaluateOpenSlippageGuard(whalePx, mid, tc.isBuy, capBps, DefaultAntiKnifeFloorBps)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if res.Allowed != tc.wantAllowed || res.Reason != tc.wantReason {
				t.Fatalf("got allowed=%v reason=%s, want allowed=%v reason=%s",
					res.Allowed, res.Reason, tc.wantAllowed, tc.wantReason)
			}
		})
	}

	if _, err := EvaluateOpenSlippageGuard(decimal.Zero, whalePx, true, capBps, DefaultAntiKnifeFloorBps); !errors.Is(err, ErrInvalidPrice) {
		t.Fatalf("expected ErrInvalidPrice, got %v", err)
	}
}

func TestComputePositionSize(t *testing.T) {
	t.Run("proportional_normal", func(t *testing.T) {
		res, err := ComputePositionSize(PositionSizeInput{
			Mode:                 SizingModeProportional,
			FollowerEquityUSDC:   decimal.NewFromInt(1000),
			AvailableMarginUSDC:  decimal.NewFromInt(900),
			Leverage:             decimal.NewFromInt(5),
			ExecutionPx:          decimal.NewFromInt(50000),
			MaxSingleMarginRatio: decimal.RequireFromString("0.2000"),
			WhaleOrderMarginUSDC: decimal.NewFromInt(10000),
			WhaleEquityUSDC:      decimal.NewFromInt(100000),
			SzDecimals:           4,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.MarginCapped {
			t.Fatal("expected MarginCapped=false")
		}
		if !res.RawMarginUSDC.Equal(decimal.NewFromInt(100)) {
			t.Fatalf("raw margin = %s, want 100", res.RawMarginUSDC)
		}
		if !res.Size.Equal(decimal.RequireFromString("0.01")) {
			t.Fatalf("size = %s, want 0.01", res.Size)
		}
	})

	t.Run("proportional_capped_by_ratio", func(t *testing.T) {
		res, err := ComputePositionSize(PositionSizeInput{
			Mode:                 SizingModeProportional,
			FollowerEquityUSDC:   decimal.NewFromInt(1000),
			AvailableMarginUSDC:  decimal.NewFromInt(900),
			Leverage:             decimal.NewFromInt(5),
			ExecutionPx:          decimal.NewFromInt(100),
			MaxSingleMarginRatio: decimal.RequireFromString("0.1500"),
			WhaleOrderMarginUSDC: decimal.NewFromInt(40000),
			WhaleEquityUSDC:      decimal.NewFromInt(100000),
			SzDecimals:           2,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !res.MarginCapped {
			t.Fatal("expected MarginCapped=true")
		}
		if !res.CappedMarginUSDC.Equal(decimal.NewFromInt(150)) {
			t.Fatalf("capped margin = %s, want 150", res.CappedMarginUSDC)
		}
		if !res.Size.Equal(decimal.RequireFromString("7.5")) {
			t.Fatalf("size = %s, want 7.5", res.Size)
		}
	})

	t.Run("fixed_margin_capped_by_available", func(t *testing.T) {
		res, err := ComputePositionSize(PositionSizeInput{
			Mode:                 SizingModeFixedMargin,
			FollowerEquityUSDC:   decimal.NewFromInt(1000),
			AvailableMarginUSDC:  decimal.NewFromInt(80),
			Leverage:             decimal.NewFromInt(2),
			ExecutionPx:          decimal.NewFromInt(10),
			MaxSingleMarginRatio: decimal.RequireFromString("0.2500"),
			FixedMarginUSDC:      decimal.NewFromInt(200),
			SzDecimals:           1,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !res.MarginCapped || !res.CappedMarginUSDC.Equal(decimal.NewFromInt(80)) {
			t.Fatalf("expected capped at available 80, got %s (capped=%v)", res.CappedMarginUSDC, res.MarginCapped)
		}
		if !res.Size.Equal(decimal.NewFromInt(16)) {
			t.Fatalf("size = %s, want 16", res.Size)
		}
	})

	t.Run("reject_margin_ratio_over_hard_cap", func(t *testing.T) {
		_, err := ComputePositionSize(PositionSizeInput{
			Mode:                 SizingModeFixedMargin,
			FollowerEquityUSDC:   decimal.NewFromInt(1000),
			AvailableMarginUSDC:  decimal.NewFromInt(1000),
			Leverage:             decimal.NewFromInt(2),
			ExecutionPx:          decimal.NewFromInt(100),
			MaxSingleMarginRatio: decimal.RequireFromString("0.5001"),
			FixedMarginUSDC:      decimal.NewFromInt(100),
			SzDecimals:           2,
		})
		if !errors.Is(err, ErrMarginRatioExceedsCap) {
			t.Fatalf("expected ErrMarginRatioExceedsCap, got %v", err)
		}
	})

	t.Run("reject_below_min_notional", func(t *testing.T) {
		_, err := ComputePositionSize(PositionSizeInput{
			Mode:                 SizingModeFixedMargin,
			FollowerEquityUSDC:   decimal.NewFromInt(100),
			AvailableMarginUSDC:  decimal.NewFromInt(100),
			Leverage:             decimal.NewFromInt(1),
			ExecutionPx:          decimal.NewFromInt(100),
			MaxSingleMarginRatio: decimal.RequireFromString("0.2000"),
			FixedMarginUSDC:      decimal.NewFromInt(5),
			SzDecimals:           2,
		})
		if !errors.Is(err, ErrBelowMinNotional) {
			t.Fatalf("expected ErrBelowMinNotional, got %v", err)
		}
	})
}

func TestSlippageLimitAndStopLoss(t *testing.T) {
	capBps, _ := NewValidatedSlippageBps(50) // 0.5%
	ref := decimal.NewFromInt(100000)

	buyLimit, err := ComputeSlippageLimitPx(ref, true, capBps)
	if err != nil || !buyLimit.Equal(decimal.NewFromInt(100500)) {
		t.Fatalf("buyLimit=%s err=%v, want 100500", buyLimit, err)
	}
	sellLimit, err := ComputeSlippageLimitPx(ref, false, capBps)
	if err != nil || !sellLimit.Equal(decimal.NewFromInt(99500)) {
		t.Fatalf("sellLimit=%s err=%v, want 99500", sellLimit, err)
	}

	slLong, err := ComputeStopLossTriggerPx(ref, decimal.RequireFromString("0.05"), true)
	if err != nil || !slLong.Equal(decimal.NewFromInt(95000)) {
		t.Fatalf("slLong=%s err=%v, want 95000", slLong, err)
	}
	slShort, err := ComputeStopLossTriggerPx(ref, decimal.RequireFromString("0.05"), false)
	if err != nil || !slShort.Equal(decimal.NewFromInt(105000)) {
		t.Fatalf("slShort=%s err=%v, want 105000", slShort, err)
	}
	if _, err := ComputeStopLossTriggerPx(ref, decimal.NewFromInt(1), true); !errors.Is(err, ErrInvalidStopLossPct) {
		t.Fatalf("expected ErrInvalidStopLossPct, got %v", err)
	}
}

func TestDeriveCloid(t *testing.T) {
	c1 := DeriveCloid("testnet", "0xABC", "sub-1", "sig-1", "open", 0)
	c2 := DeriveCloid("TESTNET", "0xabc", "SUB-1", "SIG-1", "OPEN", 0)
	c3 := DeriveCloid("mainnet", "0xabc", "sub-1", "sig-1", "open", 0)
	c4 := DeriveCloid("testnet", "0xabc", "sub-1", "sig-1", "stop_loss", 1)

	if !strings.HasPrefix(c1, "0x") || len(c1) != 34 {
		t.Fatalf("unexpected cloid format: %q (len=%d)", c1, len(c1))
	}
	if c1 != c2 {
		t.Fatalf("expected case-insensitive determinism: %s != %s", c1, c2)
	}
	if c1 == c3 {
		t.Fatal("expected distinct cloid across execution networks")
	}
	if c1 == c4 {
		t.Fatal("expected distinct cloid across leg/seq")
	}
}
