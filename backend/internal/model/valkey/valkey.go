// Package valkey 提供缓存、限流、配额与非资金并发锁封装占位。
// Valkey 严禁充当资金 Fencing Token。
package valkey

import (
	"context"
	"time"
)

// Locker 定义非资金任务分布式锁契约（如单用户回测并发锁）。
type Locker interface {
	TryLock(ctx context.Context, key, owner string, ttl time.Duration) (bool, error)
	Unlock(ctx context.Context, key, owner string) error
}
