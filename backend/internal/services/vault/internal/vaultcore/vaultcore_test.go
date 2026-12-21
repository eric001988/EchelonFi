package vaultcore

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/golang-jwt/jwt/v5"
)

func randomAESKey(t *testing.T) []byte {
	t.Helper()
	b := make([]byte, AES256KeySize)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("rand read: %v", err)
	}
	return b
}

func generateTestRSAKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	return k
}

func TestKeyringRejectsIdenticalKEK(t *testing.T) {
	shared := randomAESKey(t)
	other := randomAESKey(t)

	_, err := NewKeyring(KeyringConfig{
		MasterActiveKeyID: "m1",
		MasterKeys:        map[string][]byte{"m1": shared},
		AgentActiveKeyID:  "a1",
		AgentKeys:         map[string][]byte{"a1": append([]byte(nil), shared...)},
	})
	if !errors.Is(err, ErrIdenticalKEK) {
		t.Fatalf("expected ErrIdenticalKEK for active keys, got %v", err)
	}

	// 历史 key 与另一域 active key 相同也必须拒绝启动。
	_, err = NewKeyring(KeyringConfig{
		MasterActiveKeyID: "m2",
		MasterKeys:        map[string][]byte{"m1": shared, "m2": other},
		AgentActiveKeyID:  "a1",
		AgentKeys:         map[string][]byte{"a1": append([]byte(nil), shared...)},
	})
	if !errors.Is(err, ErrIdenticalKEK) {
		t.Fatalf("expected ErrIdenticalKEK for historical key overlap, got %v", err)
	}
}

func TestKeyringAndEnvelopeAADTampingAndRotation(t *testing.T) {
	m1 := randomAESKey(t)
	a1 := randomAESKey(t)
	a2 := randomAESKey(t)

	krOld, err := NewKeyring(KeyringConfig{
		MasterActiveKeyID: "m1",
		MasterKeys:        map[string][]byte{"m1": m1},
		AgentActiveKeyID:  "a1",
		AgentKeys:         map[string][]byte{"a1": a1},
	})
	if err != nil {
		t.Fatalf("new krOld: %v", err)
	}

	plaintext := []byte("0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
	kid, env, err := krOld.EncryptAgentKey("acc-1", "0xAbCdEf0000000000000000000000000000000001", "testnet", plaintext)
	if err != nil {
		t.Fatalf("encrypt agent key: %v", err)
	}
	if kid != "a1" || !strings.HasPrefix(env, "aes256gcm:a1:") {
		t.Fatalf("unexpected envelope format: kid=%s env=%s", kid, env)
	}

	// 多 key_id 轮换后应仍可用旧 key_id 解密。
	krNew, err := NewKeyring(KeyringConfig{
		MasterActiveKeyID: "m1",
		MasterKeys:        map[string][]byte{"m1": m1},
		AgentActiveKeyID:  "a2",
		AgentKeys:         map[string][]byte{"a1": a1, "a2": a2},
	})
	if err != nil {
		t.Fatalf("new krNew: %v", err)
	}

	got, err := krNew.DecryptAgentKey("acc-1", "0xabcdef0000000000000000000000000000000001", "testnet", env)
	if err != nil {
		t.Fatalf("decrypt with rotated keyring: %v", err)
	}
	if !bytes.Equal(got, plaintext) {
		t.Fatalf("decrypted plaintext mismatch")
	}

	// AAD 任一字段篡改必须拒绝解密。
	for _, tc := range []struct {
		name string
		acc  string
		addr string
		net  string
	}{
		{"wrong account", "acc-2", "0xabcdef0000000000000000000000000000000001", "testnet"},
		{"wrong agent addr", "acc-1", "0xabcdef0000000000000000000000000000000002", "testnet"},
		{"wrong network", "acc-1", "0xabcdef0000000000000000000000000000000001", "mainnet"},
	} {
		if _, decErr := krNew.DecryptAgentKey(tc.acc, tc.addr, tc.net, env); !errors.Is(decErr, ErrDecryptFailed) {
			t.Fatalf("%s: expected ErrDecryptFailed, got %v", tc.name, decErr)
		}
	}

	// 密文比特篡改必须拒绝解密。
	parts := strings.Split(env, ":")
	payload, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode payload: %v", err)
	}
	payload[len(payload)-1] ^= 0x01
	tampered := parts[0] + ":" + parts[1] + ":" + base64.RawURLEncoding.EncodeToString(payload)
	if _, decErr := krNew.DecryptAgentKey("acc-1", "0xabcdef0000000000000000000000000000000001", "testnet", tampered); !errors.Is(decErr, ErrDecryptFailed) {
		t.Fatalf("tampered ciphertext: expected ErrDecryptFailed, got %v", decErr)
	}

	// Clear 后必须拒绝加解密与健康检查。
	krNew.Clear()
	if err := krNew.HealthCheck(context.Background()); !errors.Is(err, ErrKeyringCleared) {
		t.Fatalf("expected ErrKeyringCleared, got %v", err)
	}
	if _, _, err := krNew.EncryptAgentKey("acc-1", "0xabcdef0000000000000000000000000000000001", "testnet", plaintext); !errors.Is(err, ErrKeyringCleared) {
		t.Fatalf("expected ErrKeyringCleared after clear, got %v", err)
	}
}

