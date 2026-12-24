package hlsdk

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// 确定性测试私钥（Hardhat Account #0），用于与 0.0.1-backup @nktkas/hyperliquid 参考向量逐字节对齐。
const (
	testPrivKeyHex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" // gitleaks:allow
	testWalletAddr = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
)

func TestGoldenSigningVectorsAgainstNktkasHyperliquid(t *testing.T) {
	priv, err := ParsePrivateKey(testPrivKeyHex)
	if err != nil {
		t.Fatalf("ParsePrivateKey error: %v", err)
	}
	if gotAddr := DeriveAddress(priv); gotAddr != testWalletAddr {
		t.Fatalf("DeriveAddress = %s, want %s", gotAddr, testWalletAddr)
	}

	t.Run("L1_OrderAction_Testnet_WithCloidAndExpiresAfter", func(t *testing.T) {
		exp := uint64(1735000005000)
		action := OrderAction{
			Orders: []OrderWire{
				{
					Asset:      0,
					IsBuy:      true,
					LimitPx:    "95123",
					Size:       "0.01",
					ReduceOnly: false,
					Type:       OrderType{Limit: &LimitOrderType{TIF: "Ioc"}},
					Cloid:      "0x0123456789abcdef0123456789abcdef",
				},
			},
			Grouping: "na",
		}
		hash, sig, errSign := SignL1Action(priv, action, 1735000000001, true, "", &exp)
		if errSign != nil {
			t.Fatalf("SignL1Action error: %v", errSign)
		}
		const (
			wantHash   = "0xe13eabcd777b2f32f58f0cd308be21e6bb9d0b6bbb2e1350242188f5a237e088"
			wantDigest = "0x4c62a237461cecc49b5b7b1e7193dabc6a8067135ed2ce6fb753173f3bed01d2"
			wantR      = "0x8cc85c1c0280d46c800c141cd15020c992c45a534ab953206bf7e42f8e23d087"
			wantS      = "0x6a389c4a747daa1f4e577468238e50d4eb2a53f78c261508b1e63ddeb3495e59"
			wantV      = byte(28)
		)
		if got := "0x" + hex.EncodeToString(hash[:]); got != wantHash {
			t.Fatalf("order hash = %s, want %s", got, wantHash)
		}
		digest := HashL1ActionTypedData(hash, true)
		if got := "0x" + hex.EncodeToString(digest[:]); got != wantDigest {
			t.Fatalf("order EIP-712 digest = %s, want %s", got, wantDigest)
		}
		assertSignatureEqual(t, sig, wantR, wantS, wantV)
	})

	t.Run("L1_CancelAction_Mainnet_Uint64OIDAndVault", func(t *testing.T) {
		action := CancelAction{
			Cancels: []CancelWire{{Asset: 4, OID: 9876543210123}},
		}
		hash, sig, errSign := SignL1Action(priv, action, 1735000000002, false, "0x1111111111111111111111111111111111111111", nil)
		if errSign != nil {
			t.Fatalf("SignL1Action error: %v", errSign)
		}
		const (
			wantHash = "0x9d0ef3985ed282ad861d7bcc3be671eba13653e1c34796eb58502261566deb10"
			wantR    = "0x855a07115115793c752e729868713e1c4a79e5e1016771fee59aea1f7ebfa207"
			wantS    = "0x0181e5291d18a3184a5270a74d740c22be3021f79124b17271509b6cdd19daaf"
			wantV    = byte(28)
		)
		if got := "0x" + hex.EncodeToString(hash[:]); got != wantHash {
			t.Fatalf("cancel hash = %s, want %s", got, wantHash)
		}
		assertSignatureEqual(t, sig, wantR, wantS, wantV)
	})

	t.Run("UserSigned_ApproveAgent_EIP712_Testnet", func(t *testing.T) {
		digest, sig, errSign := SignApproveAgent(priv, ApproveAgentAction{
			SignatureChainID: TestnetSignatureChainID,
			HyperliquidChain: "Testnet",
			AgentAddress:     "0x2222222222222222222222222222222222222222",
			AgentName:        "echelon valid_until 1737592000000",
			Nonce:            1735000000003,
		})
		if errSign != nil {
			t.Fatalf("SignApproveAgent error: %v", errSign)
		}
		const (
			wantDigest = "0xe5114ce58da81e9bbf7dd2fb1cb5d08bfd8c9d83b0689160a6b1a5adb61adfae"
			wantR      = "0x9574b228b46215c120c9bfa647a02bdc02e46911eed97ff08c340cd2e75b71df"
			wantS      = "0x58885043e0afd33bdaa5a0de75eeb0454d8575e90d909cced73418ea86ed2b5b"
			wantV      = byte(27)
		)
		if got := "0x" + hex.EncodeToString(digest[:]); got != wantDigest {
			t.Fatalf("approveAgent digest = %s, want %s", got, wantDigest)
		}
		assertSignatureEqual(t, sig, wantR, wantS, wantV)
	})

	t.Run("L1_UpdateLeverage_Testnet", func(t *testing.T) {
		action := UpdateLeverageAction{Asset: 0, IsCross: true, Leverage: 5}
		hash, sig, errSign := SignL1Action(priv, action, 1735000000004, true, "", nil)
		if errSign != nil {
			t.Fatalf("SignL1Action error: %v", errSign)
		}
		const (
			wantHash = "0x4301966cf66ca67e5b0469ea38b561f8b6fb5a164d5e07892c5d4aaa21966e33"
			wantR    = "0xee0ce00905f9c3bf738008f9d1369612cc8bcaca48b31b6b3cd2883186801fee"
			wantS    = "0x7463eefb0364682988f25506b653eca2c7b2a1d59bdfcfce59fa88aead0b3fec"
			wantV    = byte(28)
		)
		if got := "0x" + hex.EncodeToString(hash[:]); got != wantHash {
			t.Fatalf("updateLeverage hash = %s, want %s", got, wantHash)
		}
		assertSignatureEqual(t, sig, wantR, wantS, wantV)
	})

	t.Run("UserSigned_ApproveBuilderFee_EIP712_Mainnet", func(t *testing.T) {
		digest, sig, errSign := SignApproveBuilderFee(priv, ApproveBuilderFeeAction{
			SignatureChainID: MainnetSignatureChainID,
			HyperliquidChain: "Mainnet",
			MaxFeeRate:       "0.05%",
			Builder:          "0x3333333333333333333333333333333333333333",
			Nonce:            1735000000005,
		})
		if errSign != nil {
			t.Fatalf("SignApproveBuilderFee error: %v", errSign)
		}
		const (
			wantDigest = "0x3a7756512549d92a96b56044b572826dd8cdfa9c3e0ab41ab32f437a22e1937d"
			wantR      = "0x5d60d3ce6b7c674fb6be4b9cc6a830b74f31438d41375d5fd9d8eaacd5c2600b"
			wantS      = "0x0d699bf22293ee8ba2b357841fc30067046bcf23fedfe96f4059cf35d80e6686"
			wantV      = byte(28)
		)
		if got := "0x" + hex.EncodeToString(digest[:]); got != wantDigest {
			t.Fatalf("approveBuilderFee digest = %s, want %s", got, wantDigest)
		}
		assertSignatureEqual(t, sig, wantR, wantS, wantV)
	})

	t.Run("UserSigned_SendAsset_And_Withdraw_EIP712_Testnet", func(t *testing.T) {
		saDigest, saSig, errSA := SignSendAsset(priv, SendAssetAction{
			SignatureChainID: TestnetSignatureChainID,
			HyperliquidChain: "Testnet",
			Destination:      "0x4444444444444444444444444444444444444444",
			SourceDex:        "spot",
			DestinationDex:   "",
			Token:            "USDC:0xeb62eee3685fc4c43992febcd9e75443",
			Amount:           "12.5",
			FromSubAccount:   "",
			Nonce:            1735000000006,
		})
		if errSA != nil {
			t.Fatalf("SignSendAsset error: %v", errSA)
		}
		if got := "0x" + hex.EncodeToString(saDigest[:]); got != "0xc4f2e901e3bcf787ef2f61c382794546a2e7990f2a7cc79d3a288582c64eab15" {
			t.Fatalf("sendAsset digest = %s", got)
		}
		assertSignatureEqual(t, saSig,
			"0x5b357a570109d43b65baa92ddb5561336f914f786fa22dab73d98d49dce0fed8",
			"0x6e06bde019ad50f3056790d3b6a4f2c87649296502a6d62037a4d04efc03a3ec",
			28,
		)

		wdDigest, wdSig, errWD := SignWithdraw(priv, WithdrawAction{
			SignatureChainID: TestnetSignatureChainID,
			HyperliquidChain: "Testnet",
			Destination:      "0x5555555555555555555555555555555555555555",
			Amount:           "25.25",
			Time:             1735000000007,
		})
		if errWD != nil {
			t.Fatalf("SignWithdraw error: %v", errWD)
		}
		if got := "0x" + hex.EncodeToString(wdDigest[:]); got != "0x617f6245d0bcda18193acd91402eba63eee397ffa9be08b3c7d6bbc9b3b025f0" {
			t.Fatalf("withdraw digest = %s", got)
		}
		assertSignatureEqual(t, wdSig,
			"0x407fc21e56daeba6c218c35d6a2765bb29b77ef86d0f0b801353d0fca2d34e5d",
			"0x41302dbd7ed9d9bec3a78c5232ee1709c8d31326b1a7f357af4e7d7dd4313103",
			28,
		)
	})
}

