// Package privy 提供 Privy API 与 RFC 8785 JCS 规范化签名的零 internal 依赖契约。
package privy

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// DefaultBaseURL 为 Privy 官方固定 REST API 基址（已在零业务版本号白名单中允许）。
	DefaultBaseURL = "https://api.privy.io/v1"
	// DefaultTimeout 为 Privy REST 请求默认超时时间。
	DefaultTimeout = 15 * time.Second

	headerAppID          = "privy-app-id"
	headerAuthSignature  = "privy-authorization-signature"
	headerIdempotencyKey = "privy-idempotency-key"

	hlCopyPolicyName = "echelon-copy-hl-eip712-policy"
	hlZeroAddress    = "0x0000000000000000000000000000000000000000"
	privyPolicyVer   = "1.0"
)

var (
	// ErrNotConfigured 表示缺少 privy_app_id 或 privy_app_secret。
	ErrNotConfigured = errors.New("privy: app credentials not configured")
	// ErrInvalidKey 表示授权密钥不是合法的 P-256 ECDSA 密钥。
	ErrInvalidKey = errors.New("privy: invalid P-256 key")
	// ErrAPIError 表示 Privy API 返回了非 2xx HTTP 状态码。
	ErrAPIError = errors.New("privy: API request failed")
)

// Client 定义 Privy 托管钱包、策略与 EIP-712 签名的最小契约接口。
type Client interface {
	Ping(ctx context.Context) error
	CreateUser(ctx context.Context, req CreateUserRequest, idempotencyKey string) (User, error)
	GetUser(ctx context.Context, userID string) (User, error)
	GetUserByCustomAuthID(ctx context.Context, customUserID string) (User, error)
	CreateWallet(ctx context.Context, req CreateWalletRequest, idempotencyKey string) (Wallet, error)
	CreatePolicy(ctx context.Context, req CreatePolicyRequest, idempotencyKey string) (Policy, error)
	ListPolicies(ctx context.Context, limit int) (PolicyListResponse, error)
	SignTypedData(ctx context.Context, walletID string, typedData TypedData, idempotencyKey string) (SignTypedDataResponse, error)
}

// Config 定义 Privy HTTP 客户端配置。
type Config struct {
	AppID              string
	AppSecret          string
	BaseURL            string
	AuthorizationKey   *ecdsa.PrivateKey
	HTTPClient         *http.Client
	DefaultTimeoutSecs int
}

// AuthPayload 为 RFC 8785 JCS 规范化签名载荷（对齐 docs/design/02_gateway_vault_ops_spec.md §2.6）。
type AuthPayload struct {
	Method  string            `json:"method"`
	URL     string            `json:"url"`
	Body    map[string]any    `json:"body"`
	Headers map[string]string `json:"headers"`
}

// SignAuthorizationPayload 对 AuthPayload 执行 RFC 8785 JCS 规范化 -> SHA-256 -> P-256 ecdsa.SignASN1 -> Base64。
func SignAuthorizationPayload(privKey *ecdsa.PrivateKey, payload AuthPayload) (string, error) {
	if privKey == nil || privKey.Curve != elliptic.P256() {
		return "", fmt.Errorf("%w: private key must be P-256", ErrInvalidKey)
	}
	if payload.Body == nil {
		payload.Body = map[string]any{}
	}
	if payload.Headers == nil {
		payload.Headers = map[string]string{}
	}
	payload.Method = strings.ToUpper(strings.TrimSpace(payload.Method))

	canonical, err := MarshalJCS(payload)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(canonical)
	derSig, err := ecdsa.SignASN1(rand.Reader, privKey, digest[:])
	if err != nil {
		return "", fmt.Errorf("privy: sign authorization payload: %w", err)
	}
	return base64.StdEncoding.EncodeToString(derSig), nil
}

