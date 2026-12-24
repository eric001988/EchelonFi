package controller

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/admin"
	"echelonfi/services/gateway/internal/controller/streamcore"
	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	"golang.org/x/crypto/sha3"
)

func signTestPersonalMessage(t *testing.T, priv *secp256k1.PrivateKey, message string) (string, string) {
	t.Helper()
	h := sha3.NewLegacyKeccak256()
	_, _ = h.Write([]byte("\x19Ethereum Signed Message:\n"))
	_, _ = h.Write([]byte(itoaTest(len(message))))
	_, _ = h.Write([]byte(message))
	digest := h.Sum(nil)

	compact := ecdsa.SignCompact(priv, digest, false)
	// ecdsa.SignCompact 返回 [v+27, r(32), s(32)]，以太坊格式为 [r(32), s(32), v+27]。
	ethSig := make([]byte, 65)
	copy(ethSig[0:32], compact[1:33])
	copy(ethSig[32:64], compact[33:65])
	ethSig[64] = compact[0]

	uncompressed := priv.PubKey().SerializeUncompressed()
	ah := sha3.NewLegacyKeccak256()
	_, _ = ah.Write(uncompressed[1:])
	addr := "0x" + hex.EncodeToString(ah.Sum(nil)[12:])
	return addr, "0x" + hex.EncodeToString(ethSig)
}

func itoaTest(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func TestValidateEthereumAddressEIP55(t *testing.T) {
	validLower := "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f"
	got, err := ValidateEthereumAddressEIP55(validLower)
	if err != nil {
		t.Fatalf("expected valid lowercase address, got error: %v", err)
	}
	if !strings.EqualFold(got, validLower) {
		t.Fatalf("unexpected normalized address: %s", got)
	}
	// EIP-55 正确混合大小写通过
	if _, err := ValidateEthereumAddressEIP55(got); err != nil {
		t.Fatalf("expected valid EIP-55 checksum address %s, got error: %v", got, err)
	}
	// 故意翻转一位大小写应失败
	bad := []byte(got)
	for i := 2; i < len(bad); i++ {
		if bad[i] >= 'a' && bad[i] <= 'f' {
			bad[i] -= 32
			break
		} else if bad[i] >= 'A' && bad[i] <= 'F' {
			bad[i] += 32
			break
		}
	}
	if _, err := ValidateEthereumAddressEIP55(string(bad)); err == nil {
		t.Fatalf("expected checksum mismatch error for %s", string(bad))
	}
	// 零地址与销毁地址拦截
	for _, forbidden := range []string{
		"0x0000000000000000000000000000000000000000",
		"0x000000000000000000000000000000000000dEaD",
	} {
		if _, err := ValidateEthereumAddressEIP55(forbidden); err == nil {
			t.Fatalf("expected forbidden address %s to be rejected", forbidden)
		}
	}
	// 非法长度/字符拦截
	if _, err := ValidateEthereumAddressEIP55("0x1234"); err == nil {
		t.Fatal("expected short address to be rejected")
	}
}

func TestVerifyAdminPersonalSign(t *testing.T) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		t.Fatalf("rand: %v", err)
	}
	priv := secp256k1.PrivKeyFromBytes(raw[:])
	msg := "Update builder fee mainnet to 0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f digest=abc123"
	addr, sig := signTestPersonalMessage(t, priv, msg)

	if err := verifyAdminPersonalSign(msg, sig, addr); err != nil {
		t.Fatalf("expected valid signature, got error: %v", err)
	}
	if err := verifyAdminPersonalSign(msg+"!", sig, addr); err == nil {
		t.Fatal("expected tampered message to fail verification")
	}
	if err := verifyAdminPersonalSign(msg, sig, "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f"); err == nil {
		t.Fatal("expected mismatched wallet address to fail verification")
	}
}

func TestUpdateRuntimeConfigRejectsBuilderFeeNamespace(t *testing.T) {
	gw := NewGateway(Dependencies{})
	h := &opsAdminHandler{gw: gw}
	ctx := WithClaims(context.Background(), streamcore.AuthClaims{
		SubjectID:     "admin-1",
		WalletAddress: "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f",
		Roles:         []string{"admin"},
	})
	_, err := h.UpdateRuntimeConfig(ctx, connect.NewRequest(&admin.UpdateRuntimeConfigRequest{
		ConfigNamespace: "engine.builder_fee.mainnet",
		PayloadJson:     `{"enabled":true}`,
	}))
	if err == nil {
		t.Fatal("expected UpdateRuntimeConfig to reject engine.builder_fee.* namespace")
	}
	if connect.CodeOf(err) != connect.CodeInvalidArgument {
		t.Fatalf("expected CodeInvalidArgument, got %v (%v)", connect.CodeOf(err), err)
	}
}

