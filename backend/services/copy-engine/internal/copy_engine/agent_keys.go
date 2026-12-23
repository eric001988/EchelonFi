package copy_engine

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
)

const (
	envelopePrefix = "aes256gcm"
	aes256KeySize  = 32
	gcmNonceSize   = 12
	gcmTagSize     = 16
)

var (
	// ErrInvalidAgentKEK 表示 AGENT_KEK 缺失或长度不为 32 字节。
	ErrInvalidAgentKEK = errors.New("copy_engine: invalid AGENT_KEK")
	// ErrInvalidEnvelope 表示密文信封格式非法。
	ErrInvalidEnvelope = errors.New("copy_engine: invalid encrypted agent key envelope")
	// ErrUnknownKeyID 表示密文引用的 key_id 不在当前密钥环中。
	ErrUnknownKeyID = errors.New("copy_engine: unknown AGENT_KEK key_id")
	// ErrDecryptFailed 表示 AES-256-GCM 解密或 AAD 校验失败。
	ErrDecryptFailed = errors.New("copy_engine: agent key decryption failed")
	// ErrEmptyAAD 表示 AAD 三元组参数缺失。
	ErrEmptyAAD = errors.New("copy_engine: agent key aad fields are required")
	// ErrAgentKeyNotFound 表示只读视图中未找到未过期的 active Agent 密钥。
	ErrAgentKeyNotFound = errors.New("copy_engine: active agent key not found in read-only view")
	// ErrMissingExpiresAfter 表示下单请求缺少链上硬过期时间 expiresAfter。
	ErrMissingExpiresAfter = errors.New("copy_engine: order expiresAfter is required")
)

// AgentKeyRecord 对应 PG 只读视图 vault.v_active_agent_keys（ListActiveAgentKeysView）。
// 严禁在任何日志或错误中打印 EncryptedPrivateKey。
type AgentKeyRecord struct {
	AgentKeyID          string
	AccountID           string
	AccountAddress      string
	Network             Network
	AgentAddress        string
	KeyID               string
	EncryptedPrivateKey string
	ValidUntil          time.Time
	FenceToken          int64
}

// AgentKeyViewStore 仅访问 PG 只读视图 vault.v_active_agent_keys（严禁直连 account-vault）。
type AgentKeyViewStore interface {
	ListActiveAgentKeysView(ctx context.Context, network Network, accountAddress string) ([]AgentKeyRecord, error)
}

// AgentKeyring 仅持有独立 AGENT_KEK（支持多 key_id 轮换），提供内存解密与退出擦除能力。
type AgentKeyring struct {
	mu   sync.RWMutex
	keys map[string][]byte
}

// NewAgentKeyring 从 key_id -> 32B 密钥映射创建只读密钥环（内部执行防御性拷贝）。
func NewAgentKeyring(rawKeys map[string][]byte) (*AgentKeyring, error) {
	if len(rawKeys) == 0 {
		return nil, fmt.Errorf("%w: empty keyring", ErrInvalidAgentKEK)
	}
	copied := make(map[string][]byte, len(rawKeys))
	for rawID, key := range rawKeys {
		kid := strings.TrimSpace(rawID)
		if kid == "" || strings.Contains(kid, ":") {
			clearKeyMap(copied)
			return nil, fmt.Errorf("%w: invalid key_id", ErrInvalidAgentKEK)
		}
		if len(key) != aes256KeySize {
			clearKeyMap(copied)
			return nil, fmt.Errorf("%w: expected %d bytes", ErrInvalidAgentKEK, aes256KeySize)
		}
		buf := make([]byte, len(key))
		copy(buf, key)
		copied[kid] = buf
	}
	return &AgentKeyring{keys: copied}, nil
}

// LoadAgentKeyringFromEnv 从环境变量 AGENT_KEK_JSON 或 AGENT_KEK (+ AGENT_KEK_ACTIVE_ID) 加载密钥环。
// 严禁在错误或日志中回显任何密钥原文。
func LoadAgentKeyringFromEnv() (*AgentKeyring, error) {
	if rawJSON := strings.TrimSpace(os.Getenv("AGENT_KEK_JSON")); rawJSON != "" {
		var encoded map[string]string
		if err := json.Unmarshal([]byte(rawJSON), &encoded); err != nil {
			return nil, fmt.Errorf("%w: parse AGENT_KEK_JSON failed", ErrInvalidAgentKEK)
		}
		keys := make(map[string][]byte, len(encoded))
		for kid, rawVal := range encoded {
			b, decErr := decodeKeyMaterial(rawVal)
			if decErr != nil {
				clearKeyMap(keys)
				return nil, fmt.Errorf("%w: decode AGENT_KEK_JSON entry failed", ErrInvalidAgentKEK)
			}
			keys[kid] = b
		}
		defer clearKeyMap(keys)
		return NewAgentKeyring(keys)
	}
	rawSingle := strings.TrimSpace(os.Getenv("AGENT_KEK"))
	if rawSingle == "" {
		return nil, fmt.Errorf("%w: missing AGENT_KEK or AGENT_KEK_JSON", ErrInvalidAgentKEK)
	}
	activeID := strings.TrimSpace(os.Getenv("AGENT_KEK_ACTIVE_ID"))
	if activeID == "" {
		activeID = "agent-default"
	}
	b, err := decodeKeyMaterial(rawSingle)
	if err != nil {
		return nil, fmt.Errorf("%w: decode AGENT_KEK failed", ErrInvalidAgentKEK)
	}
	defer clear(b)
	return NewAgentKeyring(map[string][]byte{activeID: b})
}

