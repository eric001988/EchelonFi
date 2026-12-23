package copymath

import (
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/shopspring/decimal"
	"golang.org/x/crypto/sha3"
)

var (
	// ErrInvalidSizingInput 表示仓位计算入参非法（账户净值、杠杆、比例、价格等）。
	ErrInvalidSizingInput = errors.New("copymath: invalid sizing input")
	// ErrMarginRatioExceedsCap 表示 max_single_margin_ratio 超出硬上限 (0, 0.5000]。
	ErrMarginRatioExceedsCap = errors.New("copymath: max_single_margin_ratio out of range")
	// ErrBelowMinNotional 表示计算出的名义仓位低于交易所最小下单额。
	ErrBelowMinNotional = errors.New("copymath: order notional below minimum")
	// ErrInvalidStopLossPct 表示止损百分比不在合法开区间 (0, 1)。
	ErrInvalidStopLossPct = errors.New("copymath: stop loss pct must be in (0, 1)")

	hardCapMarginRatio = decimal.RequireFromString(MaxSingleMarginRatioHardCap)
	minNotionalDefault = decimal.RequireFromString(MinOrderNotionalUSDC)
	bpsDenominator     = decimal.NewFromInt(10_000)
)

// SizingMode 表示跟单仓位计算模式。
type SizingMode string

const (
	// SizingModeProportional 按鲸鱼保证金占比与自身净值比例跟随。
	SizingModeProportional SizingMode = "proportional"
	// SizingModeFixedMargin 使用固定单笔保证金跟随。
	SizingModeFixedMargin SizingMode = "fixed_margin"
)

// PositionSizeInput 定义纯 decimal 跟单仓位计算入参。
// MaxSingleMarginRatio 必须由调用方从 ops.runtime_configs / engine.subscriptions 显式注入，禁止硬编码默认值。
type PositionSizeInput struct {
	Mode                 SizingMode
	FollowerEquityUSDC   decimal.Decimal
	AvailableMarginUSDC  decimal.Decimal
	Leverage             decimal.Decimal
	ExecutionPx          decimal.Decimal
	MaxSingleMarginRatio decimal.Decimal
	MinNotionalUSDC      decimal.Decimal // 为零时使用 MinOrderNotionalUSDC (10 USDC)

	// 比例跟随模式必填：鲸鱼本次开仓保证金与鲸鱼账户净值。
	WhaleOrderMarginUSDC decimal.Decimal
	WhaleEquityUSDC      decimal.Decimal
	// ScaleFactor 为可选跟单放大/缩小系数（为零时视为 1）。
	ScaleFactor decimal.Decimal

	// 固定保证金模式必填：期望单笔投入保证金（USDC）。
	FixedMarginUSDC decimal.Decimal

	// SzDecimals 为交易所币种数量小数位精度（>= 0）。
	SzDecimals int32
}

// PositionSizeResult 定义跟单仓位计算输出。
type PositionSizeResult struct {
	RawMarginUSDC    decimal.Decimal
	CappedMarginUSDC decimal.Decimal
	MarginCapped     bool
	NotionalUSDC     decimal.Decimal
	Size             decimal.Decimal
}