func TestObservabilityHandlersDegradedWithoutDeps(t *testing.T) {
	gw := NewGateway(Dependencies{})
	opsH := &opsAdminHandler{gw: gw}
	radarH := &radarAdminHandler{gw: gw}
	ctx := context.Background()

	if resp, err := opsH.GetBusinessOverview(ctx, connect.NewRequest(&admin.GetBusinessOverviewRequest{})); err != nil || resp.Msg.GetMainnet() == nil {
		t.Fatalf("GetBusinessOverview degraded failed: %v", err)
	}
	if resp, err := opsH.GetRuntimeActivity(ctx, connect.NewRequest(&admin.GetRuntimeActivityRequest{})); err != nil || resp.Msg.GetObservedAtMs() == 0 {
		t.Fatalf("GetRuntimeActivity degraded failed: %v", err)
	}
	if resp, err := opsH.GetCopyTradeOverview(ctx, connect.NewRequest(&admin.GetCopyTradeOverviewRequest{})); err != nil || resp.Msg.GetSummary() == nil || resp.Msg.GetObservedAtMs() == 0 {
		t.Fatalf("GetCopyTradeOverview degraded failed: %v", err)
	}
	if resp, err := opsH.ListBacktestAssets(ctx, connect.NewRequest(&admin.ListBacktestAssetsRequest{})); err != nil || resp.Msg.GetSummary() == nil || resp.Msg.GetPagination() == nil || resp.Msg.GetObservedAtMs() == 0 {
		t.Fatalf("ListBacktestAssets degraded failed: %v", err)
	}
	if _, err := radarH.GetRadarFunnel(ctx, connect.NewRequest(&admin.GetRadarFunnelRequest{})); connect.CodeOf(err) != connect.CodeUnavailable {
		t.Fatalf("expected CodeUnavailable without PG, got %v", err)
	}
}

func TestValidateBuilderFeeSignMessage(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	addr := "0x000000000000000000000000000000000000dead"
	digest := strings.Repeat("a", 64)
	buildMsg := func(fee, ts string, enabled string, activeAddr string) string {
		return strings.Join([]string{
			"EchelonFi Builder Fee Config Change Confirmation",
			"network: mainnet",
			"enabled: " + enabled,
			"active_address: " + activeAddr,
			"fee_tenths_bps: " + fee,
			"grace_days: 60",
			"force_revoke_previous: false",
			"expected_config_digest: " + digest,
			"timestamp: " + ts,
		}, "\n")
	}

	if err := validateBuilderFeeSignMessage(buildMsg("50", now.Format(time.RFC3339), "true", addr), "mainnet", true, addr, 50, 60, false, digest, now); err != nil {
		t.Fatalf("expected valid sign message, got %v", err)
	}
	if err := validateBuilderFeeSignMessage(buildMsg("50", now.Format(time.RFC3339), "true", addr), "mainnet", true, addr, 0, 60, false, digest, now); err == nil {
		t.Fatal("expected tampered fee_tenths_bps rejected")
	}
	if err := validateBuilderFeeSignMessage(buildMsg("50", now.Add(-10*time.Minute).Format(time.RFC3339), "true", addr), "mainnet", true, addr, 50, 60, false, digest, now); err == nil {
		t.Fatal("expected expired timestamp rejected")
	}
	if err := validateBuilderFeeSignMessage(buildMsg("50", now.Format(time.RFC3339), "true", ""), "mainnet", true, "", 50, 60, false, digest, now); err == nil {
		t.Fatal("expected empty active_address rejected when enabled=true")
	}
}

func TestClientIPFromPeer(t *testing.T) {
	if got := clientIPFromPeer("127.0.0.1:54321"); got != "127.0.0.1" {
		t.Fatalf("expected 127.0.0.1, got %s", got)
	}
	if got := clientIPFromPeer("[::1]:54321"); got != "::1" {
		t.Fatalf("expected ::1, got %s", got)
	}
}

func TestClassifyWatermarkPipelineStatus(t *testing.T) {
	if got := classifyWatermarkPipelineStatus(5000, 5, 0, 6000); got != "retrying" {
		t.Fatalf("expected retrying for <3%% failure, got %s", got)
	}
	if got := classifyWatermarkPipelineStatus(90, 5, 0, 95); got != "degraded" {
		t.Fatalf("expected degraded for >=3%% failure, got %s", got)
	}
	if got := classifyWatermarkPipelineStatus(5000, 5, 2, 6000); got != "throttled" {
		t.Fatalf("expected throttled when backoff>0, got %s", got)
	}
	if got := classifyWatermarkPipelineStatus(100, 0, 0, 100); got != "running" {
		t.Fatalf("expected running when no failures, got %s", got)
	}
	if got := classifyWatermarkPipelineStatus(0, 0, 0, 100); got != "idle" {
		t.Fatalf("expected idle when empty, got %s", got)
	}
}
