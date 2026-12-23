// Package hlsdk 提供 Hyperliquid WS/REST 协议与 EIP-712/L1 签名的零 internal 依赖客户端契约。
package hlsdk

import "context"

// Client 定义 Hyperliquid 交易所最小只读查询接口契约。
type Client interface {
	Ping(ctx context.Context) error
	AllMids(ctx context.Context, dex string) (map[string]string, error)
	MetaAndAssetCtxs(ctx context.Context, dex string) (MetaAndAssetCtxsResponse, error)
	PerpDexs(ctx context.Context) ([]*PerpDexMeta, error)
	ClearinghouseState(ctx context.Context, user, dex string) (ClearinghouseStateResponse, error)
	ExtraAgents(ctx context.Context, user string) ([]ExtraAgent, error)
}
