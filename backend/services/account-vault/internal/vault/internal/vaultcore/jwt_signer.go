package vaultcore

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	"github.com/golang-jwt/jwt/v5"
	"golang.org/x/crypto/sha3"
)

const (
	// DefaultSiweVersion EIP-4361 协议版本字段（协议标准常量，非业务版本）。
	DefaultSiweVersion = "1"
	// DefaultSiweStatement 默认 SIWE 声明文本。
	DefaultSiweStatement = "Sign in to EchelonFi to authenticate your session."
	// EthAddressHexLen 含 0x 前缀的以太坊地址长度。
	EthAddressHexLen = 42
	// CompactSignatureLen 65 字节以太坊签名（r||s||v）。
	CompactSignatureLen = 65
)

var (
	// ErrInvalidRSAKey 表示 RS256 私钥格式非法或强度不足。
	ErrInvalidRSAKey = errors.New("invalid rsa signing key")
	// ErrInvalidJWT 表示 JWT 验签失败或载荷无效。
	ErrInvalidJWT = errors.New("invalid jwt token")
	// ErrSignerCleared 表示 JWT 签发器私钥已被擦除。
	ErrSignerCleared = errors.New("jwt signer has been cleared")
	// ErrInvalidSiweMessage 表示 EIP-4361 SIWE 消息格式或字段校验失败。
	ErrInvalidSiweMessage = errors.New("invalid siwe message")
	// ErrInvalidSignature 表示以太坊 personal_sign 签名校验失败。
	ErrInvalidSignature = errors.New("invalid ethereum signature")
	// ErrAddressMismatch 表示签名恢复地址与声明地址不一致。
	ErrAddressMismatch = errors.New("recovered address does not match expected address")
)

// RSAKeyEntry 表示带唯一 kid 的 RS256 签名私钥。
type RSAKeyEntry struct {
	KeyID      string
	PrivateKey *rsa.PrivateKey
}

// AccessClaims 描述金库签发的访问令牌声明。
type AccessClaims struct {
	SubjectID     string
	WalletAddress string
	Roles         []string
	JTI           string
	SessionID     string
	ExpiresAt     time.Time
}

type jwtClaims struct {
	WalletAddress string   `json:"wallet_address,omitempty"`
	Roles         []string `json:"roles,omitempty"`
	SessionID     string   `json:"sid,omitempty"`
	TokenType     string   `json:"token_type,omitempty"`
	jwt.RegisteredClaims
}

type jwkDocument struct {
	Keys []jwkKey `json:"keys"`
}

type jwkKey struct {
	Kty string `json:"kty"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	Kid string `json:"kid"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// JWTSigner 支持双 kid（active + previous）RS256 JWT 签发与 JWKS 导出。
type JWTSigner struct {
	mu       sync.RWMutex
	cleared  bool
	issuer   string
	audience string
	active   RSAKeyEntry
	previous []RSAKeyEntry
}

// NewJWTSigner 创建 RS256 签发器并校验 active/previous kid 唯一性与密钥强度。
func NewJWTSigner(issuer, audience string, active RSAKeyEntry, previous []RSAKeyEntry) (*JWTSigner, error) {
	iss := strings.TrimSpace(issuer)
	aud := strings.TrimSpace(audience)
	if iss == "" || aud == "" {
		return nil, errors.New("jwt issuer and audience are required")
	}
	if err := validateRSAEntry(active); err != nil {
		return nil, fmt.Errorf("active rsa key: %w", err)
	}
	seen := map[string]struct{}{strings.TrimSpace(active.KeyID): {}}
	prevCopy := make([]RSAKeyEntry, 0, len(previous))
	for _, entry := range previous {
		if err := validateRSAEntry(entry); err != nil {
			return nil, fmt.Errorf("previous rsa key %q: %w", entry.KeyID, err)
		}
		kid := strings.TrimSpace(entry.KeyID)
		if _, dup := seen[kid]; dup {
			return nil, fmt.Errorf("%w: duplicate kid %q", ErrInvalidRSAKey, kid)
		}
		seen[kid] = struct{}{}
		prevCopy = append(prevCopy, RSAKeyEntry{KeyID: kid, PrivateKey: entry.PrivateKey})
	}
	return &JWTSigner{
		issuer:   iss,
		audience: aud,
		active:   RSAKeyEntry{KeyID: strings.TrimSpace(active.KeyID), PrivateKey: active.PrivateKey},
		previous: prevCopy,
	}, nil
}

func validateRSAEntry(entry RSAKeyEntry) error {
	if strings.TrimSpace(entry.KeyID) == "" {
		return fmt.Errorf("%w: empty kid", ErrInvalidRSAKey)
	}
	if entry.PrivateKey == nil {
		return fmt.Errorf("%w: nil private key", ErrInvalidRSAKey)
	}
	if entry.PrivateKey.N.BitLen() < 2048 {
		return fmt.Errorf("%w: key size must be at least 2048 bits", ErrInvalidRSAKey)
	}
	return nil
}

// ParseRSAPrivateKeyPEM 解析 PKCS#8 或 PKCS#1 格式的 RSA 私钥 PEM。
func ParseRSAPrivateKeyPEM(pemBytes []byte) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, fmt.Errorf("%w: failed to decode pem block", ErrInvalidRSAKey)
	}
	if pkcs8, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		rsaKey, ok := pkcs8.(*rsa.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("%w: pkcs8 key is not rsa", ErrInvalidRSAKey)
		}
		return rsaKey, nil
	}
	rsaKey, err := x509.ParsePKCS1PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("%w: parse rsa private key: %s", ErrInvalidRSAKey, err.Error())
	}
	return rsaKey, nil
}

