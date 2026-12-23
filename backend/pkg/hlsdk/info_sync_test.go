package hlsdk

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestInfoClient_FundingAndLedgerSyncEndpoints(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode req: %v", err)
			return
		}
		switch req["type"] {
		case "fundingHistory":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"coin": "BTC", "fundingRate": "0.00001", "premium": "-0.0002", "time": 1766300400000},
				{"coin": "BTC", "fundingRate": "0.00002", "premium": "0.0001", "time": 1766304000000},
			})
		case "userFunding":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"time": 1766275200000, "hash": "0x0", "delta": map[string]any{"type": "funding", "coin": "ETH", "usdc": "12.5", "szi": "1.5", "fundingRate": "0.0001", "nSamples": 24}},
			})
		case "userNonFundingLedgerUpdates":
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{"time": 1766200000000, "hash": "0xabc", "delta": map[string]any{"type": "deposit", "usdc": "1000.0"}},
				{"time": 1766205000000, "hash": "0xdef", "delta": map[string]any{"type": "spotTransfer", "token": "UPUMP", "amount": "500", "usdcValue": "250.5", "fee": "0.1"}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli := NewInfoClient(InfoConfig{APIURL: srv.URL, HTTPClient: srv.Client()})
	fh, err := cli.FundingHistoryPaginated(context.Background(), "BTC", 1766300000000, 1766310000000, 2)
	if err != nil || len(fh) != 2 || fh[1].FundingRate != "0.00002" {
		t.Fatalf("FundingHistoryPaginated unexpected: len=%d err=%v", len(fh), err)
	}
	uf, err := cli.UserFundingPaginated(context.Background(), "0xABC", 1766200000000, 1766300000000, 2)
	if err != nil || len(uf) != 1 || uf[0].Delta.Coin != "ETH" || uf[0].Delta.NSamples != 24 {
		t.Fatalf("UserFundingPaginated unexpected: %+v err=%v", uf, err)
	}
	ul, err := cli.UserNonFundingLedgerUpdatesPaginated(context.Background(), "0xABC", 1766100000000, 1766300000000, 2)
	if err != nil || len(ul) != 2 {
		t.Fatalf("UserNonFundingLedgerUpdatesPaginated unexpected: len=%d err=%v", len(ul), err)
	}
	dt, tok, amt, uVal, fee := ul[1].ParsedDelta()
	if dt != "spotTransfer" || tok != "UPUMP" || amt != "500" || uVal != "250.5" || fee != "0.1" {
		t.Fatalf("ParsedDelta mismatch: %s %s %s %s %s", dt, tok, amt, uVal, fee)
	}
}
