// Package copymath 提供实盘与回测共享的纯金融跟单数学计算契约。
package copymath

import (
	"errors"
	"fmt"

	"github.com/shopspring/decimal"
)

const (
	// SlippageBpsTight 为极窄容忍档位（0.3% = 30 bps）。
	SlippageBpsTight uint32 = 30
	// SlippageBpsNormal 为标准容忍档位（0.5% = 50 bps）。
	SlippageBpsNormal uint32 = 50
	// SlippageBpsWide 为较宽容忍档位（1.0% = 100 bps）。
	SlippageBpsWide uint32 = 100
	// SlippageBpsExtended 为扩展容忍档位（1.5% = 150 bps）。
	SlippageBpsExtended uint32 = 150

	// DefaultAntiKnifeFloorBps 为默认反向极端插针拦截线（-2.0% = -200 bps）。
	DefaultAntiKnifeFloorBps uint32 = 200

	// MaxSingleMarginRatioHardCap 为单笔开仓保证金占净值比例的硬上限（50%）。
	MaxSingleMarginRatioHardCap = "0.5000"
	// MinOrderNotionalUSDC 为交易所最小订单名义价值（USDC）。
	MinOrderNotionalUSDC = "10"
)

var (
	// ErrInvalidSlippageBps 表示滑点基点参数超出合法区间或档位未知。
	ErrInvalidSlippageBps = errors.New("copymath: invalid max_open_slippage_bps")
	// ErrSlippageBandReject 表示决策模型明确拒绝追价开仓。
	ErrSlippageBandReject = errors.New("copymath: decision slippage band rejected open")
	// ErrSlippageBandMismatch 表示滑点档位与显式传入的基点数值不一致。
	ErrSlippageBandMismatch = errors.New("copymath: slippage_band does not match max_open_slippage_bps")
	// ErrInvalidPrice 表示参考价、成交价或触发价非法（必须为正数）。
	ErrInvalidPrice = errors.New("copymath: price must be positive")
)

// SlippageBps 表示未经区间校验或仅需夹紧的滑点基点原值（保留兼容最小契约）。
type SlippageBps uint32

// ClampSlippageBps 将输入基点限制在允许区间内。
func ClampSlippageBps(raw, maxAllowed SlippageBps) SlippageBps {
	if raw > maxAllowed {
		return maxAllowed
	}
	return raw
}

// OpenSlippageBand 表示结构化开仓相对追价容忍档位（与 Proto 枚举语义对齐）。
type OpenSlippageBand string

const (
	// OpenSlippageBandTight 对应 tight / 0.3%（30 bps）。
	OpenSlippageBandTight OpenSlippageBand = "tight"
	// OpenSlippageBandNormal 对应 normal / 0.5%（50 bps）。
	OpenSlippageBandNormal OpenSlippageBand = "normal"
	// OpenSlippageBandWide 对应 wide / 1.0%（100 bps）。
	OpenSlippageBandWide OpenSlippageBand = "wide"
	// OpenSlippageBandExtended 对应 extended / 1.5%（150 bps）。
	OpenSlippageBandExtended OpenSlippageBand = "extended"
	// OpenSlippageBandReject 拒绝追价开仓。
	OpenSlippageBandReject OpenSlippageBand = "reject"
)

// ValidatedSlippageBps 是不可变非指针值对象（零值无效），只能通过构造函数创建。
// 外部输入只在入口校验一次，内部函数签名强约束传值，彻底消除 nil 指针与静默退化。
type ValidatedSlippageBps struct {
	bps   uint32
	valid bool
}

// NewValidatedSlippageBps 校验并构造开仓滑点上限（1..150 bps）。
func NewValidatedSlippageBps(bps uint32) (ValidatedSlippageBps, error) {
	if bps == 0 || bps > SlippageBpsExtended {
		return ValidatedSlippageBps{}, fmt.Errorf("%w: %d (allowed 1..%d)", ErrInvalidSlippageBps, bps, SlippageBpsExtended)
	}
	return ValidatedSlippageBps{bps: bps, valid: true}, nil
}

// ValidatedSlippageFromBand 由结构化模型档位严格映射。
// 同时兼容：
//   - 设计文档与 Proto 命名："tight"/"0.3%"(30), "normal"/"0.5%"(50), "wide"/"1.0%"(100), "extended"/"1.5%"(150), "reject"
//   - 阶梯命名："strict_50bps"(50), "normal_100bps"(100), "loose_150bps"(150)
func ValidatedSlippageFromBand(band string) (ValidatedSlippageBps, error) {
	switch band {
	case "0.3%", "tight", "OPEN_SLIPPAGE_BAND_TIGHT":
		return ValidatedSlippageBps{bps: SlippageBpsTight, valid: true}, nil
	case "0.5%", "normal", "strict_50bps", "OPEN_SLIPPAGE_BAND_NORMAL":
		return ValidatedSlippageBps{bps: SlippageBpsNormal, valid: true}, nil
	case "1.0%", "wide", "normal_100bps", "OPEN_SLIPPAGE_BAND_WIDE":
		return ValidatedSlippageBps{bps: SlippageBpsWide, valid: true}, nil
	case "1.5%", "extended", "loose_150bps", "OPEN_SLIPPAGE_BAND_EXTENDED":
		return ValidatedSlippageBps{bps: SlippageBpsExtended, valid: true}, nil
	case "reject", "OPEN_SLIPPAGE_BAND_REJECT":
		return ValidatedSlippageBps{}, ErrSlippageBandReject
	default:
		return ValidatedSlippageBps{}, fmt.Errorf("%w: unknown band %q", ErrInvalidSlippageBps, band)
	}
}