type jwtSigningKeyJSON struct {
	Kid           string `json:"kid"`
	PrivateKeyPEM string `json:"private_key_pem"`
	Active        bool   `json:"active"`
}

// LoadJWTSignerFromJSON 从 VAULT_JWT_SIGNING_KEYS JSON 数组加载双 kid RS256 签发器。
func LoadJWTSignerFromJSON(issuer, audience string, rawJSON []byte) (*JWTSigner, error) {
	var entries []jwtSigningKeyJSON
	if err := json.Unmarshal(rawJSON, &entries); err != nil {
		return nil, fmt.Errorf("parse jwt signing keys json: %w", err)
	}
	if len(entries) == 0 {
		return nil, fmt.Errorf("%w: empty signing keys array", ErrInvalidRSAKey)
	}
	var (
		hasActive bool
		active    RSAKeyEntry
		previous  []RSAKeyEntry
	)
	for _, item := range entries {
		pemBytes := []byte(item.PrivateKeyPEM)
		key, err := ParseRSAPrivateKeyPEM(pemBytes)
		clear(pemBytes)
		if err != nil {
			return nil, fmt.Errorf("parse kid %q: %w", item.Kid, err)
		}
		entry := RSAKeyEntry{KeyID: item.Kid, PrivateKey: key}
		if item.Active {
			if hasActive {
				return nil, fmt.Errorf("%w: multiple active signing keys", ErrInvalidRSAKey)
			}
			hasActive = true
			active = entry
		} else {
			previous = append(previous, entry)
		}
	}
	if !hasActive {
		active = previous[0]
		previous = previous[1:]
	}
	return NewJWTSigner(issuer, audience, active, previous)
}

// ActiveKeyID 返回当前用于签发的 kid。
func (s *JWTSigner) ActiveKeyID() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.active.KeyID
}

// SignAccessToken 使用 active kid 签发 RS256 Access JWT。
func (s *JWTSigner) SignAccessToken(claims AccessClaims, ttl time.Duration, now time.Time) (string, string, time.Time, error) {
	return s.signTypedToken(claims, "access", ttl, now)
}

// SignRefreshToken 使用 active kid 签发 RS256 Refresh JWT（token_type="refresh"）。
func (s *JWTSigner) SignRefreshToken(claims AccessClaims, ttl time.Duration, now time.Time) (string, string, time.Time, error) {
	return s.signTypedToken(claims, "refresh", ttl, now)
}

