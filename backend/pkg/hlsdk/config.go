package hlsdk

import (
	"errors"
	"fmt"
	"strings"

	"github.com/shopspring/decimal"
)

// NetworkMode 表示 Hyperliquid 网络类型。
type NetworkMode string

const (
	// NetworkMainnet 为 Hyperliquid 主网。
	NetworkMainnet NetworkMode = "mainnet"
	// NetworkTestnet 为 Hyperliquid 测试网。
	NetworkTestnet NetworkMode = "testnet"

	// MainnetAPIURL 为主网固定 REST 地址。
	MainnetAPIURL = "https://api.hyperliquid.xyz"
	// MainnetWSURL 为主网固定 WebSocket 地址。
	MainnetWSURL = "wss://api.hyperliquid.xyz/ws"
	// TestnetAPIURL 为测试网固定 REST 地址。
	TestnetAPIURL = "https://api.hyperliquid-testnet.xyz"
	// TestnetWSURL 为测试网固定 WebSocket 地址。
	TestnetWSURL = "wss://api.hyperliquid-testnet.xyz/ws"

	// MainnetSignatureChainID 为主网 UserSigned EIP-712 链 ID（Arbitrum One）。
	MainnetSignatureChainID uint64 = 42161
	// TestnetSignatureChainID 为测试网 UserSigned EIP-712 链 ID（Arbitrum Sepolia）。
	TestnetSignatureChainID uint64 = 421614

	// MinOrderNotionalUSDC 为 Hyperliquid 最小订单名义价值（USDC）。
	MinOrderNotionalUSDC = "10"

	// HIP3AssetIndexBase 为 HIP-3 builder-deployed 永续 DEX 资产索引起始偏移。
	HIP3AssetIndexBase uint64 = 100_000
	// HIP3DexIndexStride 为每个 HIP-3 DEX 的资产索引步长。
	HIP3DexIndexStride uint64 = 10_000
)

var (
	// ErrFormat 表示价格、数量或金额无法按 Hyperliquid 规则格式化。
	ErrFormat = errors.New("hlsdk: invalid decimal format")
	// ErrMinNotional 表示订单名义价值低于最小要求。
	ErrMinNotional = errors.New("hlsdk: order notional below minimum")
	// ErrAssetNotFound 表示元数据中未找到指定币种。
	ErrAssetNotFound = errors.New("hlsdk: asset not found in metadata")
)

// NetworkConfig 描述 Hyperliquid 公共协议端点与链标识。
type NetworkConfig struct {
	Network          NetworkMode
	IsTestnet        bool
	HyperliquidChain string
	SignatureChainID uint64
	APIURL           string
	WSURL            string
}

// GetNetworkConfig 返回指定网络的公共端点与链配置。
func GetNetworkConfig(network NetworkMode) NetworkConfig {
	if network == NetworkMainnet {
		return NetworkConfig{
			Network:          NetworkMainnet,
			IsTestnet:        false,
			HyperliquidChain: "Mainnet",
			SignatureChainID: MainnetSignatureChainID,
			APIURL:           MainnetAPIURL,
			WSURL:            MainnetWSURL,
		}
	}
	return NetworkConfig{
		Network:          NetworkTestnet,
		IsTestnet:        true,
		HyperliquidChain: "Testnet",
		SignatureChainID: TestnetSignatureChainID,
		APIURL:           TestnetAPIURL,
		WSURL:            TestnetWSURL,
	}
}

// MarketType 表示市场类型（perp 或 spot）。
type MarketType string

const (
	// MarketPerp 为永续合约市场（最大小数位 6 - szDecimals）。
	MarketPerp MarketType = "perp"
	// MarketSpot 为现货市场（最大小数位 8 - szDecimals）。
	MarketSpot MarketType = "spot"
)

// FormatPrice 严格按 Hyperliquid tick 规则（与 @nktkas/hyperliquid formatPrice 一致）格式化价格：
//   - 向下截断（ROUND_DOWN）
//   - 最大小数位：perp 为 6 - szDecimals，spot 为 8 - szDecimals（下限 0）
//   - 非整数最多保留 5 位有效数字（整数豁免 5 位有效数字限制）
func FormatPrice(price string, szDecimals int32, market MarketType) (string, error) {
	if szDecimals < 0 {
		return "", fmt.Errorf("%w: negative szDecimals %d", ErrFormat, szDecimals)
	}
	d, err := decimal.NewFromString(strings.TrimSpace(price))
	if err != nil {
		return "", fmt.Errorf("%w: invalid price %q: %w", ErrFormat, price, err)
	}
	if d.LessThanOrEqual(decimal.Zero) {
		return "", fmt.Errorf("%w: price %q must be positive", ErrFormat, price)
	}

	baseMax := int32(6)
	if market == MarketSpot {
		baseMax = 8
	}
	maxDecimals := baseMax - szDecimals
	if maxDecimals < 0 {
		maxDecimals = 0
	}

	res := d.RoundDown(maxDecimals)
	if !res.IsInteger() {
		res = truncateSignificantDigits(res, 5)
	}
	if res.IsZero() {
		return "", fmt.Errorf("%w: price %q truncated to zero", ErrFormat, price)
	}
	return res.String(), nil
}