// ValidateBandMatchesBps 校验结构化档位与显式基点字段是否精确一致。
func ValidateBandMatchesBps(band string, bps uint32) (ValidatedSlippageBps, error) {
	fromBand, err := ValidatedSlippageFromBand(band)
	if err != nil {
		return ValidatedSlippageBps{}, err
	}
	if fromBand.bps != bps {
		return ValidatedSlippageBps{}, fmt.Errorf("%w: band=%q expects %d bps, got %d", ErrSlippageBandMismatch, band, fromBand.bps, bps)
	}
	return fromBand, nil
}

// Uint32 返回已校验的基点值；对未经构造函数创建的零值触发 panic，防止静默退化。
func (v ValidatedSlippageBps) Uint32() uint32 {
	if !v.valid {
		panic("copymath: zero-value ValidatedSlippageBps used without constructor")
	}
	return v.bps
}

// IsValid 报告当前值对象是否由合法构造函数创建。
func (v ValidatedSlippageBps) IsValid() bool {
	return v.valid
}

// EffectiveOpenSlippageBps 返回最终生效的单边不利追价上限 = min(modelCap, userCap)。
func EffectiveOpenSlippageBps(modelCap, userCap ValidatedSlippageBps) ValidatedSlippageBps {
	if modelCap.Uint32() < userCap.Uint32() {
		return modelCap
	}
	return userCap
}

// GuardReason 表示开仓滑点与防飞刀护栏的判定原因。
type GuardReason string

const (
	// GuardReasonOK 表示价格偏移位于安全区间内。
	GuardReasonOK GuardReason = "ok"
	// GuardReasonAdverseSlippageExceeded 表示正向追价不利偏移超过生效上限。
	GuardReasonAdverseSlippageExceeded GuardReason = "adverse_open_slippage_exceeded"
	// GuardReasonAntiKnifeExtremeReversal 表示反向极端插针超过防飞刀下限。
	GuardReasonAntiKnifeExtremeReversal GuardReason = "anti_knife_extreme_reversal"
)

// SlippageGuardResult 为单边不利追价 + 反向防飞刀校验结果。
type SlippageGuardResult struct {
	Allowed           bool
	Reason            GuardReason
	AdverseDriftRatio decimal.Decimal
	EffectiveMaxBps   uint32
	AntiKnifeFloorBps uint32
}

// EvaluateOpenSlippageGuard 实现多空完全对称的单边不利偏移与防接飞刀检查（实盘与回测共用）。
func EvaluateOpenSlippageGuard(
	whalePx, liveMid decimal.Decimal,
	isBuy bool,
	effectiveCap ValidatedSlippageBps,
	antiKnifeFloorBps uint32,
) (SlippageGuardResult, error) {
	if whalePx.LessThanOrEqual(decimal.Zero) || liveMid.LessThanOrEqual(decimal.Zero) {
		return SlippageGuardResult{}, fmt.Errorf("%w: whalePx=%s liveMid=%s", ErrInvalidPrice, whalePx.String(), liveMid.String())
	}
	var drift decimal.Decimal
	if isBuy {
		drift = liveMid.Sub(whalePx).Div(whalePx)
	} else {
		drift = whalePx.Sub(liveMid).Div(whalePx)
	}
	tenThousand := decimal.NewFromInt(10_000)
	maxBps := effectiveCap.Uint32()
	maxRatio := decimal.NewFromInt(int64(maxBps)).Div(tenThousand)
	minRatio := decimal.NewFromInt(int64(antiKnifeFloorBps)).Div(tenThousand).Neg()

	if drift.GreaterThan(maxRatio) {
		return SlippageGuardResult{
			Allowed:           false,
			Reason:            GuardReasonAdverseSlippageExceeded,
			AdverseDriftRatio: drift,
			EffectiveMaxBps:   maxBps,
			AntiKnifeFloorBps: antiKnifeFloorBps,
		}, nil
	}
	if drift.LessThan(minRatio) {
		return SlippageGuardResult{
			Allowed:           false,
			Reason:            GuardReasonAntiKnifeExtremeReversal,
			AdverseDriftRatio: drift,
			EffectiveMaxBps:   maxBps,
			AntiKnifeFloorBps: antiKnifeFloorBps,
		}, nil
	}
	return SlippageGuardResult{
		Allowed:           true,
		Reason:            GuardReasonOK,
		AdverseDriftRatio: drift,
		EffectiveMaxBps:   maxBps,
		AntiKnifeFloorBps: antiKnifeFloorBps,
	}, nil
}
