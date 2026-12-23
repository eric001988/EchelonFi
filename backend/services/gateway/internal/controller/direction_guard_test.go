package controller

import (
	"context"
	"encoding/json"
	"testing"

	app "echelonfi/gen/echelon/app"
	"connectrpc.com/connect"
)

func TestValidateAndLockBacktestDirection_RejectsMixedAndLocksReverse(t *testing.T) {
	// 1. 混组（锦鲤 + 明灯）必须拦截
	mixedReq := &app.CreateBacktestJobRequest{
		ConfigSnapshotJson: `{"whale_addresses":["0x0000000000000000000000000000000000000001","0x0000000000000000000000000000000000000002"],"whale_directions":{"0x0000000000000000000000000000000000000001":"forward","0x0000000000000000000000000000000000000002":"reverse"}}`,
	}
	if _, err := validateAndLockBacktestDirection(context.Background(), nil, mixedReq); err == nil {
		t.Fatalf("expected mixed koi+beacon backtest to be rejected")
	} else if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("expected CodeInvalidArgument, got %v", connect.CodeOf(err))
	}

	// 2. 纯明灯组强制锁定 follow_direction=reverse
	revReq := &app.CreateBacktestJobRequest{
		ConfigSnapshotJson: `{"whale_addresses":["0x0000000000000000000000000000000000000002"],"follow_direction":"forward","whale_directions":{"0x0000000000000000000000000000000000000002":"reverse"}}`,
	}
	outJSON, err := validateAndLockBacktestDirection(context.Background(), nil, revReq)
	if err != nil {
		t.Fatalf("unexpected error for pure beacon group: %v", err)
	}
	var parsed struct {
		FollowDirection string            `json:"follow_direction"`
		WhaleDirections map[string]string `json:"whale_directions"`
	}
	if err := json.Unmarshal([]byte(outJSON), &parsed); err != nil {
		t.Fatalf("unmarshal locked json: %v", err)
	}
	if parsed.FollowDirection != "reverse" || parsed.WhaleDirections["0x0000000000000000000000000000000000000002"] != "reverse" {
		t.Fatalf("expected reverse locked, got %+v", parsed)
	}
}
