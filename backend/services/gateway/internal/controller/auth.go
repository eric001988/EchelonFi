package controller

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/services/gateway/internal/controller/streamcore"
	"github.com/golang-jwt/jwt/v5"
)

const (
	defaultJWKSCacheTTL      = 5 * time.Minute
	defaultJWKSForceInterval = 5 * time.Second
	maxJWKSResponseBytes     = 256 * 1024
)

var (
	// ErrTokenMissing 表示缺少 Authorization Bearer 令牌。
	ErrTokenMissing = errors.New("token_missing")
	// ErrTokenInvalid 表示 JWT 签名或声明无效。
	ErrTokenInvalid = errors.New("token_invalid")
	// ErrTokenExpired 表示 JWT 已过期或尚未生效。
	ErrTokenExpired = errors.New("token_expired")
	// ErrTokenRevoked 表示 JWT 的 jti 已被吊销。
	ErrTokenRevoked = errors.New("token_revoked")
)

type claimsContextKey struct{}

// ClaimsFromContext 提取经 JWT 验签注入的主体信息。
func ClaimsFromContext(ctx context.Context) (streamcore.AuthClaims, bool) {
	if ctx == nil {
		return streamcore.AuthClaims{}, false
	}
	claims, ok := ctx.Value(claimsContextKey{}).(streamcore.AuthClaims)
	return claims, ok && claims.SubjectID != ""
}

// WithClaims 将已验签的主体信息注入上下文。
func WithClaims(ctx context.Context, claims streamcore.AuthClaims) context.Context {
	return context.WithValue(ctx, claimsContextKey{}, claims)
}

// TokenRevocationChecker 查询 jti 是否已被写入吊销列表。
type TokenRevocationChecker interface {
	IsTokenRevoked(ctx context.Context, jti string) (bool, error)
}

// TokenRevoker 写入待吊销的 jti 与过期时间。
type TokenRevoker interface {
	RevokeToken(ctx context.Context, jti string, expiresAt time.Time) error
}

// MemoryRevocationStore 提供进程内线程安全、自动过期清理的 jti 吊销表。
type MemoryRevocationStore struct {
	mu      sync.RWMutex
	entries map[string]time.Time
	now     func() time.Time
}

// NewMemoryRevocationStore 创建进程内 jti 吊销表。
func NewMemoryRevocationStore(now func() time.Time) *MemoryRevocationStore {
	if now == nil {
		now = time.Now
	}
	return &MemoryRevocationStore{
		entries: make(map[string]time.Time),
		now:     now,
	}
}

// RevokeToken 记录已注销的 jti，直至其自然过期。
func (m *MemoryRevocationStore) RevokeToken(_ context.Context, jti string, expiresAt time.Time) error {
	trimmed := strings.TrimSpace(jti)
	if trimmed == "" {
		return nil
	}
	now := m.now().UTC()
	exp := expiresAt.UTC()
	if exp.IsZero() || !exp.After(now) {
		exp = now.Add(15 * time.Minute)
	}
	m.mu.Lock()
	for k, v := range m.entries {
		if !v.After(now) {
			delete(m.entries, k)
		}
	}
	m.entries[trimmed] = exp
	m.mu.Unlock()
	return nil
}

// IsTokenRevoked 查询 jti 是否处于吊销期内。
func (m *MemoryRevocationStore) IsTokenRevoked(_ context.Context, jti string) (bool, error) {
	trimmed := strings.TrimSpace(jti)
	if trimmed == "" {
		return false, nil
	}
	now := m.now().UTC()
	m.mu.RLock()
	exp, ok := m.entries[trimmed]
	m.mu.RUnlock()
	if !ok {
		return false, nil
	}
	return exp.After(now), nil
}

// JWKSDocument 表示标准 RS256 JWKS JSON 文档。
type JWKSDocument struct {
	Keys []JWKEntry `json:"keys"`
}

