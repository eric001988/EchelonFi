package copy_engine

import "testing"

func TestEffectiveOrderSide(t *testing.T) {
	if got := EffectiveOrderSide(SideBuy, "forward"); got != SideBuy {
		t.Fatalf("forward buy expected buy, got %s", got)
	}
	if got := EffectiveOrderSide(SideBuy, "reverse"); got != SideSell {
		t.Fatalf("reverse buy expected sell, got %s", got)
	}
	if got := EffectiveOrderSide(SideSell, "reverse"); got != SideBuy {
		t.Fatalf("reverse sell expected buy, got %s", got)
	}
	if got := EffectiveOrderSide(SideSell, ""); got != SideSell {
		t.Fatalf("empty dir sell expected sell, got %s", got)
	}
}