func decodeKeyMaterial(raw string) ([]byte, error) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return nil, ErrInvalidAgentKEK
	}
	// 支持 64 位 hex（可选 0x 前缀）或 standard/rawurl base64。
	hexCandidate := strings.TrimPrefix(strings.TrimPrefix(cleaned, "0x"), "0X")
	if len(hexCandidate) == aes256KeySize*2 {
		if b, err := hex.DecodeString(hexCandidate); err == nil {
			return b, nil
		}
	}
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.RawURLEncoding, base64.URLEncoding} {
		if b, err := enc.DecodeString(cleaned); err == nil && len(b) == aes256KeySize {
			return b, nil
		}
	}
	return nil, ErrInvalidAgentKEK
}

// Clear 立即擦除内存中持有的全部 AGENT_KEK 字节。
func (r *AgentKeyring) Clear() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	clearKeyMap(r.keys)
	r.keys = nil
}

func clearKeyMap(m map[string][]byte) {
	for k, v := range m {
		clear(v)
		delete(m, k)
	}
}

// BuildAgentAAD 构造强绑定的附加认证数据：account_id|lowercase(agent_address)|network。
func BuildAgentAAD(accountID, agentAddress string, network Network) ([]byte, error) {
	id := strings.TrimSpace(accountID)
	addr := strings.ToLower(strings.TrimSpace(agentAddress))
	netStr := strings.ToLower(strings.TrimSpace(string(network)))
	if id == "" || addr == "" || netStr == "" {
		return nil, ErrEmptyAAD
	}
	return []byte(id + "|" + addr + "|" + netStr), nil
}