func TestDualKidJWKSAndRS256Verify(t *testing.T) {
	kOld := generateTestRSAKey(t)
	kNew := generateTestRSAKey(t)
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)

	oldSigner, err := NewJWTSigner("echelonfi-vault", "echelonfi-gw", RSAKeyEntry{KeyID: "kid-old", PrivateKey: kOld}, nil)
	if err != nil {
		t.Fatalf("new oldSigner: %v", err)
	}
	oldTok, kid, _, err := oldSigner.SignAccessToken(AccessClaims{
		SubjectID:     "user-1",
		WalletAddress: "0x1111111111111111111111111111111111111111",
		Roles:         []string{"user"},
		SessionID:     "sid-1",
	}, 15*time.Minute, now)
	if err != nil || kid != "kid-old" {
		t.Fatalf("sign old token: kid=%s err=%v", kid, err)
	}

	dualSigner, err := NewJWTSigner(
		"echelonfi-vault",
		"echelonfi-gw",
		RSAKeyEntry{KeyID: "kid-new", PrivateKey: kNew},
		[]RSAKeyEntry{{KeyID: "kid-old", PrivateKey: kOld}},
	)
	if err != nil {
		t.Fatalf("new dualSigner: %v", err)
	}

	newTok, newKid, _, err := dualSigner.SignAccessToken(AccessClaims{
		SubjectID: "user-2",
		Roles:     []string{"admin"},
	}, 15*time.Minute, now)
	if err != nil || newKid != "kid-new" {
		t.Fatalf("sign new token: kid=%s err=%v", newKid, err)
	}

	// 新老 token 均可在双 kid 签发器中通过 RS256 验签。
	claimsOld, err := dualSigner.VerifyAccessToken(oldTok, now.Add(time.Minute))
	if err != nil || claimsOld.SubjectID != "user-1" {
		t.Fatalf("verify oldTok failed: %v", err)
	}
	claimsNew, err := dualSigner.VerifyAccessToken(newTok, now.Add(time.Minute))
	if err != nil || claimsNew.SubjectID != "user-2" {
		t.Fatalf("verify newTok failed: %v", err)
	}

	// 过期 token 必须验签失败。
	if _, expErr := dualSigner.VerifyAccessToken(newTok, now.Add(20*time.Minute)); !errors.Is(expErr, ErrInvalidJWT) {
		t.Fatalf("expected ErrInvalidJWT for expired token, got %v", expErr)
	}

	// JWKS 必须同时暴露 kid-new 与 kid-old。
	jwksStr, err := dualSigner.JWKSJSON()
	if err != nil {
		t.Fatalf("jwks json: %v", err)
	}
	var doc jwkDocument
	if err = json.Unmarshal([]byte(jwksStr), &doc); err != nil {
		t.Fatalf("unmarshal jwks: %v", err)
	}
	if len(doc.Keys) != 2 {
		t.Fatalf("expected 2 jwks keys, got %d", len(doc.Keys))
	}
	kids := map[string]bool{}
	for _, k := range doc.Keys {
		kids[k.Kid] = true
		if k.Alg != "RS256" || k.Kty != "RSA" || k.Use != "sig" {
			t.Fatalf("unexpected jwk metadata: %+v", k)
		}
	}
	if !kids["kid-new"] || !kids["kid-old"] {
		t.Fatalf("missing expected kids in jwks: %+v", kids)
	}

	// 外部 jwt 解析校验 kid header。
	parsed, _, err := jwt.NewParser().ParseUnverified(newTok, jwt.MapClaims{})
	if err != nil || parsed.Header["kid"] != "kid-new" {
		t.Fatalf("unexpected jwt header: %+v err=%v", parsed.Header, err)
	}

	// 验证 JSON PEM 加载器。
	der, err := x509.MarshalPKCS8PrivateKey(kNew)
	if err != nil {
		t.Fatalf("marshal pkcs8: %v", err)
	}
	pemStr := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	rawJSON, err := json.Marshal([]jwtSigningKeyJSON{{Kid: "kid-json", PrivateKeyPEM: pemStr, Active: true}})
	if err != nil {
		t.Fatalf("marshal key json: %v", err)
	}
	fromJSON, err := LoadJWTSignerFromJSON("echelonfi-vault", "echelonfi-gw", rawJSON)
	if err != nil {
		t.Fatalf("load from json: %v", err)
	}
	if fromJSON.ActiveKeyID() != "kid-json" {
		t.Fatalf("expected active kid-json, got %s", fromJSON.ActiveKeyID())
	}
	fromJSON.Clear()
}

