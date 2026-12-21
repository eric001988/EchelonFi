package controller

import (
	"bytes"
	"io"
	"net/http"
	"time"

	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/platform/hmacauth"
)

const (
	// HeaderInternalCaller 标识发起内部 RPC 的调用方服务名。
	HeaderInternalCaller = "X-Internal-Caller"
	// DefaultInternalRPCTimeout 为内部服务间 RPC 默认超时时间。
	DefaultInternalRPCTimeout = 5 * time.Second
)

// HMACRoundTripper 为出站内部 RPC 自动写入 X-Internal-Caller、X-Internal-Timestamp 与 X-Internal-Signature。
type HMACRoundTripper struct {
	Base   http.RoundTripper
	Caller string
	Secret []byte
	Now    func() time.Time
}

// RoundTrip 读取请求体计算 HMAC-SHA256 签名并透传至下游。
func (rt *HMACRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	base := rt.Base
	if base == nil {
		base = http.DefaultTransport
	}
	nowFn := rt.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	cloned := req.Clone(req.Context())
	var body []byte
	if req.Body != nil {
		var err error
		body, err = io.ReadAll(req.Body)
		if err != nil {
			return nil, err //nolint:wrapcheck // 保留底层 RoundTrip IO 错误语义
		}
		if closeErr := req.Body.Close(); closeErr != nil {
			return nil, closeErr //nolint:wrapcheck // 透传请求体关闭错误
		}
		cloned.Body = io.NopCloser(bytes.NewReader(body))
		cloned.ContentLength = int64(len(body))
	}

	if rt.Caller != "" {
		cloned.Header.Set(HeaderInternalCaller, rt.Caller)
	}
	if len(rt.Secret) > 0 {
		hmacauth.SignRequest(cloned, rt.Secret, body, nowFn())
	}
	return base.RoundTrip(cloned) //nolint:wrapcheck // 透传底层 HTTP 客户端错误
}

// NewHMACHTTPClient 构造自带 HMAC 签名与超时上限的内部 RPC HTTP 客户端。
func NewHMACHTTPClient(caller string, secret []byte, timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = DefaultInternalRPCTimeout
	}
	return &http.Client{
		Timeout: timeout,
		Transport: &HMACRoundTripper{
			Base:   http.DefaultTransport,
			Caller: caller,
			Secret: append([]byte(nil), secret...),
		},
	}
}

// InternalClients 聚合 L2 网关访问 L4/L3 内部服务所需的 HMAC ConnectRPC 客户端。
type InternalClients struct {
	Vault    internalpbconnect.VaultInternalServiceClient
	Backtest internalpbconnect.BacktestInternalServiceClient
	Research internalpbconnect.ResearchInternalServiceClient
	Engine   internalpbconnect.EngineInternalServiceClient
}

// InternalEndpoints 描述内部服务地址与共享 HMAC 密钥。
type InternalEndpoints struct {
	VaultURL    string
	BacktestURL string
	ResearchURL string
	EngineURL   string
	HMACSecret  []byte
	Caller      string
	Timeout     time.Duration
}

// NewInternalClients 按配置地址创建全部 HMAC 签名的内部 RPC 客户端。
func NewInternalClients(ep InternalEndpoints) InternalClients {
	caller := ep.Caller
	if caller == "" {
		caller = "gateway"
	}
	httpClient := NewHMACHTTPClient(caller, ep.HMACSecret, ep.Timeout)

	var clients InternalClients
	if ep.VaultURL != "" {
		clients.Vault = internalpbconnect.NewVaultInternalServiceClient(httpClient, ep.VaultURL)
	}
	if ep.BacktestURL != "" {
		clients.Backtest = internalpbconnect.NewBacktestInternalServiceClient(httpClient, ep.BacktestURL)
	}
	if ep.ResearchURL != "" {
		clients.Research = internalpbconnect.NewResearchInternalServiceClient(httpClient, ep.ResearchURL)
	}
	if ep.EngineURL != "" {
		clients.Engine = internalpbconnect.NewEngineInternalServiceClient(httpClient, ep.EngineURL)
	}
	return clients
}
