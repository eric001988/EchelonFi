package vaultcore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
)

var (
	// ErrIdenticalKEK 表示 AGENT_KEK 与 VAULT_MASTER_KEK 哈希相等，禁止启动。
	ErrIdenticalKEK = errors.New("AGENT_KEK must not match VAULT_MASTER_KEK")
	// ErrMissingKEK 表示缺少必需的 active KEK。
	ErrMissingKEK = errors.New("missing required active kek")
	// ErrKeyringCleared 表示密钥环已经被擦除。
	ErrKeyringCleared = errors.New("keyring has been cleared")
)

// KeyringConfig 描述多 key_id 物理分离的 KEK 集合。
type KeyringConfig struct {
	MasterActiveKeyID string
	MasterKeys        map[string][]byte
	AgentActiveKeyID  string
	AgentKeys         map[string][]byte
}

// Keyring 维护物理分离的 VAULT_MASTER_KEK 与 AGENT_KEK 多 key_id 密钥环。
type Keyring struct {
	mu                sync.RWMutex
	cleared           bool
	masterActiveKeyID string
	masterKeys        map[string][]byte
	agentActiveKeyID  string
	agentKeys         map[string][]byte
}

// NewKeyring 构造并强校验 KEK 密钥环。
// 启动期强制校验 sha256(AGENT_KEK) != sha256(VAULT_MASTER_KEK)（覆盖全部历史 key_id）。
func NewKeyring(cfg KeyringConfig) (*Keyring, error) {
	masterActive := strings.TrimSpace(cfg.MasterActiveKeyID)
	agentActive := strings.TrimSpace(cfg.AgentActiveKeyID)
	if masterActive == "" || len(cfg.MasterKeys) == 0 {
		return nil, fmt.Errorf("%w: VAULT_MASTER_KEK", ErrMissingKEK)
	}
	if agentActive == "" || len(cfg.AgentKeys) == 0 {
		return nil, fmt.Errorf("%w: AGENT_KEK", ErrMissingKEK)
	}
	if _, ok := cfg.MasterKeys[masterActive]; !ok {
		return nil, fmt.Errorf("%w: active VAULT_MASTER_KEK key_id %q not found", ErrMissingKEK, masterActive)
	}
	if _, ok := cfg.AgentKeys[agentActive]; !ok {
		return nil, fmt.Errorf("%w: active AGENT_KEK key_id %q not found", ErrMissingKEK, agentActive)
	}

	masterCopy, err := cloneAndValidateKeys(cfg.MasterKeys, "VAULT_MASTER_KEK")
	if err != nil {
		return nil, err
	}
	agentCopy, err := cloneAndValidateKeys(cfg.AgentKeys, "AGENT_KEK")
	if err != nil {
		clearKeyMap(masterCopy)
		return nil, err
	}

	if err = ensureDisjointKEKs(masterCopy, agentCopy); err != nil {
		clearKeyMap(masterCopy)
		clearKeyMap(agentCopy)
		return nil, err
	}

	return &Keyring{
		masterActiveKeyID: masterActive,
		masterKeys:        masterCopy,
		agentActiveKeyID:  agentActive,
		agentKeys:         agentCopy,
	}, nil
}

// ParseKeyMapJSON 解析形如 {"k1":"<base64_or_hex>","k2":"..."} 的多 key_id KEK JSON。
func ParseKeyMapJSON(rawJSON string) (map[string][]byte, error) {
	raw := make(map[string]string)
	if err := json.Unmarshal([]byte(rawJSON), &raw); err != nil {
		return nil, fmt.Errorf("parse kek json map: %w", err)
	}
	out := make(map[string][]byte, len(raw))
	for kid, val := range raw {
		decoded, err := decodeKeyMaterial(val)
		if err != nil {
			clearKeyMap(out)
			return nil, fmt.Errorf("decode kek %q: %w", kid, err)
		}
		out[strings.TrimSpace(kid)] = decoded
	}
	return out, nil
}

// DecodeKeyMaterial 支持标准 base64、base64url（含/不含填充）与 64 位十六进制密钥解码。
func DecodeKeyMaterial(raw string) ([]byte, error) {
	return decodeKeyMaterial(raw)
}

func decodeKeyMaterial(raw string) ([]byte, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, ErrInvalidKeyLength
	}
	hexCandidate := strings.TrimPrefix(strings.TrimPrefix(s, "0x"), "0X")
	if len(hexCandidate) == AES256KeySize*2 {
		b, err := hex.DecodeString(hexCandidate)
		if err == nil {
			return b, nil
		}
	}
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	} {
		b, err := enc.DecodeString(s)
		if err == nil && len(b) == AES256KeySize {
			return b, nil
		}
	}
	return nil, ErrInvalidKeyLength
}

func cloneAndValidateKeys(src map[string][]byte, label string) (map[string][]byte, error) {
	dst := make(map[string][]byte, len(src))
	for rawKID, key := range src {
		kid := strings.TrimSpace(rawKID)
		if kid == "" || strings.Contains(kid, ":") {
			clearKeyMap(dst)
			return nil, fmt.Errorf("%w: invalid %s key_id %q", ErrInvalidEnvelope, label, rawKID)
		}
		if len(key) != AES256KeySize {
			clearKeyMap(dst)
			return nil, fmt.Errorf("%w: %s key_id %q", ErrInvalidKeyLength, label, kid)
		}
		cp := make([]byte, len(key))
		copy(cp, key)
		dst[kid] = cp
	}
	return dst, nil
}