func (s *JWTSigner) signTypedToken(claims AccessClaims, tokenType string, ttl time.Duration, now time.Time) (string, string, time.Time, error) {
	if strings.TrimSpace(claims.SubjectID) == "" {
		return "", "", time.Time{}, errors.New("subject_id is required")
	}
	if ttl <= 0 {
		return "", "", time.Time{}, errors.New("ttl must be positive")
	}

	issuedAt := now.UTC()
	expiresAt := issuedAt.Add(ttl)

	jti := strings.TrimSpace(claims.JTI)
	if jti == "" {
		randBytes := make([]byte, 16)
		if _, err := rand.Read(randBytes); err != nil {
			return "", "", time.Time{}, fmt.Errorf("generate jwt jti: %w", err)
		}
		jti = hex.EncodeToString(randBytes)
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.cleared {
		return "", "", time.Time{}, ErrSignerCleared
	}

	rolesCopy := make([]string, len(claims.Roles))
	copy(rolesCopy, claims.Roles)

	payload := jwtClaims{
		WalletAddress: strings.ToLower(strings.TrimSpace(claims.WalletAddress)),
		Roles:         rolesCopy,
		SessionID:     strings.TrimSpace(claims.SessionID),
		TokenType:     tokenType,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    s.issuer,
			Subject:   strings.TrimSpace(claims.SubjectID),
			Audience:  jwt.ClaimStrings{s.audience},
			IssuedAt:  jwt.NewNumericDate(issuedAt),
			NotBefore: jwt.NewNumericDate(issuedAt),
			ExpiresAt: jwt.NewNumericDate(expiresAt),
			ID:        jti,
		},
	}

	tok := jwt.NewWithClaims(jwt.SigningMethodRS256, payload)
	tok.Header["kid"] = s.active.KeyID

	signed, err := tok.SignedString(s.active.PrivateKey)
	if err != nil {
		return "", "", time.Time{}, fmt.Errorf("sign rs256 jwt: %w", err)
	}
	return signed, s.active.KeyID, expiresAt, nil
}

// VerifyAccessToken 使用 active 与 previous 公钥集合验签 JWT。
func (s *JWTSigner) VerifyAccessToken(tokenStr string, now time.Time) (*AccessClaims, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.cleared {
		return nil, ErrSignerCleared
	}

	parsed := &jwtClaims{}
	token, err := jwt.ParseWithClaims(
		tokenStr,
		parsed,
		func(t *jwt.Token) (any, error) {
			if _, ok := t.Method.(*jwt.SigningMethodRSA); !ok || t.Method.Alg() != jwt.SigningMethodRS256.Alg() {
				return nil, fmt.Errorf("%w: unexpected alg %v", ErrInvalidJWT, t.Header["alg"])
			}
			kidRaw, ok := t.Header["kid"].(string)
			if !ok || strings.TrimSpace(kidRaw) == "" {
				return nil, fmt.Errorf("%w: missing kid header", ErrInvalidJWT)
			}
			pub := s.lookupPublicKeyLocked(kidRaw)
			if pub == nil {
				return nil, fmt.Errorf("%w: unknown kid %q", ErrInvalidJWT, kidRaw)
			}
			return pub, nil
		},
		jwt.WithIssuer(s.issuer),
		jwt.WithAudience(s.audience),
		jwt.WithValidMethods([]string{jwt.SigningMethodRS256.Alg()}),
		jwt.WithTimeFunc(func() time.Time { return now.UTC() }),
	)
	if err != nil || !token.Valid {
		if err != nil {
			return nil, fmt.Errorf("%w: %s", ErrInvalidJWT, err.Error())
		}
		return nil, ErrInvalidJWT
	}
	if !strings.EqualFold(strings.TrimSpace(parsed.TokenType), "access") {
		return nil, fmt.Errorf("%w: access token required", ErrInvalidJWT)
	}

	exp := time.Time{}
	if parsed.ExpiresAt != nil {
		exp = parsed.ExpiresAt.UTC()
	}
	return &AccessClaims{
		SubjectID:     parsed.Subject,
		WalletAddress: parsed.WalletAddress,
		Roles:         parsed.Roles,
		JTI:           parsed.ID,
		SessionID:     parsed.SessionID,
		ExpiresAt:     exp,
	}, nil
}

func (s *JWTSigner) lookupPublicKeyLocked(kid string) *rsa.PublicKey {
	if s.active.KeyID == kid {
		return &s.active.PrivateKey.PublicKey
	}
	for _, entry := range s.previous {
		if entry.KeyID == kid {
			return &entry.PrivateKey.PublicKey
		}
	}
	return nil
}