func assertSignatureEqual(t *testing.T, got Signature, wantR, wantS string, wantV byte) {
	t.Helper()
	if got.R != wantR || got.S != wantS || got.V != wantV {
		t.Fatalf("signature mismatch:\ngot:  r=%s s=%s v=%d\nwant: r=%s s=%s v=%d",
			got.R, got.S, got.V, wantR, wantS, wantV)
	}
}

func TestFormatPriceAndSize(t *testing.T) {
	pxTests := []struct {
		px         string
		szDecimals int32
		market     MarketType
		want       string
	}{
		{"97123.456789", 0, MarketPerp, "97123"},
		{"1.23456789", 5, MarketPerp, "1.2"},
		{"0.0000123456789", 0, MarketSpot, "0.00001234"},
		{"12345.6789", 2, MarketPerp, "12345"},
		{"1234.5678", 2, MarketPerp, "1234.5"},
		{"0.1234567", 0, MarketPerp, "0.12345"},
	}
	for _, tc := range pxTests {
		got, err := FormatPrice(tc.px, tc.szDecimals, tc.market)
		if err != nil {
			t.Fatalf("FormatPrice(%q, %d, %s) error: %v", tc.px, tc.szDecimals, tc.market, err)
		}
		if got != tc.want {
			t.Fatalf("FormatPrice(%q, %d, %s) = %q, want %q", tc.px, tc.szDecimals, tc.market, got, tc.want)
		}
	}

	gotSz, err := FormatSize("1.23456789", 5)
	if err != nil || gotSz != "1.23456" {
		t.Fatalf("FormatSize got %q err=%v, want 1.23456", gotSz, err)
	}
	if _, err := FormatSize("0.0001", 2); !errors.Is(err, ErrFormat) {
		t.Fatalf("expected ErrFormat on truncated-to-zero size, got %v", err)
	}
}