func ensureDisjointKEKs(masterKeys, agentKeys map[string][]byte) error {
	masterHashes := make([][32]byte, 0, len(masterKeys))
	for _, mk := range masterKeys {
		masterHashes = append(masterHashes, sha256.Sum256(mk))
	}
	for agentKID, ak := range agentKeys {
		ah := sha256.Sum256(ak)
		for _, mh := range masterHashes {
			if bytes.Equal(ah[:], mh[:]) {
				return fmt.Errorf("%w: agent key_id %q shares sha256 with master kek", ErrIdenticalKEK, agentKID)
			}
		}
	}
	return nil
}

func clearKeyMap(m map[string][]byte) {
	for k, v := range m {
		clear(v)
		delete(m, k)
	}
}

// ActiveAgentKeyID 返回当前写入使用的 AGENT_KEK key_id。
func (k *Keyring) ActiveAgentKeyID() string {
	k.mu.RLock()
	defer k.mu.RUnlock()
	return k.agentActiveKeyID
}

// ActiveMasterKeyID 返回当前写入使用的 VAULT_MASTER_KEK key_id。
func (k *Keyring) ActiveMasterKeyID() string {
	k.mu.RLock()
	defer k.mu.RUnlock()
	return k.masterActiveKeyID
}

// EncryptAgentKey 使用 active AGENT_KEK 与强制 AAD 加密 30d Agent 私钥。
func (k *Keyring) EncryptAgentKey(accountID, agentAddress, network string, plaintext []byte) (string, string, error) {
	aad, err := BuildAgentAAD(accountID, agentAddress, network)
	if err != nil {
		return "", "", err
	}
	k.mu.RLock()
	defer k.mu.RUnlock()
	if k.cleared {
		return "", "", ErrKeyringCleared
	}
	kid := k.agentActiveKeyID
	key := k.agentKeys[kid]
	env, err := Seal(kid, key, aad, plaintext)
	if err != nil {
		return "", "", fmt.Errorf("seal agent key: %w", err)
	}
	return kid, env, nil
}

// DecryptAgentKey 使用密文前缀对应的 AGENT_KEK 与强制 AAD 解密 Agent 私钥。
// 调用方使用完返回值后必须执行 clear(plaintext)。
func (k *Keyring) DecryptAgentKey(accountID, agentAddress, network, envelope string) ([]byte, error) {
	aad, err := BuildAgentAAD(accountID, agentAddress, network)
	if err != nil {
		return nil, err
	}
	k.mu.RLock()
	defer k.mu.RUnlock()
	if k.cleared {
		return nil, ErrKeyringCleared
	}
	plain, err := Open(envelope, aad, func(keyID string) ([]byte, error) {
		key, ok := k.agentKeys[keyID]
		if !ok {
			return nil, fmt.Errorf("%w: agent key_id %q", ErrUnknownKeyID, keyID)
		}
		return key, nil
	})
	if err != nil {
		return nil, fmt.Errorf("open agent key: %w", err)
	}
	return plain, nil
}

// EncryptMasterData 使用 active VAULT_MASTER_KEK 加密金库内部敏感元数据。
func (k *Keyring) EncryptMasterData(aad string, plaintext []byte) (string, string, error) {
	aadBytes := []byte(strings.TrimSpace(aad))
	if len(aadBytes) == 0 {
		return "", "", ErrEmptyAAD
	}
	k.mu.RLock()
	defer k.mu.RUnlock()
	if k.cleared {
		return "", "", ErrKeyringCleared
	}
	kid := k.masterActiveKeyID
	env, err := Seal(kid, k.masterKeys[kid], aadBytes, plaintext)
	if err != nil {
		return "", "", fmt.Errorf("seal master data: %w", err)
	}
	return kid, env, nil
}

// DecryptMasterData 使用密文前缀对应的 VAULT_MASTER_KEK 解密金库内部敏感元数据。
func (k *Keyring) DecryptMasterData(aad, envelope string) ([]byte, error) {
	aadBytes := []byte(strings.TrimSpace(aad))
	if len(aadBytes) == 0 {
		return nil, ErrEmptyAAD
	}
	k.mu.RLock()
	defer k.mu.RUnlock()
	if k.cleared {
		return nil, ErrKeyringCleared
	}
	plain, err := Open(envelope, aadBytes, func(keyID string) ([]byte, error) {
		key, ok := k.masterKeys[keyID]
		if !ok {
			return nil, fmt.Errorf("%w: master key_id %q", ErrUnknownKeyID, keyID)
		}
		return key, nil
	})
	if err != nil {
		return nil, fmt.Errorf("open master data: %w", err)
	}
	return plain, nil
}

// HealthCheck 校验密钥环未擦除且主/Agent KEK 仍然哈希隔离。
func (k *Keyring) HealthCheck(_ context.Context) error {
	k.mu.RLock()
	defer k.mu.RUnlock()
	if k.cleared {
		return ErrKeyringCleared
	}
	return ensureDisjointKEKs(k.masterKeys, k.agentKeys)
}

// Clear 立即擦除内存中的全部 KEK 字节切片。
func (k *Keyring) Clear() {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.cleared {
		return
	}
	clearKeyMap(k.masterKeys)
	clearKeyMap(k.agentKeys)
	k.cleared = true
}
