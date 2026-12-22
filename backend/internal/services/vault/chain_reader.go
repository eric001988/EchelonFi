package vault

import (
	"context"
	"fmt"
	"strings"
	"time"

	"echelonfi/internal/platform/config"
	"echelonfi/internal/services/vault/internal/vaultcore"
	"echelonfi/pkg/hlsdk"
)

// HLChainAgentReader 实现基于 Hyperliquid 官方 info 接口（extraAgents）的只读链上授权校验器。
// 严格零私钥、零托管、零写操作。
type HLChainAgentReader struct {
	mainnet *hlsdk.InfoClient
	testnet *hlsdk.InfoClient
	nowFn   func() time.Time
}

var _ vaultcore.ChainAgentReader = (*HLChainAgentReader)(nil)

// NewHLChainAgentReader 构造同时支持主网与测试网的 Hyperliquid extraAgents 只读查询器。
func NewHLChainAgentReader(mainnetBaseURL, testnetBaseURL string, nowFn func() time.Time) *HLChainAgentReader {
	if nowFn == nil {
		nowFn = time.Now
	}
	mainnetURL := strings.TrimSpace(mainnetBaseURL)
	if mainnetURL == "" {
		mainnetURL = hlsdk.MainnetAPIURL
	}
	testnetURL := strings.TrimSpace(testnetBaseURL)
	if testnetURL == "" {
		testnetURL = hlsdk.TestnetAPIURL
	}
	return &HLChainAgentReader{
		mainnet: hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: mainnetURL}),
		testnet: hlsdk.NewInfoClient(hlsdk.InfoConfig{APIURL: testnetURL}),
		nowFn:   nowFn,
	}
}

// NewHLChainAgentReaderFromEnv 从环境变量加载主网/测试网 API 基址并构造查询器。
func NewHLChainAgentReaderFromEnv() *HLChainAgentReader {
	return NewHLChainAgentReader(
		config.String("HL_MAINNET_API_URL", ""),
		config.String("HL_TESTNET_API_URL", ""),
		time.Now,
	)
}

// HasExtraAgent 实时查询 Hyperliquid 链上 extraAgents，判断指定无提币权 Agent 是否已由用户主钱包授权且未过期。
func (r *HLChainAgentReader) HasExtraAgent(ctx context.Context, accountAddress, agentAddress, network string) (bool, error) {
	if r == nil {
		return false, fmt.Errorf("hl chain agent reader is nil")
	}
	acc := strings.ToLower(strings.TrimSpace(accountAddress))
	agt := strings.ToLower(strings.TrimSpace(agentAddress))
	if acc == "" || agt == "" {
		return false, nil
	}
	var client *hlsdk.InfoClient
	switch strings.ToLower(strings.TrimSpace(network)) {
	case NetworkMainnet:
		client = r.mainnet
	case NetworkTestnet:
		client = r.testnet
	default:
		return false, fmt.Errorf("unsupported network %q", network)
	}
	agents, err := client.ExtraAgents(ctx, acc)
	if err != nil {
		return false, fmt.Errorf("query hyperliquid extraAgents (%s): %w", network, err)
	}
	nowMs := r.nowFn().UTC().UnixMilli()
	for _, item := range agents {
		if !strings.EqualFold(strings.TrimSpace(item.Address), agt) {
			continue
		}
		// Hyperliquid 中 validUntil=0 表示未返回截止时间（视作有效），否则须严格晚于当前毫秒时间戳。
		if item.ValidUntil == 0 || item.ValidUntil > nowMs {
			return true, nil
		}
	}
	return false, nil
}
