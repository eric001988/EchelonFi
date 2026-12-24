package config

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

var loadDotEnvOnce sync.Once

// LoadDotEnvOnce 在服务启动时自动加载仓库根目录 .env.secrets 与 .env（仅填充未设置的环境变量）。
// 优先级：已有进程环境变量 > .env.secrets > .env。
// 单元测试运行期或设置 ECHELON_DISABLE_DOTENV=1 时自动跳过，避免本地配置污染测试。
func LoadDotEnvOnce() {
	if testing.Testing() || strings.TrimSpace(os.Getenv("ECHELON_DISABLE_DOTENV")) == "1" {
		return
	}
	loadDotEnvOnce.Do(func() {
		if explicitSecrets := strings.TrimSpace(os.Getenv("ECHELON_SECRETS_FILE")); explicitSecrets != "" {
			_ = loadDotEnvFile(explicitSecrets)
		}
		if explicitEnv := strings.TrimSpace(os.Getenv("ECHELON_ENV_FILE")); explicitEnv != "" {
			_ = loadDotEnvFile(explicitEnv)
		}
		if dir := findDotEnvDir(); dir != "" {
			_ = loadDotEnvFromDir(dir)
		}
	})
}

// loadDotEnvFromDir 从指定目录按优先级加载 .env.secrets（先）与 .env（后），绝不覆盖已存在的环境变量。
func loadDotEnvFromDir(dir string) error {
	if strings.TrimSpace(dir) == "" {
		return nil
	}
	if err := loadDotEnvFile(filepath.Join(dir, ".env.secrets")); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := loadDotEnvFile(filepath.Join(dir, ".env")); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func findDotEnvDir() string {
	wd, err := os.Getwd()
	if err != nil {
		return ""
	}
	cur := wd
	for range 4 {
		if fileExists(filepath.Join(cur, ".env")) || fileExists(filepath.Join(cur, ".env.secrets")) {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func loadDotEnvFile(path string) error {
	f, err := os.Open(filepath.Clean(path)) //nolint:gosec // 仅加载仓库根目录受控环境文件
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		if _, exists := os.LookupEnv(key); exists {
			continue
		}
		val = parseDotEnvValue(strings.TrimSpace(val))
		_ = os.Setenv(key, val)
	}
	return scanner.Err()
}

func parseDotEnvValue(raw string) string {
	if len(raw) >= 2 {
		if (raw[0] == '"' && raw[len(raw)-1] == '"') || (raw[0] == '\'' && raw[len(raw)-1] == '\'') {
			return raw[1 : len(raw)-1]
		}
	}
	return raw
}
