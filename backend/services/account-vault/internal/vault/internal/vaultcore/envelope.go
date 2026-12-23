package vaultcore

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strings"
)

const (
	// EnvelopePrefix 密文自描述信封前缀（零业务版本号）。
	EnvelopePrefix = "aes256gcm"
	// AES256KeySize AES-256 密钥字节长度。
	AES256KeySize = 32
	// GCMNonceSize AES-GCM 标准 12 字节 nonce。
	GCMNonceSize = 12
	// GCMTagSize AES-GCM 标准 16 字节认证标签。
	GCMTagSize = 16
)

var (
	// ErrInvalidKeyLength 表示 KEK 长度不等于 32 字节。
	ErrInvalidKeyLength = errors.New("kek length must be 32 bytes for aes-256-gcm")
	// ErrInvalidEnvelope 表示密文信封格式非法。
	ErrInvalidEnvelope = errors.New("invalid aes256gcm envelope format")
	// ErrUnknownKeyID 表示密文引用的 key_id 不在当前密钥环中。
	ErrUnknownKeyID = errors.New("unknown key_id in envelope")
	// ErrDecryptFailed 表示密文解密或 AAD/标签校验失败。
	ErrDecryptFailed = errors.New("aes-256-gcm decryption failed")
	// ErrEmptyAAD 表示未提供强制绑定的 AAD。
	ErrEmptyAAD = errors.New("aad must not be empty")
)

// BuildAgentAAD 构造 Agent 私钥密文强绑定的附加认证数据。
// 格式固定为 account_id|lowercase(agent_address)|network，防止跨账户/跨网络重放密文。
func BuildAgentAAD(accountID, agentAddress, network string) ([]byte, error) {
	id := strings.TrimSpace(accountID)
	addr := strings.ToLower(strings.TrimSpace(agentAddress))
	net := strings.ToLower(strings.TrimSpace(network))
	if id == "" || addr == "" || net == "" {
		return nil, fmt.Errorf("%w: account_id, agent_address and network are required", ErrEmptyAAD)
	}
	return []byte(id + "|" + addr + "|" + net), nil
}

// Seal 使用 AES-256-GCM 加密明文并编码为 aes256gcm:<key_id>:<base64url_raw(12B nonce || ciphertext || 16B tag)>。
func Seal(keyID string, key, aad, plaintext []byte) (string, error) {
	kid := strings.TrimSpace(keyID)
	if kid == "" || strings.Contains(kid, ":") {
		return "", fmt.Errorf("%w: invalid key_id", ErrInvalidEnvelope)
	}
	if len(key) != AES256KeySize {
		return "", ErrInvalidKeyLength
	}
	if len(aad) == 0 {
		return "", ErrEmptyAAD
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return "", fmt.Errorf("create aes cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("create gcm: %w", err)
	}

	nonce := make([]byte, GCMNonceSize)
	defer clear(nonce)
	if _, err = io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("generate gcm nonce: %w", err)
	}

	// 组合缓冲区布局：12B nonce || ciphertext || 16B tag。
	sealed := make([]byte, GCMNonceSize, GCMNonceSize+len(plaintext)+GCMTagSize)
	copy(sealed, nonce)
	sealed = gcm.Seal(sealed, nonce, plaintext, aad)
	encoded := base64.RawURLEncoding.EncodeToString(sealed)
	clear(sealed)

	return EnvelopePrefix + ":" + kid + ":" + encoded, nil
}

// ParseEnvelopeHeader 解析并校验自描述信封头，返回 key_id 与解码后的二进制载荷。
func ParseEnvelopeHeader(envelope string) (string, []byte, error) {
	parts := strings.Split(envelope, ":")
	if len(parts) != 3 {
		return "", nil, fmt.Errorf("%w: expected 3 colon-separated parts", ErrInvalidEnvelope)
	}
	if parts[0] != EnvelopePrefix {
		return "", nil, fmt.Errorf("%w: unsupported prefix %q", ErrInvalidEnvelope, parts[0])
	}
	kid := strings.TrimSpace(parts[1])
	if kid == "" {
		return "", nil, fmt.Errorf("%w: empty key_id", ErrInvalidEnvelope)
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return "", nil, fmt.Errorf("%w: decode base64url: %s", ErrInvalidEnvelope, err.Error())
	}
	if len(raw) < GCMNonceSize+GCMTagSize {
		clear(raw)
		return "", nil, fmt.Errorf("%w: payload too short", ErrInvalidEnvelope)
	}
	return kid, raw, nil
}

// Open 解析密文信封并按 key_id 查密钥后执行 AES-256-GCM 解密校验。
// 调用方负责在使用完返回的明文切片后调用 clear(plaintext)。
func Open(envelope string, aad []byte, lookup func(keyID string) ([]byte, error)) ([]byte, error) {
	if len(aad) == 0 {
		return nil, ErrEmptyAAD
	}
	kid, raw, err := ParseEnvelopeHeader(envelope)
	if err != nil {
		return nil, err
	}
	defer clear(raw)

	key, err := lookup(kid)
	if err != nil {
		return nil, err
	}
	if len(key) != AES256KeySize {
		return nil, ErrInvalidKeyLength
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("create aes cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("create gcm: %w", err)
	}

	nonce := raw[:GCMNonceSize]
	ciphertext := raw[GCMNonceSize:]
	plaintext, err := gcm.Open(nil, nonce, ciphertext, aad)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	return plaintext, nil
}
