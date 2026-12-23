package hlsdk

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestInfoClientUserFeesAndPortfolio(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Fatalf("decode req: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		switch req["type"] {
		case "userFees":
			_, _ = w.Write([]byte(`{
				"dailyUserVlm": [
					{"date":"2026-12-21","userCross":"120000.5","userAdd":"30000.0","exchange":"500000000"},
					{"date":"2026-12-22","userCross":"0.0","userAdd":"0.0","exchange":"400000000"}
				],
				"userCrossRate":"0.0004",
				"userAddRate":"-0.00001",
				"userSpotCrossRate":"0.0006",
				"userSpotAddRate":"0.0003",
				"activeReferralDiscount":"0.04"
			}`))
		case "portfolio":
			_, _ = w.Write([]byte(`[
				["week", {"accountValueHistory":[[1000,"10000.0"],[2000,"12000.0"]],"pnlHistory":[[1000,"0.0"],[2000,"2000.0"]],"vlm":"500000.0"}],
				["perpMonth", {"accountValueHistory":[[1000,"20000.0"],[2000,"15000.0"],[3000,"25000.0"]],"pnlHistory":[[1000,"0.0"],[3000,"5000.0"]],"vlm":"1500000.0"}]
			]`))
		default:
			http.Error(w, "unknown type", http.StatusBadRequest)
		}
	}))
	defer srv.Close()

	client := NewInfoClient(InfoConfig{APIURL: srv.URL})
	fees, err := client.UserFees(context.Background(), "0xabc")
	if err != nil {
		t.Fatalf("UserFees failed: %v", err)
	}
	if len(fees.DailyUserVlm) != 2 || fees.UserAddRate != "-0.00001" || fees.DailyUserVlm[0].UserCross != "120000.5" {
		t.Fatalf("unexpected UserFees: %+v", fees)
	}

	pf, err := client.Portfolio(context.Background(), "0xabc")
	if err != nil {
		t.Fatalf("Portfolio failed: %v", err)
	}
	pm, ok := pf["perpMonth"]
	if !ok || pm.Vlm != "1500000.0" || len(pm.AccountValueHistory) != 3 || pm.AccountValueHistory[2].TimestampMs != 3000 || pm.AccountValueHistory[2].Value != "25000.0" {
		t.Fatalf("unexpected Portfolio perpMonth: %+v", pm)
	}
}
