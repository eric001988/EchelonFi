//go:build live_smoke

package privy

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// readEnvKeys 读取指定 env 文件，返回键名（大小写原样）到值的映射，严禁在日志中打印值。
func readEnvKeys(path string) map[string]string {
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
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		val = strings.Trim(val, `"'`)
		out[key] = val
	}
	return out
}

func lookupEnvOrFile(fileVars map[string]string, keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
		if v := strings.TrimSpace(fileVars[k]); v != "" {
			return v
		}
	}
	return ""
}

func TestLivePrivyReadOnlyConnectivity(t *testing.T) {
	envPath := filepath.Clean(filepath.Join("..", "..", "..", "env"))
	fileVars := readEnvKeys(envPath)

	appID := lookupEnvOrFile(fileVars, "PRIVY_APP_ID", "privy_app_id")
	appSecret := lookupEnvOrFile(fileVars, "PRIVY_APP_SECRET", "privy_app_secret")
	if appID == "" || appSecret == "" {
		t.Skip("privy_app_id / privy_app_secret 未配置，跳过 live_smoke 测试")
	}

	client, err := NewHTTPClient(Config{
		AppID:     appID,
		AppSecret: appSecret,
	})
	if err != nil {
		t.Fatalf("NewHTTPClient 失败: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	policies, err := client.ListPolicies(ctx, 5)
	if err != nil {
		t.Fatalf("Privy Testnet 只读 ListPolicies 失败: %v", err)
	}
	t.Logf("Privy API 只读连通成功: returned_policies=%d", len(policies.Data))
}