// DecryptAgentKey 解密 aes256gcm:<key_id>:<base64url(nonce||ciphertext||tag)> 密文。
// 调用方必须在使用完毕后立刻执行 clear(plaintext)。
func (r *AgentKeyring) DecryptAgentKey(record AgentKeyRecord) ([]byte, error) {
	if r == nil {
		return nil, fmt.Errorf("%w: nil keyring", ErrInvalidAgentKEK)
	}
	aad, err := BuildAgentAAD(record.AccountID, record.AgentAddress, record.Network)
	if err != nil {
		return nil, err
	}
	defer clear(aad)

	parts := strings.Split(record.EncryptedPrivateKey, ":")
	if len(parts) != 3 || parts[0] != envelopePrefix {
		return nil, ErrInvalidEnvelope
	}
	kid := strings.TrimSpace(parts[1])
	if kid == "" {
		return nil, ErrInvalidEnvelope
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(raw) < gcmNonceSize+gcmTagSize {
		clear(raw)
		return nil, ErrInvalidEnvelope
	}
	defer clear(raw)

	r.mu.RLock()
	keyRef, ok := r.keys[kid]
	var keyCopy [aes256KeySize]byte
	if ok && len(keyRef) == aes256KeySize {
		copy(keyCopy[:], keyRef)
	}
	r.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("%w: key_id=%q", ErrUnknownKeyID, kid)
	}
	defer clear(keyCopy[:])

	block, err := aes.NewCipher(keyCopy[:])
	if err != nil {
		return nil, fmt.Errorf("create aes cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("create gcm: %w", err)
	}
	plaintext, err := gcm.Open(nil, raw[:gcmNonceSize], raw[gcmNonceSize:], aad)
	if err != nil {
		return nil, ErrDecryptFailed
	}
	return plaintext, nil
}

// PlaceOrderRequest 描述发往 Hyperliquid 交易所的单笔委托请求。
type PlaceOrderRequest struct {
	ExecutionNetwork Network
	AccountAddr      string
	Coin             string
	AssetIndex       uint64
	SzDecimals       int32
	IsBuy            bool
	LimitPx          decimal.Decimal
	Size             decimal.Decimal
	ReduceOnly       bool
	Cloid            string
	ExpiresAfterMs   int64
	// StopLossTriggerPx 非零时表示下发原生 reduceOnly 止损触发单。
	StopLossTriggerPx *decimal.Decimal
	VaultAddress      string
	// Builder 非空时在开/加仓委托上挂载 Hyperliquid Builder Fee（单位 0.1 bps）。
	Builder *hlsdk.BuilderFee
}

// HLPlaceResponse 表示交易所下单响应摘要。
type HLPlaceResponse struct {
	Accepted  bool
	Filled    bool
	Partial   bool
	Canceled  bool
	HLOid     *int64
	FilledSz  decimal.Decimal
	AvgFillPx *decimal.Decimal
	ErrorMsg  string
}

// HLOrderState 表示 orderStatus 查询返回的归一化链上状态。
type HLOrderState string

const (
	HLOrderStateUnknown  HLOrderState = "unknown"
	HLOrderStateOpen     HLOrderState = "open"
	HLOrderStateFilled   HLOrderState = "filled"
	HLOrderStatePartial  HLOrderState = "partial"
	HLOrderStateCanceled HLOrderState = "canceled"
	HLOrderStateRejected HLOrderState = "rejected"
)

// HLOrderStatus 描述 orderStatus(accountAddr, cloid) 查询结果。
type HLOrderStatus struct {
	State     HLOrderState
	HLOid     *int64
	FilledSz  decimal.Decimal
	AvgFillPx *decimal.Decimal
	ErrorMsg  string
}

// HLPositionSnapshot 描述单币种链上净持仓。
type HLPositionSnapshot struct {
	Coin    string
	Szi     decimal.Decimal
	EntryPx decimal.Decimal
}

// HLAccountSnapshot 描述 clearinghouseState 链上快照。
type HLAccountSnapshot struct {
	AccountValue    decimal.Decimal
	Withdrawable    decimal.Decimal
	PositionsByCoin map[string]HLPositionSnapshot
}

// LocalAgentSigner 仅从 vault.v_active_agent_keys 读密文并用 AGENT_KEK 内存解密本地直签。
// 严禁任何实现直连 account-vault RPC。
type LocalAgentSigner interface {
	SignAndPlaceOrder(ctx context.Context, req PlaceOrderRequest) (HLPlaceResponse, error)
	QueryOrderStatus(ctx context.Context, execNet Network, accountAddr, cloid string) (HLOrderStatus, error)
	CancelByCloid(ctx context.Context, execNet Network, accountAddr, coin, cloid string) error
	FetchClearinghouseState(ctx context.Context, execNet Network, accountAddr string) (HLAccountSnapshot, error)
}

// MidPriceProvider 读取执行网络的实时盘口 midPx（支持主/测试网解耦与未上架判定）。
type MidPriceProvider interface {
	MidPrice(ctx context.Context, execNet Network, coin string) (decimal.Decimal, bool, error)
	ResolveAsset(ctx context.Context, execNet Network, coin string) (hlsdk.ResolvedPerpAsset, bool, error)
}

// HLInfoPriceProvider 使用纯 Go hlsdk.InfoClient 提供主/测试网隔离的实时盘口与资产元数据查询。
type HLInfoPriceProvider struct {
	info map[Network]*hlsdk.InfoClient
}

// NewHLPriceProvider 构造纯 Go Hyperliquid 盘口价格与资产元数据提供器。
func NewHLPriceProvider(cfg HLSignerConfig) MidPriceProvider {
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	mainCfg := hlsdk.GetNetworkConfig(hlsdk.NetworkMainnet)
	if u := strings.TrimSpace(cfg.MainnetAPIURL); u != "" {
		mainCfg.APIURL = strings.TrimRight(strings.TrimSuffix(strings.TrimRight(u, "/"), "/info"), "/")
	}
	testCfg := hlsdk.GetNetworkConfig(hlsdk.NetworkTestnet)
	if u := strings.TrimSpace(cfg.TestnetAPIURL); u != "" {
		testCfg.APIURL = strings.TrimRight(strings.TrimSuffix(strings.TrimRight(u, "/"), "/info"), "/")
	}
	return &HLInfoPriceProvider{
		info: map[Network]*hlsdk.InfoClient{
			NetworkMainnet: hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: mainCfg.APIURL, HTTPClient: hc}),
			NetworkTestnet: hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: testCfg.APIURL, HTTPClient: hc}),
		},
	}
}