func TestSiweFormatParseAndPersonalSignVerify(t *testing.T) {
	priv, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		t.Fatalf("generate secp256k1 key: %v", err)
	}
	addr := DeriveEthereumAddress(priv.PubKey())
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)

	msgText, err := FormatSiweMessage(SiweMessage{
		Domain:         "app.echelonfi.test",
		Address:        addr,
		URI:            "https://app.echelonfi.test",
		Version:        DefaultSiweVersion,
		ChainID:        421614,
		Nonce:          "abcdef1234567890",
		IssuedAt:       now,
		ExpirationTime: now.Add(5 * time.Minute),
	})
	if err != nil {
		t.Fatalf("format siwe message: %v", err)
	}

	parsed, err := ParseSiweMessage(msgText)
	if err != nil {
		t.Fatalf("parse siwe message: %v", err)
	}
	if parsed.Nonce != "abcdef1234567890" || parsed.ChainID != 421614 || parsed.Address != addr {
		t.Fatalf("unexpected parsed siwe: %+v", parsed)
	}

	sigHex, err := SignPersonalMessage(priv, msgText)
	if err != nil {
		t.Fatalf("sign personal message: %v", err)
	}
	if err := VerifyPersonalSign(msgText, sigHex, addr); err != nil {
		t.Fatalf("verify personal sign (v=27/28): %v", err)
	}

	// 验证 v=0/1 兼容分支。
	sigBytes, _ := hex.DecodeString(strings.TrimPrefix(sigHex, "0x"))
	sigBytes[64] -= 27
	if err := VerifyPersonalSign(msgText, "0x"+hex.EncodeToString(sigBytes), addr); err != nil {
		t.Fatalf("verify personal sign (v=0/1): %v", err)
	}

	// 篡改消息或地址必须验签失败。
	if err := VerifyPersonalSign(msgText+"!", sigHex, addr); !errors.Is(err, ErrAddressMismatch) {
		t.Fatalf("expected ErrAddressMismatch for tampered message, got %v", err)
	}
	if err := VerifyPersonalSign(msgText, sigHex, "0x000000000000000000000000000000000000dead"); !errors.Is(err, ErrAddressMismatch) {
		t.Fatalf("expected ErrAddressMismatch for wrong address, got %v", err)
	}
}

func TestWithdrawDenyPolicyValidation(t *testing.T) {
	p := DefaultWithdrawDenyPolicy()
	if err := p.Validate(); err != nil {
		t.Fatalf("default policy should be valid: %v", err)
	}
	if digest, err := p.Digest(); err != nil || len(digest) != 64 {
		t.Fatalf("unexpected policy digest: len=%d err=%v", len(digest), err)
	}

	badAction := p
	badAction.Action = "ALLOW"
	if err := badAction.Validate(); !errors.Is(err, ErrWithdrawDenyPolicyViolation) {
		t.Fatalf("expected policy violation for ALLOW, got %v", err)
	}

	missingOp := DefaultWithdrawDenyPolicy()
	missingOp.DeniedOps = []string{"usdSend", "spotSend"}
	if err := missingOp.Validate(); !errors.Is(err, ErrWithdrawDenyPolicyViolation) {
		t.Fatalf("expected policy violation for missing withdraw3, got %v", err)
	}

	conflict := DefaultWithdrawDenyPolicy()
	conflict.AllowedOps = append(conflict.AllowedOps, "withdraw3")
	if err := conflict.Validate(); !errors.Is(err, ErrWithdrawDenyPolicyViolation) {
		t.Fatalf("expected policy violation for allow/deny conflict, got %v", err)
	}
}
