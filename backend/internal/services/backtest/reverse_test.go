package backtest

import (
	"testing"

	"echelonfi/internal/model/ch"
)

func TestFlipTraderFillAndDirectionFor(t *testing.T) {
	cfg := JobConfig{
		WhaleAddresses:  []string{"0xabc", "0xdef"},
		WhaleDirections: map[string]string{"0xabc": "reverse"},
	}
	if got := cfg.directionFor("0xABC"); got != "reverse" {
		t.Fatalf("expected reverse for 0xABC, got %s", got)
	}
	if got := cfg.directionFor("0xdef"); got != "forward" {
		t.Fatalf("expected forward for 0xdef, got %s", got)
	}

	openLong := ch.TraderFillRow{Side: "B", Dir: "Open Long"}
	flipped := flipTraderFill(openLong)
	if flipped.Side != "A" || flipped.Dir != "Open Short" {
		t.Fatalf("unexpected flipped open long: %+v", flipped)
	}
	closeLong := ch.TraderFillRow{Side: "A", Dir: "Close Long"}
	flippedClose := flipTraderFill(closeLong)
	if flippedClose.Side != "B" || flippedClose.Dir != "Close Short" {
		t.Fatalf("unexpected flipped close long: %+v", flippedClose)
	}
}