func TestInfoClientRetryAndHIP3Assets(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req["type"] {
		case "allMids":
			if attempts.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`<html>503</html>`))
				return
			}
			_, _ = w.Write([]byte(`{"BTC":"95000.5"}`))
		case "perpDexs":
			_, _ = w.Write([]byte(`[null,{"name":"hip3","fullName":"HIP-3 DEX","deployer":"0xabc"}]`))
		case "metaAndAssetCtxs":
			if req["dex"] == "hip3" {
				_, _ = w.Write([]byte(`[{"universe":[{"name":"hip3:SPX","szDecimals":2,"maxLeverage":20}]},[{"markPx":"6000"}]]`))
			} else {
				_, _ = w.Write([]byte(`[{"universe":[{"name":"BTC","szDecimals":5,"maxLeverage":40}]},[{"markPx":"95000"}]]`))
			}
		case "orderStatus":
			_, _ = w.Write([]byte(`{"status":"unknownOid"}`))
		case "extraAgents":
			_, _ = w.Write([]byte(`[{"name":"echelon","address":"0x2222222222222222222222222222222222222222","validUntil":1800000000000}]`))
		case "userAbstraction":
			_, _ = w.Write([]byte(`"unifiedAccount"`))
		case "maxBuilderFee":
			_, _ = w.Write([]byte(`50`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := NewInfoClient(InfoConfig{
		APIURL: srv.URL,
		Retry:  RetryPolicy{MaxRetries: 2, BaseDelay: 10 * time.Millisecond, MaxDelay: 50 * time.Millisecond},
	})
	ctx := context.Background()

	mids, err := client.AllMids(ctx, "")
	if err != nil || mids["BTC"] != "95000.5" || attempts.Load() != 2 {
		t.Fatalf("AllMids retry failed: mids=%v attempts=%d err=%v", mids, attempts.Load(), err)
	}

	assets, err := client.ResolveAllPerpAssets(ctx)
	if err != nil || len(assets) != 2 {
		t.Fatalf("ResolveAllPerpAssets failed: %+v err=%v", assets, err)
	}
	if assets[0].AssetIndex != 0 || assets[1].AssetIndex != 110_000 {
		t.Fatalf("unexpected asset indices: %+v", assets)
	}

	abs, err := client.UserAbstraction(ctx, testWalletAddr)
	if err != nil || abs != "unifiedAccount" {
		t.Fatalf("UserAbstraction=%q err=%v", abs, err)
	}
	fee, err := client.MaxBuilderFee(ctx, testWalletAddr, "0x3333333333333333333333333333333333333333")
	if err != nil || fee != 50 {
		t.Fatalf("MaxBuilderFee=%d err=%v", fee, err)
	}
	osResp, err := client.OrderStatus(ctx, testWalletAddr, "0x0123456789abcdef0123456789abcdef")
	if err != nil || osResp.Status != "unknownOid" {
		t.Fatalf("OrderStatus=%+v err=%v", osResp, err)
	}
	agents, err := client.ExtraAgents(ctx, testWalletAddr)
	if err != nil || len(agents) != 1 {
		t.Fatalf("ExtraAgents=%+v err=%v", agents, err)
	}
}

func TestWSClientSubscribeHeartbeatAndReconnect(t *testing.T) {
	var connSeq atomic.Int32
	var pingSeen atomic.Int32
	msgReceived := make(chan WSMessage, 4)
	disconnected := make(chan error, 2)
	reconnected := make(chan int, 2)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "bye")

		seq := connSeq.Add(1)
		ctx := r.Context()
		for {
			_, data, errRead := conn.Read(ctx)
			if errRead != nil {
				return
			}
			var req struct {
				Method string `json:"method"`
			}
			_ = json.Unmarshal(data, &req)
			switch req.Method {
			case "subscribe":
				_ = conn.Write(ctx, websocket.MessageText, []byte(`{"channel":"trades","data":[{"coin":"BTC","px":"95000"}]}`))
				if seq == 1 {
					// 主动断开第一条连接，验证自动重连与重放订阅。
					_ = conn.Close(websocket.StatusGoingAway, "simulated drop")
					return
				}
			case "ping":
				pingSeen.Add(1)
				_ = conn.Write(ctx, websocket.MessageText, []byte(`{"channel":"pong"}`))
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	client := NewWSClient(WSConfig{
		URL:                wsURL,
		PingInterval:       40 * time.Millisecond,
		ReconnectBaseDelay: 20 * time.Millisecond,
		ReconnectMaxDelay:  100 * time.Millisecond,
		OnMessage:          func(msg WSMessage) { msgReceived <- msg },
		OnDisconnect:       func(err error) { disconnected <- err },
		OnReconnect:        func(attempt int) { reconnected <- attempt },
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if err := client.Subscribe(ctx, TradesSubscription("BTC")); err != nil {
		t.Fatalf("Subscribe error: %v", err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = client.Run(ctx)
	}()

	select {
	case <-disconnected:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for disconnect callback")
	}
	select {
	case <-reconnected:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for reconnect callback")
	}

	deadline := time.After(3 * time.Second)
	for pingSeen.Load() == 0 {
		select {
		case <-deadline:
			t.Fatal("timeout waiting for heartbeat ping")
		case <-time.After(10 * time.Millisecond):
		}
	}

	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("WSClient.Run did not exit on ctx cancel")
	}

	if len(msgReceived) < 2 {
		t.Fatalf("expected >=2 trades messages across reconnect, got %d", len(msgReceived))
	}
}

func TestInfoApprovedBuildersAndReferral(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		switch req["type"] {
		case "approvedBuilders":
			_, _ = w.Write([]byte(`["0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f"]`))
		case "referral":
			_, _ = w.Write([]byte(`{"claimedRewards":"12.5","unclaimedRewards":"3.2","builderRewards":"15.7","cumVlm":"100000"}`))
		default:
			http.Error(w, "unexpected type", http.StatusBadRequest)
		}
	}))
	defer srv.Close()

	client := NewInfoClient(InfoConfig{APIURL: srv.URL, HTTPClient: &http.Client{Timeout: 2 * time.Second}})
	builders, err := client.ApprovedBuilders(context.Background(), "0x0000000000000000000000000000000000000001")
	if err != nil {
		t.Fatalf("ApprovedBuilders: %v", err)
	}
	if len(builders) != 1 || builders[0] != "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f" {
		t.Fatalf("unexpected builders: %+v", builders)
	}
	ref, err := client.Referral(context.Background(), "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f")
	if err != nil {
		t.Fatalf("Referral: %v", err)
	}
	if ref.BuilderRewards != "15.7" || ref.UnclaimedRewards != "3.2" || ref.ClaimedRewards != "12.5" {
		t.Fatalf("unexpected referral summary: %+v", ref)
	}
}

func TestInfoClientRateLimitAnd429Cooldown(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := hits.Add(1)
		if n == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`null`))
			return
		}
		_, _ = w.Write([]byte(`{"BTC":"95000"}`))
	}))
	defer srv.Close()

	client := NewInfoClient(InfoConfig{
		APIURL:         srv.URL,
		RequestsPerSec: 50,
		Burst:          1,
		CooldownOn429:  80 * time.Millisecond,
		Retry: RetryPolicy{
			MaxRetries: 2,
			BaseDelay:  10 * time.Millisecond,
			MaxDelay:   50 * time.Millisecond,
		},
	})

	start := time.Now()
	mids, err := client.AllMids(context.Background(), "")
	elapsed := time.Since(start)
	if err != nil || mids["BTC"] != "95000" {
		t.Fatalf("expected retry after 429 to succeed, mids=%v err=%v", mids, err)
	}
	if hits.Load() != 2 {
		t.Fatalf("expected 2 attempts, got %d", hits.Load())
	}
	if elapsed < 70*time.Millisecond {
		t.Fatalf("expected 429 cooldown wait >=70ms, got %v", elapsed)
	}

	// 验证 ctx 取消能够立即打断冷却等待
	client.noteRateLimit429(2 * time.Second)
	if !client.InRateLimitCooldown() {
		t.Fatal("expected InRateLimitCooldown() to be true")
	}
	cctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := client.AllMids(cctx, ""); err == nil {
		t.Fatal("expected cancelled error during cooldown")
	}
}

func TestInfoPayloadWeight(t *testing.T) {
	cases := []struct {
		typ  string
		want float64
	}{
		{"l2Book", 2},
		{"allMids", 2},
		{"clearinghouseState", 2},
		{"orderStatus", 2},
		{"userRole", 60},
		{"userFillsByTime", 20},
		{"candleSnapshot", 20},
		{"userFees", 20},
		{"portfolio", 20},
	}
	for _, tc := range cases {
		if got := infoPayloadWeight(map[string]any{"type": tc.typ}); got != tc.want {
			t.Fatalf("infoPayloadWeight(%s) = %v, want %v", tc.typ, got, tc.want)
		}
	}
}
