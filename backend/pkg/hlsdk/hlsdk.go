// Package hlsdk 提供 Hyperliquid WS/REST 协议与 EIP-712 签名的零 internal 依赖客户端契约。
package hlsdk

import "context"

// Client 定义 Hyperliquid 交易所最小只读与下单接口占位。
type Client interface {
	Ping(ctx context.Context) error
}