func (p *HLInfoPriceProvider) MidPrice(ctx context.Context, execNet Network, coin string) (decimal.Decimal, bool, error) {
	infoClient, ok := p.info[execNet]
	if !ok {
		return decimal.Zero, false, fmt.Errorf("%w: %q", ErrInvalidNetwork, execNet)
	}
	dex := ""
	if idx := strings.Index(coin, ":"); idx > 0 {
		dex = coin[:idx]
	}
	mids, err := infoClient.AllMids(ctx, dex)
	if err != nil {
		return decimal.Zero, false, fmt.Errorf("fetch allMids(%s): %w", execNet, err)
	}
	raw, found := mids[coin]
	if !found {
		return decimal.Zero, false, nil
	}
	px, err := decimal.NewFromString(strings.TrimSpace(raw))
	if err != nil || !px.GreaterThan(decimal.Zero) {
		return decimal.Zero, false, fmt.Errorf("invalid mid price for %s: %q", coin, raw)
	}
	return px, true, nil
}

func (p *HLInfoPriceProvider) ResolveAsset(ctx context.Context, execNet Network, coin string) (hlsdk.ResolvedPerpAsset, bool, error) {
	infoClient, ok := p.info[execNet]
	if !ok {
		return hlsdk.ResolvedPerpAsset{}, false, fmt.Errorf("%w: %q", ErrInvalidNetwork, execNet)
	}
	assets, err := infoClient.ResolveAllPerpAssets(ctx)
	if err != nil {
		return hlsdk.ResolvedPerpAsset{}, false, fmt.Errorf("resolve perp assets(%s): %w", execNet, err)
	}
	for _, a := range assets {
		if a.Coin == coin && !a.IsDelisted {
			return a, true, nil
		}
	}
	return hlsdk.ResolvedPerpAsset{}, false, nil
}

// HLSignerConfig 配置纯 Go 本地 Agent 直签客户端。
type HLSignerConfig struct {
	MainnetAPIURL string
	TestnetAPIURL string
	HTTPClient    *http.Client
	Now           func() time.Time
}

// HLSignerClient 使用 AgentKeyViewStore + AgentKeyring + pkg/hlsdk 实现纯 Go 本地签名与 Hyperliquid HTTP 调用。
type HLSignerClient struct {
	views      AgentKeyViewStore
	keyring    *AgentKeyring
	httpClient *http.Client
	nowFn      func() time.Time
	lastNonce  atomic.Uint64
	endpoints  map[Network]hlsdk.NetworkConfig
	info       map[Network]*hlsdk.InfoClient
}

var _ LocalAgentSigner = (*HLSignerClient)(nil)

// NewHLSignerClient 创建本地直签客户端。
func NewHLSignerClient(views AgentKeyViewStore, keyring *AgentKeyring, cfg HLSignerConfig) *HLSignerClient {
	hc := cfg.HTTPClient
	if hc == nil {
		hc = &http.Client{Timeout: 10 * time.Second}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	mainCfg := hlsdk.GetNetworkConfig(hlsdk.NetworkMainnet)
	if u := strings.TrimSpace(cfg.MainnetAPIURL); u != "" {
		mainCfg.APIURL = strings.TrimRight(strings.TrimSuffix(strings.TrimRight(u, "/"), "/info"), "/")
	}
	testCfg := hlsdk.GetNetworkConfig(hlsdk.NetworkTestnet)
	if u := strings.TrimSpace(cfg.TestnetAPIURL); u != "" {
		testCfg.APIURL = strings.TrimRight(strings.TrimSuffix(strings.TrimRight(u, "/"), "/info"), "/")
	}
	return &HLSignerClient{
		views:      views,
		keyring:    keyring,
		httpClient: hc,
		nowFn:      nowFn,
		endpoints: map[Network]hlsdk.NetworkConfig{
			NetworkMainnet: mainCfg,
			NetworkTestnet: testCfg,
		},
		info: map[Network]*hlsdk.InfoClient{
			NetworkMainnet: hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: mainCfg.APIURL, HTTPClient: hc}),
			NetworkTestnet: hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: testCfg.APIURL, HTTPClient: hc}),
		},
	}
}

func (c *HLSignerClient) nextNonceMs() uint64 {
	now := uint64(max(c.nowFn().UnixMilli(), 1))
	for {
		prev := c.lastNonce.Load()
		next := now
		if prev >= next {
			next = prev + 1
		}
		if c.lastNonce.CompareAndSwap(prev, next) {
			return next
		}
	}
}