// JWKSJSON 导出包含 active 与 previous 全部公钥的标准 RFC 7517 JWKS JSON。
func (s *JWTSigner) JWKSJSON() (string, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.cleared {
		return "", ErrSignerCleared
	}

	entries := make([]RSAKeyEntry, 0, 1+len(s.previous))
	entries = append(entries, s.active)
	entries = append(entries, s.previous...)

	keys := make([]jwkKey, 0, len(entries))
	for _, entry := range entries {
		pub := &entry.PrivateKey.PublicKey
		eBytes := big.NewInt(int64(pub.E)).Bytes()
		keys = append(keys, jwkKey{
			Kty: "RSA",
			Use: "sig",
			Alg: "RS256",
			Kid: entry.KeyID,
			N:   base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
			E:   base64.RawURLEncoding.EncodeToString(eBytes),
		})
	}
	raw, err := json.Marshal(jwkDocument{Keys: keys})
	if err != nil {
		return "", fmt.Errorf("marshal jwks json: %w", err)
	}
	return string(raw), nil
}

// Clear 擦除内存中持有的 RS256 私钥参数。
func (s *JWTSigner) Clear() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cleared {
		return
	}
	zeroRSAPrivateKey(s.active.PrivateKey)
	for _, entry := range s.previous {
		zeroRSAPrivateKey(entry.PrivateKey)
	}
	s.cleared = true
}

func zeroRSAPrivateKey(key *rsa.PrivateKey) {
	if key == nil {
		return
	}
	if key.D != nil {
		clear(key.D.Bits())
		key.D.SetInt64(0)
	}
	for _, p := range key.Primes {
		if p != nil {
			clear(p.Bits())
			p.SetInt64(0)
		}
	}
	if key.Precomputed.Dp != nil {
		clear(key.Precomputed.Dp.Bits())
		key.Precomputed.Dp.SetInt64(0)
	}
	if key.Precomputed.Dq != nil {
		clear(key.Precomputed.Dq.Bits())
		key.Precomputed.Dq.SetInt64(0)
	}
	if key.Precomputed.Qinv != nil {
		clear(key.Precomputed.Qinv.Bits())
		key.Precomputed.Qinv.SetInt64(0)
	}
}

// SiweMessage 表示规范化的 EIP-4361 SIWE 登录消息。
type SiweMessage struct {
	Domain         string
	Address        string
	Statement      string
	URI            string
	Version        string
	ChainID        uint64
	Nonce          string
	IssuedAt       time.Time
	ExpirationTime time.Time
}

// FormatSiweMessage 构造标准 EIP-4361 文本。
func FormatSiweMessage(msg SiweMessage) (string, error) {
	domain := strings.TrimSpace(msg.Domain)
	addr := strings.TrimSpace(msg.Address)
	uri := strings.TrimSpace(msg.URI)
	nonce := strings.TrimSpace(msg.Nonce)
	version := strings.TrimSpace(msg.Version)
	if version == "" {
		version = DefaultSiweVersion
	}
	statement := strings.TrimSpace(msg.Statement)
	if statement == "" {
		statement = DefaultSiweStatement
	}
	if domain == "" || !IsValidEthAddress(addr) || uri == "" || nonce == "" || msg.ChainID == 0 {
		return "", ErrInvalidSiweMessage
	}
	if _, err := url.ParseRequestURI(uri); err != nil {
		return "", fmt.Errorf("%w: invalid uri", ErrInvalidSiweMessage)
	}
	if msg.IssuedAt.IsZero() || msg.ExpirationTime.IsZero() || !msg.ExpirationTime.After(msg.IssuedAt) {
		return "", fmt.Errorf("%w: invalid issued_at/expiration_time", ErrInvalidSiweMessage)
	}

	var b strings.Builder
	b.WriteString(domain)
	b.WriteString(" wants you to sign in with your Ethereum account:\n")
	b.WriteString(addr)
	b.WriteString("\n\n")
	b.WriteString(statement)
	b.WriteString("\n\n")
	b.WriteString("URI: ")
	b.WriteString(uri)
	b.WriteByte('\n')
	b.WriteString("Version: ")
	b.WriteString(version)
	b.WriteByte('\n')
	b.WriteString("Chain ID: ")
	b.WriteString(strconv.FormatUint(msg.ChainID, 10))
	b.WriteByte('\n')
	b.WriteString("Nonce: ")
	b.WriteString(nonce)
	b.WriteByte('\n')
	b.WriteString("Issued At: ")
	b.WriteString(msg.IssuedAt.UTC().Format(time.RFC3339))
	b.WriteByte('\n')
	b.WriteString("Expiration Time: ")
	b.WriteString(msg.ExpirationTime.UTC().Format(time.RFC3339))
	return b.String(), nil
}

