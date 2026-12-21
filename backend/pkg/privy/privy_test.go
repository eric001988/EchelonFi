package privy

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestJCSCanonicalizationVectors(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "rfc8785_section_3_2_2_3_numbers",
			raw:  `{"numbers":[333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001]}`,
			want: `{"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27]}`,
		},
		{
			name: "negative_zero_and_thresholds",
			raw:  `{"nz":-0,"z":0.0,"small":0.000001,"expSmall":0.0000009,"big":1e20,"expBig":1e21}`,
			want: `{"big":100000000000000000000,"expBig":1e+21,"expSmall":9e-7,"nz":0,"small":0.000001,"z":0}`,
		},
		{
			name: "utf16_key_sort_order",
			// U+E000 (0xE000) < U+1F600 (UTF-16 0xD83D 0xDE00) -> 0xD83D < 0xE000，所以 emoji 必须在 U+E000 之前！
			raw:  `{"\u20ac":1,"\r":2,"\n":3,"1":4,"\u0080":5,"\u00f6":6,"\uE000":7,"😀":8}`,
			want: "{\"\\n\":3,\"\\r\":2,\"1\":4,\"\u0080\":5,\"\u00f6\":6,\"\u20ac\":1,\"😀\":8,\"\uE000\":7}",
		},
		{
			name: "nested_no_whitespace_and_unescaped_html",
			raw:  `{ "b" : { "y" : "a/b<c>&d\"e\\f" , "x" : true } , "a" : [ null , false , "\b\f\t\u0001" ] }`,
			want: `{"a":[null,false,"\b\f\t\u0001"],"b":{"x":true,"y":"a/b<c>&d\"e\\f"}}`,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := CanonicalizeJSON([]byte(tc.raw))
			if err != nil {
				t.Fatalf("CanonicalizeJSON error: %v", err)
			}
			if string(got) != tc.want {
				t.Fatalf("got  %q\nwant %q", string(got), tc.want)
			}
		})
	}
}

func deterministicTestP256Key(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	raw, err := hex.DecodeString("1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef")
	if err != nil {
		t.Fatalf("decode test key hex: %v", err)
	}
	priv, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), raw)
	if err != nil {
		t.Fatalf("ParseRawPrivateKey: %v", err)
	}
	return priv
}

func TestSignAndVerifyAuthorizationGoldenVector(t *testing.T) {
	priv := deterministicTestP256Key(t)
	payload := AuthPayload{
		Method: "post",
		URL:    "https://api.privy.io/v1/wallets/w_test/rpc",
		Body: map[string]any{
			"params": map[string]any{
				"typed_data": map[string]any{
					"primary_type": "HyperliquidTransaction:ApproveAgent",
					"message":      map[string]any{"nonce": 1735000000000, "agentName": "echelon"},
				},
			},
			"method": "eth_signTypedData_v4",
		},
		Headers: map[string]string{
			headerIdempotencyKey: "idem-golden-001",
			headerAppID:          "app_test_123",
		},
	}

	// 验证 JCS 规范化字节串完全确定。
	canonical, err := MarshalJCS(AuthPayload{
		Method:  "POST",
		URL:     payload.URL,
		Body:    payload.Body,
		Headers: payload.Headers,
	})
	if err != nil {
		t.Fatalf("MarshalJCS error: %v", err)
	}
	const wantCanonical = `{"body":{"method":"eth_signTypedData_v4","params":{"typed_data":{"message":{"agentName":"echelon","nonce":1735000000000},"primary_type":"HyperliquidTransaction:ApproveAgent"}}},"headers":{"privy-app-id":"app_test_123","privy-idempotency-key":"idem-golden-001"},"method":"POST","url":"https://api.privy.io/v1/wallets/w_test/rpc"}`
	if string(canonical) != wantCanonical {
		t.Fatalf("canonical mismatch:\ngot:  %s\nwant: %s", string(canonical), wantCanonical)
	}

	sigB64, err := SignAuthorizationPayload(priv, payload)
	if err != nil {
		t.Fatalf("SignAuthorizationPayload error: %v", err)
	}

	// 独立用标准库 sha256 + ecdsa.VerifyASN1 校验。
	derSig, err := base64.StdEncoding.DecodeString(sigB64)
	if err != nil {
		t.Fatalf("base64 decode error: %v", err)
	}
	digest := sha256.Sum256(canonical)
	if !ecdsa.VerifyASN1(&priv.PublicKey, digest[:], derSig) {
		t.Fatal("ecdsa.VerifyASN1 failed on canonical digest")
	}

	ok, err := VerifyAuthorizationPayload(&priv.PublicKey, payload, sigB64)
	if err != nil || !ok {
		t.Fatalf("VerifyAuthorizationPayload got ok=%v err=%v", ok, err)
	}

	// 篡改任一字段必须验签失败。
	payload.Headers[headerIdempotencyKey] = "tampered"
	ok, err = VerifyAuthorizationPayload(&priv.PublicKey, payload, sigB64)
	if err != nil || ok {
		t.Fatalf("expected verification failure on tampered payload, got ok=%v err=%v", ok, err)
	}
}