func (c *HLSignerClient) loadAndDecryptKey(ctx context.Context, execNet Network, accountAddr string) ([]byte, AgentKeyRecord, error) {
	records, err := c.views.ListActiveAgentKeysView(ctx, execNet, strings.ToLower(accountAddr))
	if err != nil {
		return nil, AgentKeyRecord{}, fmt.Errorf("list active agent keys view: %w", err)
	}
	now := c.nowFn()
	var selected *AgentKeyRecord
	for i := range records {
		if records[i].Network != execNet {
			continue
		}
		if !records[i].ValidUntil.After(now) {
			continue
		}
		if selected == nil || records[i].FenceToken > selected.FenceToken {
			selected = &records[i]
		}
	}
	if selected == nil {
		return nil, AgentKeyRecord{}, ErrAgentKeyNotFound
	}
	plaintext, err := c.keyring.DecryptAgentKey(*selected)
	if err != nil {
		return nil, AgentKeyRecord{}, err
	}
	return plaintext, *selected, nil
}

// SignAndPlaceOrder 从只读视图解密 Agent 私钥，使用 hlsdk 纯 Go 签名并提交 /exchange。
// 私钥明文字节在签名完成后立刻 clear 擦除。
func (c *HLSignerClient) SignAndPlaceOrder(ctx context.Context, req PlaceOrderRequest) (HLPlaceResponse, error) {
	if req.ExpiresAfterMs <= 0 {
		return HLPlaceResponse{}, ErrMissingExpiresAfter
	}
	netCfg, ok := c.endpoints[req.ExecutionNetwork]
	if !ok {
		return HLPlaceResponse{}, fmt.Errorf("%w: %q", ErrInvalidNetwork, req.ExecutionNetwork)
	}
	limitPxStr, err := hlsdk.FormatPrice(req.LimitPx.String(), req.SzDecimals, hlsdk.MarketPerp)
	if err != nil {
		return HLPlaceResponse{}, fmt.Errorf("format order price: %w", err)
	}
	sizeStr, err := hlsdk.FormatSize(req.Size.String(), req.SzDecimals)
	if err != nil {
		return HLPlaceResponse{}, fmt.Errorf("format order size: %w", err)
	}
	orderType := hlsdk.OrderType{Limit: &hlsdk.LimitOrderType{TIF: "Ioc"}}
	if req.StopLossTriggerPx != nil {
		trigStr, trigErr := hlsdk.FormatPrice(req.StopLossTriggerPx.String(), req.SzDecimals, hlsdk.MarketPerp)
		if trigErr != nil {
			return HLPlaceResponse{}, fmt.Errorf("format stop loss trigger price: %w", trigErr)
		}
		orderType = hlsdk.OrderType{
			Trigger: &hlsdk.TriggerOrderType{
				IsMarket:  true,
				TriggerPx: trigStr,
				TPSL:      "sl",
			},
		}
	}

	action := hlsdk.OrderAction{
		Orders: []hlsdk.OrderWire{
			{
				Asset:      req.AssetIndex,
				IsBuy:      req.IsBuy,
				LimitPx:    limitPxStr,
				Size:       sizeStr,
				ReduceOnly: req.ReduceOnly,
				Type:       orderType,
				Cloid:      strings.ToLower(req.Cloid),
			},
		},
		Grouping: "na",
		Builder:  req.Builder,
	}

	nonce := c.nextNonceMs()
	expiresAfter := uint64(req.ExpiresAfterMs)
	sig, err := c.signActionWithViewKey(ctx, req.ExecutionNetwork, req.AccountAddr, action, nonce, netCfg.IsTestnet, req.VaultAddress, &expiresAfter)
	if err != nil {
		return HLPlaceResponse{}, err
	}

	body := map[string]any{
		"action":       action,
		"nonce":        nonce,
		"signature":    sig,
		"expiresAfter": expiresAfter,
	}
	if strings.TrimSpace(req.VaultAddress) != "" {
		body["vaultAddress"] = strings.ToLower(strings.TrimSpace(req.VaultAddress))
	}
	return c.postExchangeOrder(ctx, netCfg.APIURL+"/exchange", body)
}

func (c *HLSignerClient) signActionWithViewKey(
	ctx context.Context,
	execNet Network,
	accountAddr string,
	action hlsdk.L1Action,
	nonce uint64,
	isTestnet bool,
	vaultAddress string,
	expiresAfter *uint64,
) (hlsdk.Signature, error) {
	privBytes, _, err := c.loadAndDecryptKey(ctx, execNet, accountAddr)
	if err != nil {
		return hlsdk.Signature{}, err
	}
	defer clear(privBytes)

	privKey, err := hlsdk.ParsePrivateKey(string(privBytes))
	if err != nil {
		return hlsdk.Signature{}, errors.New("copy_engine: invalid decrypted agent private key format")
	}
	defer privKey.Zero()

	_, sig, err := hlsdk.SignL1Action(privKey, action, nonce, isTestnet, vaultAddress, expiresAfter)
	if err != nil {
		return hlsdk.Signature{}, fmt.Errorf("sign hyperliquid l1 action: %w", err)
	}
	return sig, nil
}