// JWKEntry 表示单个 RS256 公钥条目。
type JWKEntry struct {
	Kty string `json:"kty"`
	Use string `json:"use,omitempty"`
	Alg string `json:"alg,omitempty"`
	Kid string `json:"kid"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// JWKSFetcher 从 account-vault（RPC GetJwks 或 HTTP /.well-known/jwks.json）拉取 JWKS JSON。
type JWKSFetcher func(ctx context.Context) ([]byte, error)

// VaultRPCJWKSFetcher 构造经 HMAC 内部 RPC GetJwks 拉取公钥集的 fetcher。
func VaultRPCJWKSFetcher(client internalpbconnect.VaultInternalServiceClient) JWKSFetcher {
	return func(ctx context.Context) ([]byte, error) {
		resp, err := client.GetJwks(ctx, connect.NewRequest(&internalpb.GetJwksRequest{}))
		if err != nil {
			return nil, fmt.Errorf("vault GetJwks rpc: %w", err)
		}
		return []byte(resp.Msg.GetJwksJson()), nil
	}
}

// HTTPJWKSFetcher 构造通过 HTTP GET /.well-known/jwks.json 拉取公钥集的 fetcher。
func HTTPJWKSFetcher(url string, client *http.Client) JWKSFetcher {
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	return func(ctx context.Context) ([]byte, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, fmt.Errorf("build jwks http request: %w", err)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, fmt.Errorf("fetch jwks http: %w", err)
		}
		defer func() {
			if closeErr := resp.Body.Close(); closeErr != nil {
				return
			}
		}()
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("fetch jwks http unexpected status %d", resp.StatusCode)
		}
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxJWKSResponseBytes))
		if err != nil {
			return nil, fmt.Errorf("read jwks response: %w", err)
		}
		return data, nil
	}
}

// JWTVerifierConfig 配置本地 JWKS RS256 验签器。
type JWTVerifierConfig struct {
	Issuer        string
	Audience      string
	CacheTTL      time.Duration
	ForceInterval time.Duration
	Fetcher       JWKSFetcher
	Revocations   TokenRevocationChecker
	Now           func() time.Time
}

// JWTVerifier 提供本地 JWKS 缓存（支持双 kid 轮换与未知 kid 限频强刷）与 RS256 验签。
type JWTVerifier struct {
	cfg JWTVerifierConfig

	mu          sync.RWMutex
	keys        map[string]*rsa.PublicKey
	rawJWKS     []byte
	expiresAt   time.Time
	lastRefresh time.Time
}

// NewJWTVerifier 创建本地 JWKS 验签器。
func NewJWTVerifier(cfg JWTVerifierConfig) *JWTVerifier {
	if cfg.CacheTTL <= 0 {
		cfg.CacheTTL = defaultJWKSCacheTTL
	}
	if cfg.ForceInterval <= 0 {
		cfg.ForceInterval = defaultJWKSForceInterval
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &JWTVerifier{
		cfg:  cfg,
		keys: make(map[string]*rsa.PublicKey),
	}
}

// LoadStaticJWKS 预加载静态 JWKS JSON（供测试或启动预热）。
func (v *JWTVerifier) LoadStaticJWKS(raw []byte) error {
	keys, err := parseJWKS(raw)
	if err != nil {
		return err
	}
	now := v.cfg.Now().UTC()
	v.mu.Lock()
	v.keys = keys
	v.rawJWKS = append([]byte(nil), raw...)
	v.lastRefresh = now
	v.expiresAt = now.Add(v.cfg.CacheTTL)
	v.mu.Unlock()
	return nil
}

// GetJWKSJSON 返回缓存的 JWKS JSON（必要时自动刷新），供 GET /.well-known/jwks.json 使用。
func (v *JWTVerifier) GetJWKSJSON(ctx context.Context) ([]byte, error) {
	now := v.cfg.Now().UTC()
	v.mu.RLock()
	cached := append([]byte(nil), v.rawJWKS...)
	fresh := len(cached) > 0 && now.Before(v.expiresAt)
	v.mu.RUnlock()
	if fresh {
		return cached, nil
	}
	if v.cfg.Fetcher == nil {
		if len(cached) > 0 {
			return cached, nil
		}
		return nil, ErrDependencyUnavailable
	}
	if err := v.refresh(ctx, false); err != nil {
		if len(cached) > 0 {
			return cached, nil
		}
		return nil, err
	}
	v.mu.RLock()
	out := append([]byte(nil), v.rawJWKS...)
	v.mu.RUnlock()
	return out, nil
}

type accessTokenClaims struct {
	WalletAddress string   `json:"wallet_address,omitempty"`
	Roles         []string `json:"roles,omitempty"`
	SessionID     string   `json:"sid,omitempty"`
	TokenType     string   `json:"token_type,omitempty"`
	jwt.RegisteredClaims
}

// VerifyWithType 校验 JWT 并返回解析后的令牌类型（若为 access_token 则可用于区分 refresh_token）。
func (v *JWTVerifier) VerifyWithType(ctx context.Context, rawToken string) (streamcore.AuthClaims, string, error) {
	tokenStr := strings.TrimSpace(rawToken)
	if tokenStr == "" {
		return streamcore.AuthClaims{}, "", ErrTokenMissing
	}

	var parsedClaims accessTokenClaims
	parserOpts := []jwt.ParserOption{
		jwt.WithValidMethods([]string{jwt.SigningMethodRS256.Alg()}),
		jwt.WithTimeFunc(v.cfg.Now),
		jwt.WithExpirationRequired(),
	}
	if v.cfg.Issuer != "" {
		parserOpts = append(parserOpts, jwt.WithIssuer(v.cfg.Issuer))
	}
	if v.cfg.Audience != "" {
		parserOpts = append(parserOpts, jwt.WithAudience(v.cfg.Audience))
	}

	token, err := jwt.ParseWithClaims(tokenStr, &parsedClaims, func(t *jwt.Token) (any, error) {
		kid, ok := t.Header["kid"].(string)
		if !ok {
			return nil, fmt.Errorf("%w: missing kid header", ErrTokenInvalid)
		}
		key, lookupErr := v.resolveKey(ctx, kid)
		if lookupErr != nil {
			return nil, lookupErr
		}
		return key, nil
	}, parserOpts...)
	if err != nil {
		if errors.Is(err, jwt.ErrTokenExpired) || errors.Is(err, jwt.ErrTokenNotValidYet) {
			return streamcore.AuthClaims{}, "", ErrTokenExpired
		}
		return streamcore.AuthClaims{}, "", fmt.Errorf("%w: %s", ErrTokenInvalid, err.Error())
	}
	if !token.Valid || strings.TrimSpace(parsedClaims.Subject) == "" {
		return streamcore.AuthClaims{}, "", ErrTokenInvalid
	}

	if v.cfg.Revocations != nil {
		if parsedClaims.ID != "" {
			revoked, revErr := v.cfg.Revocations.IsTokenRevoked(ctx, parsedClaims.ID)
			if revErr != nil {
				return streamcore.AuthClaims{}, "", fmt.Errorf("check token revocation: %w", revErr)
			}
			if revoked {
				return streamcore.AuthClaims{}, "", ErrTokenRevoked
			}
		}
		if parsedClaims.SessionID != "" {
			revoked, revErr := v.cfg.Revocations.IsTokenRevoked(ctx, "sid:"+parsedClaims.SessionID)
			if revErr != nil {
				return streamcore.AuthClaims{}, "", fmt.Errorf("check session revocation: %w", revErr)
			}
			if revoked {
				return streamcore.AuthClaims{}, "", ErrTokenRevoked
			}
		}
	}

	var exp time.Time
	if parsedClaims.ExpiresAt != nil {
		exp = parsedClaims.ExpiresAt.UTC()
	}
	roles := parsedClaims.Roles
	if len(roles) == 0 {
		roles = []string{"user"}
	}
	return streamcore.AuthClaims{
		SubjectID:     parsedClaims.Subject,
		WalletAddress: parsedClaims.WalletAddress,
		Roles:         roles,
		SessionID:     parsedClaims.SessionID,
		JTI:           parsedClaims.ID,
		ExpiresAt:     exp,
	}, strings.ToLower(strings.TrimSpace(parsedClaims.TokenType)), nil
}

// Verify 校验 RS256 Access JWT（签名、kid、iss、aud、exp、nbf、token_type=access 及吊销状态）。
func (v *JWTVerifier) Verify(ctx context.Context, rawToken string) (streamcore.AuthClaims, error) {
	claims, tokenType, err := v.VerifyWithType(ctx, rawToken)
	if err != nil {
		return streamcore.AuthClaims{}, err
	}
	if tokenType != "access" {
		return streamcore.AuthClaims{}, fmt.Errorf("%w: access token required", ErrTokenInvalid)
	}
	return claims, nil
}

func (v *JWTVerifier) resolveKey(ctx context.Context, kid string) (*rsa.PublicKey, error) {
	now := v.cfg.Now().UTC()
	v.mu.RLock()
	key, exists := v.keys[kid]
	fresh := now.Before(v.expiresAt)
	hasAny := len(v.keys) > 0
	v.mu.RUnlock()

	if exists && fresh {
		return key, nil
	}
	if v.cfg.Fetcher == nil {
		if exists {
			return key, nil
		}
		return nil, fmt.Errorf("%w: unknown kid %q", ErrTokenInvalid, kid)
	}
	// 未知 kid 时允许按 ForceInterval 限频强刷以支撑零停机双 kid 轮换。
	if err := v.refresh(ctx, !exists && hasAny); err != nil {
		if exists {
			return key, nil
		}
		return nil, fmt.Errorf("refresh jwks: %w", err)
	}
	v.mu.RLock()
	key, exists = v.keys[kid]
	v.mu.RUnlock()
	if !exists {
		return nil, fmt.Errorf("%w: unknown kid %q", ErrTokenInvalid, kid)
	}
	return key, nil
}

func (v *JWTVerifier) refresh(ctx context.Context, force bool) error {
	now := v.cfg.Now().UTC()
	v.mu.Lock()
	if !force && len(v.keys) > 0 && now.Before(v.expiresAt) {
		v.mu.Unlock()
		return nil
	}
	if force && !v.lastRefresh.IsZero() && now.Sub(v.lastRefresh) < v.cfg.ForceInterval {
		v.mu.Unlock()
		return nil
	}
	v.lastRefresh = now
	v.mu.Unlock()

	raw, err := v.cfg.Fetcher(ctx)
	if err != nil {
		return err
	}
	keys, err := parseJWKS(raw)
	if err != nil {
		return err
	}
	v.mu.Lock()
	v.keys = keys
	v.rawJWKS = append([]byte(nil), raw...)
	v.expiresAt = v.cfg.Now().UTC().Add(v.cfg.CacheTTL)
	v.mu.Unlock()
	return nil
}

func parseJWKS(raw []byte) (map[string]*rsa.PublicKey, error) {
	var doc JWKSDocument
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("decode jwks json: %w", err)
	}
	keys := make(map[string]*rsa.PublicKey, len(doc.Keys))
	for _, entry := range doc.Keys {
		if entry.Kty != "RSA" || strings.TrimSpace(entry.Kid) == "" {
			continue
		}
		nBytes, err := base64.RawURLEncoding.DecodeString(entry.N)
		if err != nil {
			return nil, fmt.Errorf("decode jwk %q modulus: %w", entry.Kid, err)
		}
		eBytes, err := base64.RawURLEncoding.DecodeString(entry.E)
		if err != nil {
			return nil, fmt.Errorf("decode jwk %q exponent: %w", entry.Kid, err)
		}
		expVal := 0
		for _, b := range eBytes {
			expVal = (expVal << 8) | int(b)
		}
		if expVal < 3 {
			return nil, fmt.Errorf("invalid jwk %q exponent", entry.Kid)
		}
		keys[entry.Kid] = &rsa.PublicKey{
			N: new(big.Int).SetBytes(nBytes),
			E: expVal,
		}
	}
	if len(keys) == 0 {
		return nil, errors.New("jwks contains no valid rsa keys")
	}
	return keys, nil
}