// ParseSiweMessage 解析并校验 EIP-4361 文本字段。
func ParseSiweMessage(raw string) (SiweMessage, error) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	if len(lines) < 8 {
		return SiweMessage{}, fmt.Errorf("%w: too few lines", ErrInvalidSiweMessage)
	}

	const suffix = " wants you to sign in with your Ethereum account:"
	if !strings.HasSuffix(lines[0], suffix) {
		return SiweMessage{}, fmt.Errorf("%w: invalid header line", ErrInvalidSiweMessage)
	}
	domain := strings.TrimSpace(strings.TrimSuffix(lines[0], suffix))
	addr := strings.TrimSpace(lines[1])
	if domain == "" || !IsValidEthAddress(addr) {
		return SiweMessage{}, fmt.Errorf("%w: invalid domain or address", ErrInvalidSiweMessage)
	}

	msg := SiweMessage{
		Domain:  domain,
		Address: strings.ToLower(addr),
	}

	idx := 2
	if idx < len(lines) && lines[idx] == "" {
		idx++
	}
	// 可选 statement 段（到首个 "URI: " 之前）。
	var stmtLines []string
	for idx < len(lines) && !strings.HasPrefix(lines[idx], "URI: ") {
		if lines[idx] != "" {
			stmtLines = append(stmtLines, lines[idx])
		}
		idx++
	}
	msg.Statement = strings.Join(stmtLines, "\n")

	for ; idx < len(lines); idx++ {
		line := strings.TrimSpace(lines[idx])
		if line == "" {
			continue
		}
		switch {
		case strings.HasPrefix(line, "URI: "):
			msg.URI = strings.TrimSpace(strings.TrimPrefix(line, "URI: "))
		case strings.HasPrefix(line, "Version: "):
			msg.Version = strings.TrimSpace(strings.TrimPrefix(line, "Version: "))
		case strings.HasPrefix(line, "Chain ID: "):
			cid, err := strconv.ParseUint(strings.TrimSpace(strings.TrimPrefix(line, "Chain ID: ")), 10, 64)
			if err != nil || cid == 0 {
				return SiweMessage{}, fmt.Errorf("%w: invalid chain id", ErrInvalidSiweMessage)
			}
			msg.ChainID = cid
		case strings.HasPrefix(line, "Nonce: "):
			msg.Nonce = strings.TrimSpace(strings.TrimPrefix(line, "Nonce: "))
		case strings.HasPrefix(line, "Issued At: "):
			t, err := time.Parse(time.RFC3339, strings.TrimSpace(strings.TrimPrefix(line, "Issued At: ")))
			if err != nil {
				return SiweMessage{}, fmt.Errorf("%w: invalid issued at", ErrInvalidSiweMessage)
			}
			msg.IssuedAt = t.UTC()
		case strings.HasPrefix(line, "Expiration Time: "):
			t, err := time.Parse(time.RFC3339, strings.TrimSpace(strings.TrimPrefix(line, "Expiration Time: ")))
			if err != nil {
				return SiweMessage{}, fmt.Errorf("%w: invalid expiration time", ErrInvalidSiweMessage)
			}
			msg.ExpirationTime = t.UTC()
		}
	}

	if msg.URI == "" || msg.Version != DefaultSiweVersion || msg.ChainID == 0 || msg.Nonce == "" || msg.IssuedAt.IsZero() {
		return SiweMessage{}, fmt.Errorf("%w: missing required fields", ErrInvalidSiweMessage)
	}
	if _, err := url.ParseRequestURI(msg.URI); err != nil {
		return SiweMessage{}, fmt.Errorf("%w: invalid uri", ErrInvalidSiweMessage)
	}
	return msg, nil
}

// IsValidEthAddress 校验 0x + 40 位十六进制地址。
func IsValidEthAddress(addr string) bool {
	if len(addr) != EthAddressHexLen || (!strings.HasPrefix(addr, "0x") && !strings.HasPrefix(addr, "0X")) {
		return false
	}
	_, err := hex.DecodeString(addr[2:])
	return err == nil
}