func (c *HLSignerClient) postExchangeOrder(ctx context.Context, url string, payload map[string]any) (respOut HLPlaceResponse, retErr error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return HLPlaceResponse{}, fmt.Errorf("marshal exchange order payload: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return HLPlaceResponse{}, fmt.Errorf("build exchange request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return HLPlaceResponse{}, fmt.Errorf("send exchange request: %w", err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close exchange response: %w", closeErr)
		}
	}()
	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return HLPlaceResponse{}, fmt.Errorf("read exchange response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(string(respBytes))
		if len(snippet) > 256 {
			snippet = snippet[:256]
		}
		msg := fmt.Sprintf("http %d", resp.StatusCode)
		if snippet != "" {
			msg = fmt.Sprintf("http %d: %s", resp.StatusCode, snippet)
		}
		return HLPlaceResponse{Accepted: false, ErrorMsg: msg}, nil
	}
	return parseExchangeOrderResponse(respBytes), nil
}

type exchangeAPIEnvelope struct {
	Status   string          `json:"status"`
	Response json.RawMessage `json:"response"`
}

type exchangeOrderData struct {
	Data struct {
		Statuses []json.RawMessage `json:"statuses"`
	} `json:"data"`
}

func parseExchangeOrderResponse(raw []byte) HLPlaceResponse {
	var env exchangeAPIEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return HLPlaceResponse{Accepted: false, ErrorMsg: "invalid exchange response json"}
	}
	if !strings.EqualFold(env.Status, "ok") {
		return HLPlaceResponse{Accepted: false, ErrorMsg: string(env.Response)}
	}
	var ordResp exchangeOrderData
	if err := json.Unmarshal(env.Response, &ordResp); err != nil {
		return HLPlaceResponse{Accepted: false, ErrorMsg: "invalid exchange order data json"}
	}
	if len(ordResp.Data.Statuses) == 0 {
		return HLPlaceResponse{Accepted: false, ErrorMsg: "empty exchange order statuses"}
	}
	var statusObj map[string]json.RawMessage
	if err := json.Unmarshal(ordResp.Data.Statuses[0], &statusObj); err != nil {
		var statusStr string
		if sErr := json.Unmarshal(ordResp.Data.Statuses[0], &statusStr); sErr == nil {
			low := strings.ToLower(strings.TrimSpace(statusStr))
			if strings.Contains(low, "cancel") {
				return HLPlaceResponse{Accepted: true, Canceled: true, ErrorMsg: statusStr}
			}
			if low == "waitingforfill" || low == "waitingfortrigger" {
				return HLPlaceResponse{Accepted: true}
			}
		}
		return HLPlaceResponse{Accepted: false, ErrorMsg: "unrecognized exchange order status entry"}
	}
	if errRaw, hasErr := statusObj["error"]; hasErr {
		return HLPlaceResponse{Accepted: false, ErrorMsg: strings.Trim(string(errRaw), `"`)}
	}
	if canceledRaw, hasCanceled := statusObj["canceled"]; hasCanceled {
		return HLPlaceResponse{Accepted: true, Canceled: true, ErrorMsg: strings.Trim(string(canceledRaw), `"`)}
	}
	if filledRaw, hasFilled := statusObj["filled"]; hasFilled {
		var f struct {
			TotalSz string `json:"totalSz"`
			AvgPx   string `json:"avgPx"`
			OID     int64  `json:"oid"`
		}
		if err := json.Unmarshal(filledRaw, &f); err == nil {
			sz, szErr := decimal.NewFromString(f.TotalSz)
			if szErr != nil {
				sz = decimal.Zero
			}
			oid := f.OID
			var avgPtr *decimal.Decimal
			if avg, avgErr := decimal.NewFromString(f.AvgPx); avgErr == nil && avg.GreaterThan(decimal.Zero) {
				avgPtr = &avg
			}
			return HLPlaceResponse{
				Accepted:  true,
				Filled:    true,
				HLOid:     &oid,
				FilledSz:  sz,
				AvgFillPx: avgPtr,
			}
		}
	}
	if partialRaw, hasPartial := statusObj["partial"]; hasPartial {
		var p struct {
			TotalSz string `json:"totalSz"`
			AvgPx   string `json:"avgPx"`
			OID     int64  `json:"oid"`
		}
		if err := json.Unmarshal(partialRaw, &p); err == nil {
			sz, szErr := decimal.NewFromString(p.TotalSz)
			if szErr != nil {
				sz = decimal.Zero
			}
			oid := p.OID
			var avgPtr *decimal.Decimal
			if avg, avgErr := decimal.NewFromString(p.AvgPx); avgErr == nil && avg.GreaterThan(decimal.Zero) {
				avgPtr = &avg
			}
			return HLPlaceResponse{
				Accepted:  true,
				Partial:   true,
				HLOid:     &oid,
				FilledSz:  sz,
				AvgFillPx: avgPtr,
			}
		}
	}
	if restingRaw, hasResting := statusObj["resting"]; hasResting {
		var r struct {
			OID int64 `json:"oid"`
		}
		if err := json.Unmarshal(restingRaw, &r); err == nil {
			oid := r.OID
			return HLPlaceResponse{Accepted: true, HLOid: &oid}
		}
	}
	return HLPlaceResponse{Accepted: false, ErrorMsg: "unsupported exchange order status"}
}