// VerifyAuthorizationPayload 验证 Base64 编码的 ASN.1 DER 授权签名。
func VerifyAuthorizationPayload(pubKey *ecdsa.PublicKey, payload AuthPayload, signatureB64 string) (bool, error) { // gitleaks:allow
	if pubKey == nil || pubKey.Curve != elliptic.P256() {
		return false, fmt.Errorf("%w: public key must be P-256", ErrInvalidKey)
	}
	if payload.Body == nil {
		payload.Body = map[string]any{}
	}
	if payload.Headers == nil {
		payload.Headers = map[string]string{}
	}
	payload.Method = strings.ToUpper(strings.TrimSpace(payload.Method))

	canonical, err := MarshalJCS(payload)
	if err != nil {
		return false, err
	}
	derSig, err := base64.StdEncoding.DecodeString(signatureB64)
	if err != nil {
		return false, fmt.Errorf("privy: decode authorization signature: %w", err)
	}
	digest := sha256.Sum256(canonical)
	return ecdsa.VerifyASN1(pubKey, digest[:], derSig), nil
}

// ParseP256PrivateKey 解析 PEM 或 Base64（兼容 "wallet-auth:" 前缀）格式的 PKCS#8 / SEC1 P-256 私钥。
func ParseP256PrivateKey(raw string) (*ecdsa.PrivateKey, error) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(raw), "wallet-auth:"))
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty private key", ErrInvalidKey)
	}

	var der []byte
	if strings.Contains(trimmed, "BEGIN ") {
		block, _ := pem.Decode([]byte(trimmed))
		if block == nil {
			return nil, fmt.Errorf("%w: failed to decode PEM block", ErrInvalidKey)
		}
		der = block.Bytes
	} else {
		decoded, err := base64.StdEncoding.DecodeString(trimmed)
		if err != nil {
			return nil, fmt.Errorf("%w: decode base64: %w", ErrInvalidKey, err)
		}
		der = decoded
	}

	if parsed, err := x509.ParsePKCS8PrivateKey(der); err == nil {
		ecKey, ok := parsed.(*ecdsa.PrivateKey)
		if !ok || ecKey.Curve != elliptic.P256() {
			return nil, fmt.Errorf("%w: PKCS#8 key is not P-256", ErrInvalidKey)
		}
		return ecKey, nil
	}
	ecKey, err := x509.ParseECPrivateKey(der)
	if err != nil {
		return nil, fmt.Errorf("%w: parse EC private key: %w", ErrInvalidKey, err)
	}
	if ecKey.Curve != elliptic.P256() {
		return nil, fmt.Errorf("%w: EC key is not P-256", ErrInvalidKey)
	}
	return ecKey, nil
}