// ComputePositionSize 执行统一的 decimal 精度跟单仓位计算（实盘与回测零漂移）。
func ComputePositionSize(input PositionSizeInput) (PositionSizeResult, error) {
	if input.FollowerEquityUSDC.LessThanOrEqual(decimal.Zero) {
		return PositionSizeResult{}, fmt.Errorf("%w: follower equity must be positive", ErrInvalidSizingInput)
	}
	if input.AvailableMarginUSDC.LessThan(decimal.Zero) {
		return PositionSizeResult{}, fmt.Errorf("%w: available margin must be non-negative", ErrInvalidSizingInput)
	}
	if input.Leverage.LessThanOrEqual(decimal.Zero) {
		return PositionSizeResult{}, fmt.Errorf("%w: leverage must be positive", ErrInvalidSizingInput)
	}
	if input.ExecutionPx.LessThanOrEqual(decimal.Zero) {
		return PositionSizeResult{}, fmt.Errorf("%w: execution price must be positive", ErrInvalidPrice)
	}
	if input.MaxSingleMarginRatio.LessThanOrEqual(decimal.Zero) || input.MaxSingleMarginRatio.GreaterThan(hardCapMarginRatio) {
		return PositionSizeResult{}, fmt.Errorf("%w: %s (allowed (0, %s])", ErrMarginRatioExceedsCap, input.MaxSingleMarginRatio.String(), MaxSingleMarginRatioHardCap)
	}
	if input.SzDecimals < 0 {
		return PositionSizeResult{}, fmt.Errorf("%w: szDecimals must be non-negative", ErrInvalidSizingInput)
	}

	var rawMargin decimal.Decimal
	switch input.Mode {
	case SizingModeProportional:
		if input.WhaleEquityUSDC.LessThanOrEqual(decimal.Zero) || input.WhaleOrderMarginUSDC.LessThanOrEqual(decimal.Zero) {
			return PositionSizeResult{}, fmt.Errorf("%w: whale equity and order margin must be positive for proportional mode", ErrInvalidSizingInput)
		}
		scale := input.ScaleFactor
		if scale.IsZero() {
			scale = decimal.NewFromInt(1)
		}
		if scale.IsNegative() {
			return PositionSizeResult{}, fmt.Errorf("%w: scale factor must be positive", ErrInvalidSizingInput)
		}
		whaleRatio := input.WhaleOrderMarginUSDC.Div(input.WhaleEquityUSDC)
		rawMargin = input.FollowerEquityUSDC.Mul(whaleRatio).Mul(scale)
	case SizingModeFixedMargin:
		if input.FixedMarginUSDC.LessThanOrEqual(decimal.Zero) {
			return PositionSizeResult{}, fmt.Errorf("%w: fixed margin must be positive for fixed_margin mode", ErrInvalidSizingInput)
		}
		rawMargin = input.FixedMarginUSDC
	default:
		return PositionSizeResult{}, fmt.Errorf("%w: unsupported sizing mode %q", ErrInvalidSizingInput, input.Mode)
	}

	// 受订阅级 max_single_margin_ratio 与可用保证金双重封顶。
	maxByRatio := input.FollowerEquityUSDC.Mul(input.MaxSingleMarginRatio)
	capMargin := maxByRatio
	if input.AvailableMarginUSDC.LessThan(capMargin) {
		capMargin = input.AvailableMarginUSDC
	}

	cappedMargin := rawMargin
	marginCapped := false
	if rawMargin.GreaterThan(capMargin) {
		cappedMargin = capMargin
		marginCapped = true
	}

	if cappedMargin.LessThanOrEqual(decimal.Zero) {
		return PositionSizeResult{}, fmt.Errorf("%w: capped margin is zero", ErrBelowMinNotional)
	}

	rawNotional := cappedMargin.Mul(input.Leverage)
	size := rawNotional.Div(input.ExecutionPx).RoundDown(input.SzDecimals)
	if size.LessThanOrEqual(decimal.Zero) {
		return PositionSizeResult{}, fmt.Errorf("%w: truncated size is zero", ErrBelowMinNotional)
	}
	actualNotional := size.Mul(input.ExecutionPx)

	minNotional := input.MinNotionalUSDC
	if minNotional.IsZero() {
		minNotional = minNotionalDefault
	}
	if actualNotional.LessThan(minNotional) {
		return PositionSizeResult{}, fmt.Errorf("%w: notional=%s < min=%s", ErrBelowMinNotional, actualNotional.String(), minNotional.String())
	}

	return PositionSizeResult{
		RawMarginUSDC:    rawMargin,
		CappedMarginUSDC: cappedMargin,
		MarginCapped:     marginCapped,
		NotionalUSDC:     actualNotional,
		Size:             size,
	}, nil
}

// ComputeSlippageLimitPx 计算带单边滑点保护的原始限价（买单向上加滑点，卖单向下减滑点）。
func ComputeSlippageLimitPx(referencePx decimal.Decimal, isBuy bool, effectiveCap ValidatedSlippageBps) (decimal.Decimal, error) {
	if referencePx.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero, fmt.Errorf("%w: %s", ErrInvalidPrice, referencePx.String())
	}
	ratio := decimal.NewFromInt(int64(effectiveCap.Uint32())).Div(bpsDenominator)
	var factor decimal.Decimal
	if isBuy {
		factor = decimal.NewFromInt(1).Add(ratio)
	} else {
		factor = decimal.NewFromInt(1).Sub(ratio)
	}
	limitPx := referencePx.Mul(factor)
	if limitPx.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero, fmt.Errorf("%w: computed limit price %s is non-positive", ErrInvalidPrice, limitPx.String())
	}
	return limitPx, nil
}

// ComputeStopLossTriggerPx 根据入场价、多空方向与止损比例（例如 0.05 代表 5%）计算止损触发价。
func ComputeStopLossTriggerPx(entryPx, stopLossPct decimal.Decimal, isLong bool) (decimal.Decimal, error) {
	if entryPx.LessThanOrEqual(decimal.Zero) {
		return decimal.Zero, fmt.Errorf("%w: entryPx=%s", ErrInvalidPrice, entryPx.String())
	}
	one := decimal.NewFromInt(1)
	if stopLossPct.LessThanOrEqual(decimal.Zero) || stopLossPct.GreaterThanOrEqual(one) {
		return decimal.Zero, fmt.Errorf("%w: %s", ErrInvalidStopLossPct, stopLossPct.String())
	}
	if isLong {
		return entryPx.Mul(one.Sub(stopLossPct)), nil
	}
	return entryPx.Mul(one.Add(stopLossPct)), nil
}

// DeriveCloid 按确定性规范生成 Hyperliquid 16 字节客户端订单 ID（0x + 32 位小写 hex）。
// 输入统一转为小写并用 ':' 分隔；前缀固定 "echelonfi:"（零业务版本号），含 execNetwork 防跨网碰撞。
func DeriveCloid(execNetwork, accountAddr, subID, signalID, leg string, seq uint32) string {
	raw := fmt.Sprintf("echelonfi:%s:%s:%s:%s:%s:%d",
		strings.ToLower(execNetwork),
		strings.ToLower(accountAddr),
		strings.ToLower(subID),
		strings.ToLower(signalID),
		strings.ToLower(leg),
		seq,
	)
	h := sha3.NewLegacyKeccak256()
	_, _ = h.Write([]byte(raw))
	sum := h.Sum(nil)
	return "0x" + hex.EncodeToString(sum[:16])
}