// EthereumPersonalMessageHash 计算 EIP-191 personal_sign 哈希：Keccak256("\x19Ethereum Signed Message:\n" + len + msg)。
func EthereumPersonalMessageHash(message string) [32]byte {
	prefix := "\x19Ethereum Signed Message:\n" + strconv.Itoa(len(message))
	h := sha3.NewLegacyKeccak256()
	// sha3.Hash.Write 按文档永不返回错误。
	_, _ = h.Write([]byte(prefix)) //nolint:errcheck // LegacyKeccak256 Write 永不返回错误
	_, _ = h.Write([]byte(message))
	var digest [32]byte
	h.Sum(digest[:0])
	return digest
}

// DeriveEthereumAddress 从 secp256k1 公钥推导小写 0x 以太坊地址。
func DeriveEthereumAddress(pub *secp256k1.PublicKey) string {
	uncompressed := pub.SerializeUncompressed()
	h := sha3.NewLegacyKeccak256()
	_, _ = h.Write(uncompressed[1:])
	var sum [32]byte
	h.Sum(sum[:0])
	return "0x" + hex.EncodeToString(sum[12:])
}

// VerifyPersonalSign 对 EIP-191 personal_sign 签名执行 secp256k1 公钥恢复并比对目标地址。
func VerifyPersonalSign(message, signatureHex, expectedAddress string) error {
	if !IsValidEthAddress(expectedAddress) {
		return fmt.Errorf("%w: invalid expected address", ErrInvalidSignature)
	}
	cleanHex := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(signatureHex), "0x"), "0X")
	sigBytes, err := hex.DecodeString(cleanHex)
	if err != nil || len(sigBytes) != CompactSignatureLen {
		return fmt.Errorf("%w: expected 65-byte hex signature", ErrInvalidSignature)
	}

	// 以太坊签名格式为 r(32) || s(32) || v(1)，其中 v 为 27/28（或 0/1）。
	v := sigBytes[64]
	if v == 0 || v == 1 {
		v += 27
	}
	if v != 27 && v != 28 {
		return fmt.Errorf("%w: invalid recovery id %d", ErrInvalidSignature, sigBytes[64])
	}

	// decred secp256k1 ecdsa.RecoverCompact 要求格式为 header(27+recID) || r(32) || s(32)。
	compact := make([]byte, CompactSignatureLen)
	compact[0] = v
	copy(compact[1:65], sigBytes[:64])

	digest := EthereumPersonalMessageHash(message)
	pub, _, err := ecdsa.RecoverCompact(compact, digest[:])
	if err != nil {
		return fmt.Errorf("%w: recover public key: %s", ErrInvalidSignature, err.Error())
	}

	recovered := DeriveEthereumAddress(pub)
	if !strings.EqualFold(recovered, strings.TrimSpace(expectedAddress)) {
		return ErrAddressMismatch
	}
	return nil
}

// SignPersonalMessage 使用 secp256k1 私钥生成标准以太坊 0x + r||s||v 签名。
func SignPersonalMessage(priv *secp256k1.PrivateKey, message string) (string, error) {
	if priv == nil {
		return "", errors.New("private key is required")
	}
	digest := EthereumPersonalMessageHash(message)
	compact := ecdsa.SignCompact(priv, digest[:], false)
	if len(compact) != CompactSignatureLen {
		return "", errors.New("unexpected compact signature length")
	}
	ethSig := make([]byte, CompactSignatureLen)
	copy(ethSig[:64], compact[1:65])
	ethSig[64] = compact[0]
	return "0x" + hex.EncodeToString(ethSig), nil
}

// GenerateAgentKeyPair 使用 crypto/rand 生成新的 30d Hyperliquid API Agent secp256k1 密钥对。
// 返回小写 0x 地址与 "0x" + 64位私钥十六进制字节切片；调用方加密落库后必须 clear(privKeyHex)。
func GenerateAgentKeyPair() (string, []byte, error) {
	priv, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		return "", nil, fmt.Errorf("generate secp256k1 agent key: %w", err)
	}
	raw := priv.Serialize()
	defer clear(raw)
	addr := DeriveEthereumAddress(priv.PubKey())
	hexBuf := make([]byte, 2+hex.EncodedLen(len(raw)))
	hexBuf[0] = '0'
	hexBuf[1] = 'x'
	hex.Encode(hexBuf[2:], raw)
	priv.Zero()
	return addr, hexBuf, nil
}