// QueryOrderStatus 通过 Hyperliquid /info orderStatus(accountAddr, cloid) 查询链上状态。
func (c *HLSignerClient) QueryOrderStatus(ctx context.Context, execNet Network, accountAddr, cloid string) (HLOrderStatus, error) {
	infoClient, ok := c.info[execNet]
	if !ok {
		return HLOrderStatus{}, fmt.Errorf("%w: %q", ErrInvalidNetwork, execNet)
	}
	resp, err := infoClient.OrderStatus(ctx, strings.ToLower(accountAddr), strings.ToLower(cloid))
	if err != nil {
		return HLOrderStatus{}, fmt.Errorf("query order status: %w", err)
	}
	return mapHLOrderStatus(resp), nil
}

func mapHLOrderStatus(resp hlsdk.OrderStatusResponse) HLOrderStatus {
	var parsed struct {
		Status string `json:"status"`
		Order  struct {
			OID    int64  `json:"oid"`
			Sz     string `json:"sz"`
			OrigSz string `json:"origSz"`
			Limit  string `json:"limitPx"`
			AvgPx  string `json:"avgPx"`
		} `json:"order"`
	}
	if len(resp.Order) > 0 {
		if err := json.Unmarshal(resp.Order, &parsed); err != nil {
			return HLOrderStatus{State: HLOrderStateUnknown, ErrorMsg: "invalid orderStatus payload"}
		}
	}
	status := strings.ToLower(strings.TrimSpace(parsed.Status))
	if status == "" {
		status = strings.ToLower(strings.TrimSpace(resp.Status))
	}
	var oidPtr *int64
	if parsed.Order.OID > 0 {
		oid := parsed.Order.OID
		oidPtr = &oid
	}
	origSz, origErr := decimal.NewFromString(parsed.Order.OrigSz)
	if origErr != nil {
		origSz = decimal.Zero
	}
	remSz, remErr := decimal.NewFromString(parsed.Order.Sz)
	if remErr != nil {
		remSz = decimal.Zero
	}
	filledSz := origSz.Sub(remSz)
	if filledSz.IsNegative() {
		filledSz = decimal.Zero
	}
	// orderStatus 仅返回挂单 limitPx 而非真实成交均价，避免误记为 AvgFillPx。
	var avgPx *decimal.Decimal
	if p, err := decimal.NewFromString(parsed.Order.AvgPx); err == nil && p.GreaterThan(decimal.Zero) {
		avgPx = &p
	}

	switch status {
	case "filled":
		if origSz.GreaterThan(decimal.Zero) {
			filledSz = origSz
		}
		return HLOrderStatus{State: HLOrderStateFilled, HLOid: oidPtr, FilledSz: filledSz, AvgFillPx: avgPx}
	case "open", "resting":
		if filledSz.GreaterThan(decimal.Zero) {
			return HLOrderStatus{State: HLOrderStatePartial, HLOid: oidPtr, FilledSz: filledSz, AvgFillPx: avgPx}
		}
		return HLOrderStatus{State: HLOrderStateOpen, HLOid: oidPtr}
	case "canceled", "margincanceled", "vaultwithdrawalcanceled", "openinterestcapcanceled", "selftradepreventioncanceled", "reduceonlycanceled", "siblingfilledcanceled", "delistedcanceled", "liquidatedcanceled", "scheduledcancel":
		if filledSz.GreaterThan(decimal.Zero) {
			return HLOrderStatus{State: HLOrderStatePartial, HLOid: oidPtr, FilledSz: filledSz, AvgFillPx: avgPx}
		}
		return HLOrderStatus{State: HLOrderStateCanceled, HLOid: oidPtr}
	case "rejected":
		return HLOrderStatus{State: HLOrderStateRejected, HLOid: oidPtr, ErrorMsg: parsed.Status}
	default:
		return HLOrderStatus{State: HLOrderStateUnknown, HLOid: oidPtr}
	}
}

