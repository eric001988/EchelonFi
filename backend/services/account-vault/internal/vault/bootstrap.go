package vault

import (
	"crypto/rand"
	"crypto/rsa"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"

	"echelonfi/internal/platform/config"
	"echelonfi/services/account-vault/internal/vault/internal/vaultcore"
)

// Runtime 聚合 account-vault 启动所需的服务、续签调度器与退出擦除句柄。
type Runtime struct {
	Service    *Service
	Renewer    *Renewer
	core       *vaultcore.VaultCore
	hmacSecret []byte
}

// HMACSecret 返回内部 RPC 共享 HMAC 密钥。
func (r *Runtime) HMACSecret() []byte {
	return r.hmacSecret
}

// Clear 擦除运行时持有的全部内存密钥材料。
func (r *Runtime) Clear() {
	if r == nil {
		return
	}
	clear(r.hmacSecret)
	if r.core != nil {
		r.core.Clear()
	}
}

// BuildRuntimeFromEnv 从环境变量加载并强检 KEK/JWT/HMAC，构造独立运行的 account-vault 运行时。
// 若 sha256(AGENT_KEK) == sha256(VAULT_MASTER_KEK)，立即返回错误拒绝启动。
func BuildRuntimeFromEnv(logger *slog.Logger, repo VaultRepository) (*Runtime, error) {
	if logger == nil {
		logger = slog.Default()
	}
	keyring, err := loadKeyringFromEnv()
	if err != nil {
		return nil, err
	}
	signer, err := loadJWTSignerFromEnv(logger)
	if err != nil {
		keyring.Clear()
		return nil, err
	}
	hmacRaw := strings.TrimSpace(os.Getenv("VAULT_INTERNAL_HMAC_SECRET"))
	if hmacRaw == "" {
		keyring.Clear()
		signer.Clear()
		return nil, errors.New("VAULT_INTERNAL_HMAC_SECRET is required")
	}
	hmacSecret := []byte(hmacRaw)

	chainReader := NewHLChainAgentReaderFromEnv()
	core, err := vaultcore.NewVaultCore(vaultcore.Options{
		Keyring: keyring,
		JWT:     signer,
		Chain:   chainReader,
		Policy:  vaultcore.DefaultWithdrawDenyPolicy(),
	})
	if err != nil {
		clear(hmacSecret)
		keyring.Clear()
		signer.Clear()
		return nil, fmt.Errorf("init vaultcore: %w", err)
	}

	renewer := NewRenewer(core, repo, RenewerConfig{
		OwnerID: "account-vault",
		Logger:  logger,
	})
	adminRaw, adminSet := os.LookupEnv("ADMIN_WALLETS")
	adminWallets := make(map[string]struct{})
	if adminSet {
		for _, part := range strings.Split(adminRaw, ",") {
			addr := strings.ToLower(strings.TrimSpace(part))
			if len(addr) == 42 && strings.HasPrefix(addr, "0x") {
				adminWallets[addr] = struct{}{}
			}
		}
	}
	svc, err := NewService(core, repo, renewer, ServiceConfig{
		AdminWalletsSet: adminSet,
		AdminWallets:    adminWallets,
		Logger:          logger,
	})
	if err != nil {
		clear(hmacSecret)
		core.Clear()
		return nil, fmt.Errorf("init vault service: %w", err)
	}
	return &Runtime{
		Service:    svc,
		Renewer:    renewer,
		core:       core,
		hmacSecret: hmacSecret,
	}, nil
}

func loadKeyringFromEnv() (*vaultcore.Keyring, error) {
	masterActive := config.String("VAULT_MASTER_KEK_ACTIVE_ID", "master-default")
	agentActive := config.String("AGENT_KEK_ACTIVE_ID", "agent-default")

	masterKeys, err := loadKeyMapEnv("VAULT_MASTER_KEK_JSON", "VAULT_MASTER_KEK", masterActive)
	if err != nil {
		return nil, err
	}
	agentKeys, err := loadKeyMapEnv("AGENT_KEK_JSON", "AGENT_KEK", agentActive)
	if err != nil {
		return nil, err
	}

	kr, err := vaultcore.NewKeyring(vaultcore.KeyringConfig{
		MasterActiveKeyID: masterActive,
		MasterKeys:        masterKeys,
		AgentActiveKeyID:  agentActive,
		AgentKeys:         agentKeys,
	})
	if err != nil {
		return nil, fmt.Errorf("build keyring: %w", err)
	}
	return kr, nil
}

func loadKeyMapEnv(jsonEnv, singleEnv, activeID string) (map[string][]byte, error) {
	if rawJSON := strings.TrimSpace(os.Getenv(jsonEnv)); rawJSON != "" {
		m, err := vaultcore.ParseKeyMapJSON(rawJSON)
		if err != nil {
			return nil, fmt.Errorf("parse %s: %w", jsonEnv, err)
		}
		return m, nil
	}
	rawSingle := strings.TrimSpace(os.Getenv(singleEnv))
	if rawSingle == "" {
		return nil, fmt.Errorf("missing %s or %s", jsonEnv, singleEnv)
	}
	key, err := vaultcore.DecodeKeyMaterial(rawSingle)
	if err != nil {
		return nil, fmt.Errorf("decode %s: %w", singleEnv, err)
	}
	return map[string][]byte{activeID: key}, nil
}

func loadJWTSignerFromEnv(logger *slog.Logger) (*vaultcore.JWTSigner, error) {
	issuer := config.String("VAULT_JWT_ISSUER", "echelonfi-account-vault")
	audience := config.String("VAULT_JWT_AUDIENCE", "echelonfi-gateway")
	if rawJSON := strings.TrimSpace(os.Getenv("VAULT_JWT_SIGNING_KEYS")); rawJSON != "" {
		signer, err := vaultcore.LoadJWTSignerFromJSON(issuer, audience, []byte(rawJSON))
		if err != nil {
			return nil, fmt.Errorf("load jwt signing keys: %w", err)
		}
		return signer, nil
	}
	if strings.EqualFold(config.String("APP_ENV", "development"), "production") {
		return nil, errors.New("VAULT_JWT_SIGNING_KEYS is required in production")
	}
	logger.Warn("VAULT_JWT_SIGNING_KEYS not set, generating ephemeral development RS256 key")
	ephemeralKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, fmt.Errorf("generate ephemeral rsa key: %w", err)
	}
	signer, err := vaultcore.NewJWTSigner(issuer, audience, vaultcore.RSAKeyEntry{
		KeyID:      "dev-ephemeral",
		PrivateKey: ephemeralKey,
	}, nil)
	if err != nil {
		return nil, fmt.Errorf("init ephemeral jwt signer: %w", err)
	}
	return signer, nil
}
