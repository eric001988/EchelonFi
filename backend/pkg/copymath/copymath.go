// Package copymath 提供实盘与回测共享的纯金融跟单数学计算契约。
package copymath

// SlippageBps 表示经过入口校验的相对追价容忍基点值对象（非指针）。
type SlippageBps uint32

// ClampSlippageBps 将输入基点限制在允许区间内（最小骨架占位）。
func ClampSlippageBps(raw, maxAllowed SlippageBps) SlippageBps {
	if raw > maxAllowed {
		return maxAllowed
	}
	return raw
}