// FormatSize 按 Hyperliquid lot 规则向下截断数量至 szDecimals 位小数。
func FormatSize(size string, szDecimals int32) (string, error) {
	if szDecimals < 0 {
		return "", fmt.Errorf("%w: negative szDecimals %d", ErrFormat, szDecimals)
	}
	d, err := decimal.NewFromString(strings.TrimSpace(size))
	if err != nil {
		return "", fmt.Errorf("%w: invalid size %q: %w", ErrFormat, size, err)
	}
	if d.LessThanOrEqual(decimal.Zero) {
		return "", fmt.Errorf("%w: size %q must be positive", ErrFormat, size)
	}
	res := d.RoundDown(szDecimals)
	if res.IsZero() {
		return "", fmt.Errorf("%w: size %q truncated to zero", ErrFormat, size)
	}
	return res.String(), nil
}

// NormalizeUSDCAmount 将 USDC 金额向下截断为最多 6 位小数。
func NormalizeUSDCAmount(amount string) (string, error) {
	d, err := decimal.NewFromString(strings.TrimSpace(amount))
	if err != nil {
		return "", fmt.Errorf("%w: invalid USDC amount %q: %w", ErrFormat, amount, err)
	}
	if d.LessThanOrEqual(decimal.Zero) {
		return "", fmt.Errorf("%w: USDC amount %q must be positive", ErrFormat, amount)
	}
	res := d.RoundDown(6)
	if res.IsZero() {
		return "", fmt.Errorf("%w: USDC amount %q below 1e-6", ErrFormat, amount)
	}
	return res.String(), nil
}

// AssertMinOrderNotional 校验订单名义价值不低于最小要求（默认 10 USDC）。
func AssertMinOrderNotional(px, sz, minNotionalUSDC string) (decimal.Decimal, error) {
	p, err := decimal.NewFromString(strings.TrimSpace(px))
	if err != nil {
		return decimal.Zero, fmt.Errorf("%w: invalid price %q: %w", ErrFormat, px, err)
	}
	s, err := decimal.NewFromString(strings.TrimSpace(sz))
	if err != nil {
		return decimal.Zero, fmt.Errorf("%w: invalid size %q: %w", ErrFormat, sz, err)
	}
	minN := minNotionalUSDC
	if strings.TrimSpace(minN) == "" {
		minN = MinOrderNotionalUSDC
	}
	minDec, err := decimal.NewFromString(minN)
	if err != nil {
		return decimal.Zero, fmt.Errorf("%w: invalid minNotional %q: %w", ErrFormat, minN, err)
	}
	notional := p.Mul(s)
	if notional.LessThan(minDec) {
		return notional, fmt.Errorf("%w: notional=%s < min=%s", ErrMinNotional, notional.String(), minDec.String())
	}
	return notional, nil
}

// truncateSignificantDigits 将正数 decimal 向下截断为至多 sigFigs 位有效数字。
func truncateSignificantDigits(d decimal.Decimal, sigFigs int32) decimal.Decimal {
	if d.IsZero() || sigFigs <= 0 {
		return d
	}
	// 利用十进制整数系数与指数精确计算位数，零浮点精度损失。
	coeff := d.Coefficient()
	exp := d.Exponent()
	digits := coeff.String()
	nDigits := int32(len(digits)) //nolint:gosec // decimal 有效数字位数远小于 int32 上限
	if nDigits <= sigFigs {
		return d
	}
	shift := nDigits - sigFigs
	targetPlaces := -(exp + shift)
	if targetPlaces < 0 {
		// 整数部分高位截断：例如 123456 截断 5 位 -> 123450。
		factor := decimal.New(1, -targetPlaces)
		return d.Div(factor).Floor().Mul(factor)
	}
	return d.RoundDown(targetPlaces)
}

// ResolvedPerpAsset 描述原生或 HIP-3 DEX 解析后的永续币种元数据。
type ResolvedPerpAsset struct {
	Coin        string
	Dex         string // "" 为原生主永续 DEX
	AssetIndex  uint64
	SzDecimals  int32
	PxDecimals  int32
	MaxLeverage int
	IsDelisted  bool
}

// ComputeHIP3AssetIndex 按 Hyperliquid 协议规则计算 HIP-3 DEX 永续资产索引。
// dexIdx 为 perpDexs 数组中该 DEX 的 1-based 索引（0 号元素固定为 null 原生主 DEX）。
func ComputeHIP3AssetIndex(dexIdx, localIdx uint64) uint64 {
	if dexIdx == 0 {
		return localIdx
	}
	return HIP3AssetIndexBase + dexIdx*HIP3DexIndexStride + localIdx
}
