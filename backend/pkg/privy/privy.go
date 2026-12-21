// Package privy 提供 Privy API 与 RFC 8785 JCS 规范化签名的零 internal 依赖契约。
package privy

import "context"

// Client 定义 Privy 托管钱包与 Agent 授权最小接口占位。
type Client interface {
	Ping(ctx context.Context) error
}
