package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadDotEnvFromDir_PriorityAndParsing(t *testing.T) {
	dir := t.TempDir()
	envContent := `
# 静态配置测试
ECHELON_DOTENV_FROM_PROC=from-env
ECHELON_DOTENV_OVERRIDE=from-env
export ECHELON_DOTENV_QUOTED="hello world"
ECHELON_DOTENV_SINGLE='single value'
`
	secretsContent := `
ECHELON_DOTENV_OVERRIDE=from-secrets
ECHELON_DOTENV_SECRET_ONLY=secret-val
`
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte(envContent), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".env.secrets"), []byte(secretsContent), 0o600); err != nil {
		t.Fatalf("write .env.secrets: %v", err)
	}

	t.Setenv("ECHELON_DOTENV_FROM_PROC", "proc-wins")
	for _, k := range []string{"ECHELON_DOTENV_OVERRIDE", "ECHELON_DOTENV_QUOTED", "ECHELON_DOTENV_SINGLE", "ECHELON_DOTENV_SECRET_ONLY"} {
		t.Setenv(k, "")
		_ = os.Unsetenv(k)
		t.Cleanup(func() { _ = os.Unsetenv(k) })
	}

	if err := loadDotEnvFromDir(dir); err != nil {
		t.Fatalf("loadDotEnvFromDir: %v", err)
	}

	cases := map[string]string{
		"ECHELON_DOTENV_FROM_PROC":   "proc-wins",
		"ECHELON_DOTENV_OVERRIDE":    "from-secrets",
		"ECHELON_DOTENV_QUOTED":      "hello world",
		"ECHELON_DOTENV_SINGLE":      "single value",
		"ECHELON_DOTENV_SECRET_ONLY": "secret-val",
	}
	for k, want := range cases {
		if got := os.Getenv(k); got != want {
			t.Fatalf("env %s: want %q, got %q", k, want, got)
		}
	}

	// 不存在目录/文件应静默忽略不报错。
	if err := loadDotEnvFromDir(t.TempDir()); err != nil {
		t.Fatalf("empty dir should not error: %v", err)
	}
}