// CancelByCloid 先通过 orderStatus 解析 oid，再使用本地解密的 Agent 私钥签发 cancel 动作。
func (c *HLSignerClient) CancelByCloid(ctx context.Context, execNet Network, accountAddr, coin, cloid string) (retErr error) {
	netCfg, ok := c.endpoints[execNet]
	if !ok {
		return fmt.Errorf("%w: %q", ErrInvalidNetwork, execNet)
	}
	status, err := c.QueryOrderStatus(ctx, execNet, accountAddr, cloid)
	if err != nil {
		return err
	}
	if status.HLOid == nil || *status.HLOid <= 0 {
		return nil
	}
	infoClient := c.info[execNet]
	assets, err := infoClient.ResolveAllPerpAssets(ctx)
	if err != nil {
		return fmt.Errorf("resolve assets for cancel %s: %w", coin, err)
	}
	var assetIdx uint64
	found := false
	for _, a := range assets {
		if a.Coin == coin {
			assetIdx = a.AssetIndex
			found = true
			break
		}
	}
	if !found {
		return fmt.Errorf("%w: %s", hlsdk.ErrAssetNotFound, coin)
	}

	action := hlsdk.CancelAction{
		Cancels: []hlsdk.CancelWire{{Asset: assetIdx, OID: uint64(*status.HLOid)}},
	}
	nonce := c.nextNonceMs()
	sig, err := c.signActionWithViewKey(ctx, execNet, accountAddr, action, nonce, netCfg.IsTestnet, "", nil)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(map[string]any{
		"action":    action,
		"nonce":     nonce,
		"signature": sig,
	})
	if err != nil {
		return fmt.Errorf("marshal cancel payload: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, netCfg.APIURL+"/exchange", bytes.NewReader(raw))
	if err != nil {
		return fmt.Errorf("build cancel request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("send cancel request: %w", err)
	}
	defer func() {
		if closeErr := resp.Body.Close(); closeErr != nil && retErr == nil {
			retErr = fmt.Errorf("close cancel response: %w", closeErr)
		}
	}()
	respBytes, readErr := io.ReadAll(resp.Body)
	if readErr != nil {
		return fmt.Errorf("read cancel response: %w", readErr)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("cancel by cloid returned http %d", resp.StatusCode)
	}
	var env exchangeAPIEnvelope
	if err = json.Unmarshal(respBytes, &env); err != nil {
		return fmt.Errorf("parse cancel response json: %w", err)
	}
	if !strings.EqualFold(env.Status, "ok") {
		return fmt.Errorf("cancel by cloid rejected: %s", string(env.Response))
	}
	var cancelData exchangeOrderData
	if err = json.Unmarshal(env.Response, &cancelData); err == nil && len(cancelData.Data.Statuses) > 0 {
		var statusObj map[string]json.RawMessage
		if json.Unmarshal(cancelData.Data.Statuses[0], &statusObj) == nil {
			if errRaw, hasErr := statusObj["error"]; hasErr {
				return fmt.Errorf("cancel by cloid failed: %s", strings.Trim(string(errRaw), `"`))
			}
		}
	}
	return nil
}

// FetchClearinghouseState 查询用户永续持仓与可提取保证金快照。
func (c *HLSignerClient) FetchClearinghouseState(ctx context.Context, execNet Network, accountAddr string) (HLAccountSnapshot, error) {
	infoClient, ok := c.info[execNet]
	if !ok {
		return HLAccountSnapshot{}, fmt.Errorf("%w: %q", ErrInvalidNetwork, execNet)
	}
	resp, err := infoClient.ClearinghouseState(ctx, strings.ToLower(accountAddr), "")
	if err != nil {
		return HLAccountSnapshot{}, fmt.Errorf("fetch clearinghouse state: %w", err)
	}
	acctVal, err := decimal.NewFromString(resp.MarginSummary.AccountValue)
	if err != nil {
		acctVal = decimal.Zero
	}
	withdrawable, err := decimal.NewFromString(resp.Withdrawable)
	if err != nil {
		withdrawable = decimal.Zero
	}
	posMap := make(map[string]HLPositionSnapshot, len(resp.AssetPositions))
	for _, ap := range resp.AssetPositions {
		szi, sErr := decimal.NewFromString(ap.Position.Szi)
		if sErr != nil {
			szi = decimal.Zero
		}
		entryPx, eErr := decimal.NewFromString(ap.Position.EntryPx)
		if eErr != nil {
			entryPx = decimal.Zero
		}
		posMap[ap.Position.Coin] = HLPositionSnapshot{
			Coin:    ap.Position.Coin,
			Szi:     szi,
			EntryPx: entryPx,
		}
	}
	return HLAccountSnapshot{
		AccountValue:    acctVal,
		Withdrawable:    withdrawable,
		PositionsByCoin: posMap,
	}, nil
}
