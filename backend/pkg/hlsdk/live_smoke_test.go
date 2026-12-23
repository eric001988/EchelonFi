//go:build live_smoke

package hlsdk

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func readEnvFile(path string) map[string]string {
	f, err := os.Open(path)
	if err != nil {
		return map[string]string{}
	}
	defer f.Close()

	out := make(map[string]string)
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		out[strings.TrimSpace(k)] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	return out
}

func TestLiveHyperliquidTestnetReadOnlyAndLocalSign(t *testing.T) {
	cfg := GetNetworkConfig(NetworkTestnet)
	info := NewInfoClient(InfoConfig{APIURL: cfg.APIURL})

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()

	metaCtx, err := info.MetaAndAssetCtxs(ctx, "")
	if err != nil {
		t.Fatalf("MetaAndAssetCtxs 失败: %v", err)
	}
	if len(metaCtx.Meta.Universe) == 0 {
		t.Fatal("MetaAndAssetCtxs 返回空 universe")
	}

	dexs, err := info.PerpDexs(ctx)
	if err != nil {
		t.Fatalf("PerpDexs 失败: %v", err)
	}

	mids, err := info.AllMids(ctx, "")
	if err != nil {
		t.Fatalf("AllMids 失败: %v", err)
	}
	if len(mids) == 0 {
		t.Fatal("AllMids 返回为空")
	}

	envPath := filepath.Clean(filepath.Join("..", "..", "..", "env"))
	envVars := readEnvFile(envPath)
	rawKey := strings.TrimSpace(os.Getenv("DEV_WALLET_PRIVATE_KEY"))
	if rawKey == "" {
		rawKey = strings.TrimSpace(envVars["DEV_WALLET_PRIVATE_KEY"])
	}
	if rawKey == "" {
		rawKey = strings.TrimSpace(envVars["dev_wallet_private_key"])
	}
	if rawKey == "" {
		t.Skip("dev_wallet_private_key 未配置，跳过账户只读与本地签名验证")
	}

	priv, err := ParsePrivateKey(rawKey)
	if err != nil {
		t.Fatalf("ParsePrivateKey 失败（未打印私钥值）: %v", err)
	}
	addr := DeriveAddress(priv)

	state, err := info.ClearinghouseState(ctx, addr, "")
	if err != nil {
		t.Fatalf("ClearinghouseState 失败: %v", err)
	}
	agents, err := info.ExtraAgents(ctx, addr)
	if err != nil {
		t.Fatalf("ExtraAgents 失败: %v", err)
	}

	// 仅在本地执行签名与地址恢复自验，绝不发起实盘下单。
	exp := uint64(time.Now().Add(5 * time.Second).UnixMilli())
	actionHash, sig, err := SignL1Action(priv, OrderAction{
		Orders: []OrderWire{{
			Asset:      0,
			IsBuy:      true,
			LimitPx:    "95000",
			Size:       "0.001",
			ReduceOnly: false,
			Type:       OrderType{Limit: &LimitOrderType{TIF: "Ioc"}},
			Cloid:      "0x00000000000000000000000000000001",
		}},
		Grouping: "na",
	}, uint64(time.Now().UnixMilli()), true, "", &exp)
	if err != nil {
		t.Fatalf("本地 SignL1Action 失败: %v", err)
	}
	recovered, err := RecoverAddress(HashL1ActionTypedData(actionHash, true), sig)
	if err != nil || recovered != addr {
		t.Fatalf("本地签名恢复地址校验失败: recovered=%s want=%s err=%v", recovered, addr, err)
	}

	t.Logf("HL Testnet 冒烟通过: universe=%d perpDexs=%d mids=%d addr=%s accountValue=%s extraAgents=%d localSignVerified=true",
		len(metaCtx.Meta.Universe), len(dexs), len(mids), addr, state.MarginSummary.AccountValue, len(agents))
}