func TestHTTPClientEndToEndMock(t *testing.T) {
	priv := deterministicTestP256Key(t)
	const appID = "app_mock_id"
	const appSecret = "app_mock_secret"

	var serverBaseURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte(appID+":"+appSecret))
		if r.Header.Get("Authorization") != wantAuth {
			t.Errorf("bad Authorization header: %q", r.Header.Get("Authorization"))
		}
		if r.Header.Get(headerAppID) != appID {
			t.Errorf("missing/bad privy-app-id: %q", r.Header.Get(headerAppID))
		}

		bodyBytes, _ := io.ReadAll(r.Body)
		if r.Method == http.MethodPost {
			idem := r.Header.Get(headerIdempotencyKey)
			if idem == "" {
				t.Errorf("missing privy-idempotency-key on POST %s", r.URL.Path)
			}
			sig := r.Header.Get(headerAuthSignature)
			if sig == "" {
				t.Errorf("missing privy-authorization-signature on POST %s", r.URL.Path)
			}
			var bodyMap map[string]any
			if len(bodyBytes) > 0 {
				_ = json.Unmarshal(bodyBytes, &bodyMap)
			}
			ok, err := VerifyAuthorizationPayload(&priv.PublicKey, AuthPayload{
				Method: r.Method,
				URL:    serverBaseURL + r.URL.RequestURI(),
				Body:   bodyMap,
				Headers: map[string]string{
					headerAppID:          appID,
					headerIdempotencyKey: idem,
				},
			}, sig)
			if err != nil || !ok {
				t.Errorf("server signature verify failed on %s: ok=%v err=%v", r.URL.Path, ok, err)
			}
		}

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/policies":
			_, _ = w.Write([]byte(`{"data":[{"id":"pol_1","name":"echelon-copy-hl-eip712-policy","chain_type":"ethereum"}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/users":
			_, _ = w.Write([]byte(`{"id":"did:privy:u1","linked_accounts":[{"type":"custom_auth","custom_user_id":"c1"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/users/did:privy:u1":
			_, _ = w.Write([]byte(`{"id":"did:privy:u1"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/wallets":
			_, _ = w.Write([]byte(`{"id":"wal_1","address":"0x1234567890abcdef1234567890abcdef12345678","chain_type":"ethereum","policy_ids":["pol_1"]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/policies":
			_, _ = w.Write([]byte(`{"id":"pol_new","name":"echelon-copy-hl-eip712-policy","chain_type":"ethereum"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/wallets/wal_1/rpc":
			_, _ = w.Write([]byte(`{"method":"eth_signTypedData_v4","data":{"signature":"0xdeadbeef","encoding":"hex"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	serverBaseURL = srv.URL

	client, err := NewHTTPClient(Config{
		AppID:            appID,
		AppSecret:        appSecret,
		BaseURL:          srv.URL,
		AuthorizationKey: priv,
	})
	if err != nil {
		t.Fatalf("NewHTTPClient error: %v", err)
	}
	ctx := context.Background()

	if errPing := client.Ping(ctx); errPing != nil {
		t.Fatalf("Ping error: %v", errPing)
	}
	user, err := client.CreateUser(ctx, CreateUserRequest{
		LinkedAccounts: []LinkedAccount{{Type: "custom_auth", CustomUserID: "c1"}},
	}, "idem-user-1")
	if err != nil || user.ID != "did:privy:u1" {
		t.Fatalf("CreateUser failed: %+v err=%v", user, err)
	}
	if _, errGet := client.GetUser(ctx, user.ID); errGet != nil {
		t.Fatalf("GetUser error: %v", errGet)
	}
	policyReq := BuildHyperliquidCopyPolicy("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest")
	if len(policyReq.Rules) != 4 || policyReq.Rules[0].Action != "DENY" {
		t.Fatalf("unexpected policy rules: %+v", policyReq.Rules)
	}
	pol, err := client.CreatePolicy(ctx, policyReq, "idem-pol-1")
	if err != nil || pol.ID != "pol_new" {
		t.Fatalf("CreatePolicy failed: %+v err=%v", pol, err)
	}
	wal, err := client.CreateWallet(ctx, CreateWalletRequest{
		ChainType: "ethereum",
		Owner:     WalletOwner{UserID: user.ID},
		PolicyIDs: []string{pol.ID},
	}, "")
	if err != nil || wal.ID != "wal_1" {
		t.Fatalf("CreateWallet failed: %+v err=%v", wal, err)
	}
	sigResp, err := client.SignTypedData(ctx, wal.ID, TypedData{
		Domain: TypedDataDomain{
			Name:              "HyperliquidSignTransaction",
			Version:           "1",
			ChainID:           421614,
			VerifyingContract: hlZeroAddress,
		},
		PrimaryType: "HyperliquidTransaction:ApproveAgent",
		Types: map[string][]TypedDataField{
			"HyperliquidTransaction:ApproveAgent": {
				{Name: "hyperliquidChain", Type: "string"},
			},
		},
		Message: map[string]any{"hyperliquidChain": "Testnet"},
	}, "idem-sig-1")
	if err != nil || !strings.HasPrefix(sigResp.Data.Signature, "0x") {
		t.Fatalf("SignTypedData failed: %+v err=%v", sigResp, err)
	}

	if _, err := NewHTTPClient(Config{}); !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("expected ErrNotConfigured, got %v", err)
	}
}