// NewIdempotencyKey 使用 crypto/rand 生成符合 RFC 4122 的随机幂等键（UUID 格式）。
func NewIdempotencyKey() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("privy: generate idempotency key: %w", err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

// APIError 表示 Privy 服务端返回的非 2xx 错误详情（不含敏感凭据）。
type APIError struct {
	StatusCode int
	Body       string
}

// Error 实现 error 接口。
func (e *APIError) Error() string {
	return fmt.Sprintf("%s: status=%d body=%s", ErrAPIError.Error(), e.StatusCode, e.Body)
}

// Unwrap 支持 errors.Is(err, ErrAPIError)。
func (e *APIError) Unwrap() error {
	return ErrAPIError
}

// LinkedAccount 描述 Privy 用户关联账户。
type LinkedAccount struct {
	Type         string `json:"type"`
	CustomUserID string `json:"custom_user_id,omitempty"`
}

// CreateUserRequest 为创建用户请求体。
type CreateUserRequest struct {
	LinkedAccounts []LinkedAccount `json:"linked_accounts"`
}

// User 为 Privy 用户摘要。
type User struct {
	ID             string          `json:"id"`
	CreatedAt      int64           `json:"created_at,omitempty"`
	LinkedAccounts []LinkedAccount `json:"linked_accounts,omitempty"`
}

// WalletOwner 描述钱包所有者（user_id 或 public_key）。
type WalletOwner struct {
	UserID    string `json:"user_id,omitempty"`
	PublicKey string `json:"public_key,omitempty"`
}

// AdditionalSigner 描述钱包附加签名者（Key Quorum）。
type AdditionalSigner struct {
	SignerID string `json:"signer_id"`
}

// CreateWalletRequest 为创建嵌入式钱包请求体（严禁传 derivation 参数）。
type CreateWalletRequest struct {
	ChainType         string             `json:"chain_type"`
	Owner             WalletOwner        `json:"owner"`
	AdditionalSigners []AdditionalSigner `json:"additional_signers,omitempty"`
	PolicyIDs         []string           `json:"policy_ids,omitempty"`
	DisplayName       string             `json:"display_name,omitempty"`
}

// Wallet 为 Privy 钱包响应。
type Wallet struct {
	ID                string             `json:"id"`
	Address           string             `json:"address"`
	ChainType         string             `json:"chain_type"`
	DisplayName       string             `json:"display_name,omitempty"`
	AdditionalSigners []AdditionalSigner `json:"additional_signers,omitempty"`
	PolicyIDs         []string           `json:"policy_ids,omitempty"`
}

// TypedDataField 描述 EIP-712 字段定义。
type TypedDataField struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// TypedDataDomain 描述 EIP-712 域参数。
type TypedDataDomain struct {
	Name              string `json:"name"`
	Version           string `json:"version"`
	ChainID           uint64 `json:"chainId"`
	VerifyingContract string `json:"verifyingContract"`
}

// TypedData 描述 Privy eth_signTypedData_v4 请求的 typed_data 结构。
type TypedData struct {
	Domain      TypedDataDomain             `json:"domain"`
	PrimaryType string                      `json:"primary_type"`
	Types       map[string][]TypedDataField `json:"types"`
	Message     map[string]any              `json:"message"`
}

// PolicyTypedData 描述策略规则中的 EIP-712 匹配模板。
type PolicyTypedData struct {
	PrimaryType string                      `json:"primary_type"`
	Types       map[string][]TypedDataField `json:"types"`
}

// PolicyCondition 描述策略规则匹配条件。
type PolicyCondition struct {
	FieldSource string           `json:"field_source"`
	Field       string           `json:"field"`
	Operator    string           `json:"operator"`
	Value       any              `json:"value"`
	TypedData   *PolicyTypedData `json:"typed_data,omitempty"`
}

// PolicyRule 描述单条策略规则。
type PolicyRule struct {
	Name       string            `json:"name"`
	Method     string            `json:"method"`
	Action     string            `json:"action"`
	Conditions []PolicyCondition `json:"conditions"`
}

// PolicyOwner 描述策略所有者公钥。
type PolicyOwner struct {
	PublicKey string `json:"public_key"`
}

// CreatePolicyRequest 为创建 Privy 钱包策略请求体。
type CreatePolicyRequest struct {
	Version   string       `json:"version"`
	Name      string       `json:"name"`
	ChainType string       `json:"chain_type"`
	Owner     *PolicyOwner `json:"owner,omitempty"`
	Rules     []PolicyRule `json:"rules"`
}

// Policy 为 Privy 策略对象。
type Policy struct {
	ID        string       `json:"id"`
	Name      string       `json:"name"`
	ChainType string       `json:"chain_type"`
	Rules     []PolicyRule `json:"rules,omitempty"`
}

// PolicyListResponse 为 Privy 策略列表响应。
type PolicyListResponse struct {
	Data       []Policy `json:"data"`
	NextCursor string   `json:"next_cursor,omitempty"`
}

// SignTypedDataResponse 为 eth_signTypedData_v4 RPC 响应。
type SignTypedDataResponse struct {
	Method string `json:"method"`
	Data   struct {
		Signature string `json:"signature"`
		Encoding  string `json:"encoding,omitempty"`
	} `json:"data"`
}

// BuildHyperliquidCopyPolicy 构造对齐 0.0.1 生产规范的 Hyperliquid 跟单托管策略：
// 显式 DENY Withdraw，仅 ALLOW ApproveAgent / ApproveBuilderFee / SendAsset。
func BuildHyperliquidCopyPolicy(ownerPublicKey string) CreatePolicyRequest {
	domainType := []TypedDataField{
		{Name: "name", Type: "string"},
		{Name: "version", Type: "string"},
		{Name: "chainId", Type: "uint256"},
		{Name: "verifyingContract", Type: "address"},
	}
	withdrawType := []TypedDataField{
		{Name: "hyperliquidChain", Type: "string"},
		{Name: "destination", Type: "string"},
		{Name: "amount", Type: "string"},
		{Name: "time", Type: "uint64"},
	}
	approveAgentType := []TypedDataField{
		{Name: "hyperliquidChain", Type: "string"},
		{Name: "agentAddress", Type: "address"},
		{Name: "agentName", Type: "string"},
		{Name: "nonce", Type: "uint64"},
	}
	approveBuilderFeeType := []TypedDataField{
		{Name: "hyperliquidChain", Type: "string"},
		{Name: "maxFeeRate", Type: "string"},
		{Name: "builder", Type: "address"},
		{Name: "nonce", Type: "uint64"},
	}
	sendAssetType := []TypedDataField{
		{Name: "hyperliquidChain", Type: "string"},
		{Name: "destination", Type: "string"},
		{Name: "sourceDex", Type: "string"},
		{Name: "destinationDex", Type: "string"},
		{Name: "token", Type: "string"},
		{Name: "amount", Type: "string"},
		{Name: "fromSubAccount", Type: "string"},
		{Name: "nonce", Type: "uint64"},
	}

	var owner *PolicyOwner
	if strings.TrimSpace(ownerPublicKey) != "" {
		owner = &PolicyOwner{PublicKey: strings.TrimSpace(ownerPublicKey)}
	}

	allowRule := func(name, primaryType string, fields []TypedDataField) PolicyRule {
		return PolicyRule{
			Name:   name,
			Method: "eth_signTypedData_v4",
			Action: "ALLOW",
			Conditions: []PolicyCondition{
				{
					FieldSource: "ethereum_typed_data_domain",
					Field:       "verifyingContract",
					Operator:    "eq",
					Value:       hlZeroAddress,
				},
				{
					FieldSource: "ethereum_typed_data_message",
					Field:       "hyperliquidChain",
					Operator:    "in",
					Value:       []string{"Testnet", "Mainnet"},
					TypedData: &PolicyTypedData{
						PrimaryType: primaryType,
						Types: map[string][]TypedDataField{
							"EIP712Domain": domainType,
							primaryType:    fields,
						},
					},
				},
			},
		}
	}

	return CreatePolicyRequest{
		Version:   privyPolicyVer,
		Name:      hlCopyPolicyName,
		ChainType: "ethereum",
		Owner:     owner,
		Rules: []PolicyRule{
			{
				Name:   "Deny HL Withdraw",
				Method: "eth_signTypedData_v4",
				Action: "DENY",
				Conditions: []PolicyCondition{
					{
						FieldSource: "ethereum_typed_data_message",
						Field:       "hyperliquidChain",
						Operator:    "in",
						Value:       []string{"Testnet", "Mainnet"},
						TypedData: &PolicyTypedData{
							PrimaryType: "HyperliquidTransaction:Withdraw",
							Types: map[string][]TypedDataField{
								"EIP712Domain":                    domainType,
								"HyperliquidTransaction:Withdraw": withdrawType,
							},
						},
					},
				},
			},
			allowRule("Allow HL ApproveAgent", "HyperliquidTransaction:ApproveAgent", approveAgentType),
			allowRule("Allow HL ApproveBuilderFee", "HyperliquidTransaction:ApproveBuilderFee", approveBuilderFeeType),
			allowRule("Allow HL SendAsset", "HyperliquidTransaction:SendAsset", sendAssetType),
		},
	}
}

// HTTPClient 为基于标准库 net/http 的 Privy REST 客户端实现。
type HTTPClient struct {
	appID      string
	appSecret  string
	baseURL    string
	authKey    *ecdsa.PrivateKey
	httpClient *http.Client
	basicAuth  string
}

// NewHTTPClient 创建 Privy REST 客户端（兼容 Basic Auth 与 P-256 Authorization Signature）。
func NewHTTPClient(cfg Config) (*HTTPClient, error) {
	appID := strings.TrimSpace(cfg.AppID)
	appSecret := strings.TrimSpace(cfg.AppSecret)
	if appID == "" || appSecret == "" {
		return nil, ErrNotConfigured
	}
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	if cfg.AuthorizationKey != nil && cfg.AuthorizationKey.Curve != elliptic.P256() {
		return nil, fmt.Errorf("%w: authorization key must be P-256", ErrInvalidKey)
	}
	hc := cfg.HTTPClient
	if hc == nil {
		timeout := DefaultTimeout
		if cfg.DefaultTimeoutSecs > 0 {
			timeout = time.Duration(cfg.DefaultTimeoutSecs) * time.Second
		}
		hc = &http.Client{Timeout: timeout}
	}
	creds := base64.StdEncoding.EncodeToString([]byte(appID + ":" + appSecret))
	return &HTTPClient{
		appID:      appID,
		appSecret:  appSecret,
		baseURL:    baseURL,
		authKey:    cfg.AuthorizationKey,
		httpClient: hc,
		basicAuth:  "Basic " + creds,
	}, nil
}

// Ping 通过只读查询策略列表（limit=1）验证 Privy API 连通性与 App ID/Secret 鉴权。
func (c *HTTPClient) Ping(ctx context.Context) error {
	_, err := c.ListPolicies(ctx, 1)
	return err
}

// CreateUser 创建 Privy 用户。
func (c *HTTPClient) CreateUser(ctx context.Context, req CreateUserRequest, idempotencyKey string) (User, error) {
	var out User
	if err := c.doJSON(ctx, http.MethodPost, "/users", req, idempotencyKey, true, &out); err != nil {
		return User{}, err
	}
	return out, nil
}

// GetUser 按 Privy User ID 查询用户。
func (c *HTTPClient) GetUser(ctx context.Context, userID string) (User, error) {
	var out User
	if err := c.doJSON(ctx, http.MethodGet, "/users/"+url.PathEscape(userID), nil, "", false, &out); err != nil {
		return User{}, err
	}
	return out, nil
}

// GetUserByCustomAuthID 按自定义认证 ID 查询 Privy 用户。
func (c *HTTPClient) GetUserByCustomAuthID(ctx context.Context, customUserID string) (User, error) {
	var out User
	path := "/users/custom_auth/id?custom_user_id=" + url.QueryEscape(customUserID)
	if err := c.doJSON(ctx, http.MethodGet, path, nil, "", false, &out); err != nil {
		return User{}, err
	}
	return out, nil
}

// CreateWallet 创建嵌入式钱包（强带幂等键与可选授权签名）。
func (c *HTTPClient) CreateWallet(ctx context.Context, req CreateWalletRequest, idempotencyKey string) (Wallet, error) {
	var out Wallet
	if err := c.doJSON(ctx, http.MethodPost, "/wallets", req, idempotencyKey, true, &out); err != nil {
		return Wallet{}, err
	}
	return out, nil
}

// CreatePolicy 创建钱包安全策略（强带幂等键与授权签名）。
func (c *HTTPClient) CreatePolicy(ctx context.Context, req CreatePolicyRequest, idempotencyKey string) (Policy, error) {
	var out Policy
	if err := c.doJSON(ctx, http.MethodPost, "/policies", req, idempotencyKey, true, &out); err != nil {
		return Policy{}, err
	}
	return out, nil
}

// ListPolicies 分页列出当前 App 下的策略。
func (c *HTTPClient) ListPolicies(ctx context.Context, limit int) (PolicyListResponse, error) {
	path := "/policies"
	if limit > 0 {
		path = fmt.Sprintf("/policies?limit=%d", limit)
	}
	var out PolicyListResponse
	if err := c.doJSON(ctx, http.MethodGet, path, nil, "", false, &out); err != nil {
		return PolicyListResponse{}, err
	}
	return out, nil
}

// SignTypedData 调用 Privy 钱包 RPC 执行 EIP-712 eth_signTypedData_v4 签名。
func (c *HTTPClient) SignTypedData(
	ctx context.Context,
	walletID string,
	typedData TypedData,
	idempotencyKey string,
) (SignTypedDataResponse, error) {
	body := map[string]any{
		"method": "eth_signTypedData_v4",
		"params": map[string]any{
			"typed_data": typedData,
		},
	}
	var out SignTypedDataResponse
	path := "/wallets/" + url.PathEscape(walletID) + "/rpc"
	if err := c.doJSON(ctx, http.MethodPost, path, body, idempotencyKey, true, &out); err != nil {
		return SignTypedDataResponse{}, err
	}
	return out, nil
}

func (c *HTTPClient) doJSON(
	ctx context.Context,
	method string,
	path string,
	reqBody any,
	idempotencyKey string,
	requireIdempotency bool,
	out any,
) (retErr error) {
	fullURL := c.baseURL + path

	var rawBody []byte
	var bodyReader io.Reader
	var payloadBody map[string]any

	if reqBody != nil {
		encoded, err := json.Marshal(reqBody)
		if err != nil {
			return fmt.Errorf("privy: marshal request body: %w", err)
		}
		rawBody = encoded
		bodyReader = bytes.NewReader(rawBody)
		if err := json.Unmarshal(rawBody, &payloadBody); err != nil {
			return fmt.Errorf("privy: decode request body map: %w", err)
		}
	} else {
		payloadBody = map[string]any{}
	}

	idemKey := strings.TrimSpace(idempotencyKey)
	if requireIdempotency && idemKey == "" {
		generated, err := NewIdempotencyKey()
		if err != nil {
			return err
		}
		idemKey = generated
	}

	req, err := http.NewRequestWithContext(ctx, method, fullURL, bodyReader)
	if err != nil {
		return fmt.Errorf("privy: build http request: %w", err)
	}
	req.Header.Set("Authorization", c.basicAuth)
	req.Header.Set(headerAppID, c.appID)
	req.Header.Set("Accept", "application/json")
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if idemKey != "" {
		req.Header.Set(headerIdempotencyKey, idemKey)
	}

	// 写操作（或存在授权私钥时）按 RFC 8785 JCS + P-256 ecdsa.SignASN1 附加 Authorization Signature。
	if c.authKey != nil && (method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch || method == http.MethodDelete) {
		sigHeaders := map[string]string{
			headerAppID: c.appID,
		}
		if idemKey != "" {
			sigHeaders[headerIdempotencyKey] = idemKey
		}
		sig, signErr := SignAuthorizationPayload(c.authKey, AuthPayload{
			Method:  method,
			URL:     fullURL,
			Body:    payloadBody,
			Headers: sigHeaders,
		})
		if signErr != nil {
			return signErr
		}
		req.Header.Set(headerAuthSignature, sig)
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("privy: send http request: %w", err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("privy: close http response body: %w", closeErr)
		}
	}()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return fmt.Errorf("privy: read http response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &APIError{
			StatusCode: resp.StatusCode,
			Body:       string(respBytes),
		}
	}
	if out != nil && len(bytes.TrimSpace(respBytes)) > 0 {
		if err := json.Unmarshal(respBytes, out); err != nil {
			return fmt.Errorf("privy: decode response json: %w", err)
		}
	}
	return nil
}
