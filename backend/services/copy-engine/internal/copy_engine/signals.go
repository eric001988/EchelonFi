// Package copy_engine 实现无锁进程、基于 PG engine.position_epochs 协调的实盘跟单执行器。
// 严禁直连 L4 account-vault，严禁保留进程内资金锁或持仓 Map，严禁将平仓信号送入决策模型。
package copy_engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"echelonfi/internal/model/envelope"
	"echelonfi/pkg/copymath"
	"github.com/shopspring/decimal"
)

// Network 表示信号或执行所属的 Hyperliquid 网络枚举（零业务版本号）。
type Network string

const (
	NetworkMainnet Network = "mainnet"
	NetworkTestnet Network = "testnet"
)

// ValidateNetwork 校验并规范化网络字符串。
func ValidateNetwork(raw string) (Network, error) {
	switch Network(strings.ToLower(strings.TrimSpace(raw))) {
	case NetworkMainnet:
		return NetworkMainnet, nil
	case NetworkTestnet:
		return NetworkTestnet, nil
	default:
		return "", fmt.Errorf("%w: %q", ErrInvalidNetwork, raw)
	}
}

// 消费轨路由 Subject 与 Durable Consumer 名称（零业务版本号）。
const (
	StreamExecFast      = "EXEC_FAST"
	LaneUrgent          = "fast.copy.urgent"
	LaneOpen            = "fast.copy.open"
	ConsumerNameUrgent  = "copy-engine-urgent"
	ConsumerNameOpen    = "copy-engine-open"
	SubjectIsolatedRec  = "evt.isolated.ready_to_reclaim"
	SubjectOrderExecEvt = "evt.order.executed"
	SubjectRiskAuditEvt = "audit.risk.change"
)

// RiskReducingKind 细分紧急风控/缩减风险动作语义。
type RiskReducingKind string

const (
	RiskReducingReduce       RiskReducingKind = "reduce"
	RiskReducingClose        RiskReducingKind = "close"
	RiskReducingFlipClose    RiskReducingKind = "flip_close"
	RiskReducingManualClose  RiskReducingKind = "manual_close"
	RiskReducingCircuitBreak RiskReducingKind = "circuit_break"
)

// OpenKind 细分新增敞口动作语义。
type OpenKind string

const (
	OpenKindOpen     OpenKind = "open"
	OpenKindAdd      OpenKind = "add"
	OpenKindFlipOpen OpenKind = "flip_open"
)

// SignalSide 表示买卖方向。
type SignalSide string

const (
	SideBuy  SignalSide = "buy"
	SideSell SignalSide = "sell"
)

var (
	// ErrInvalidNetwork 表示网络枚举非法。
	ErrInvalidNetwork = errors.New("copy_engine: invalid network")
	// ErrInvalidSignal 表示信号字段缺失、金额非正或方向非法。
	ErrInvalidSignal = errors.New("copy_engine: invalid signal payload")
	// ErrWrongSignalLane 表示信号类型与消费轨不匹配（例如开仓进入 urgent 或平仓进入 open）。
	ErrWrongSignalLane = errors.New("copy_engine: signal kind does not match lane")
)

// ExecutionLaneSignal 密封标记接口（仅本包可实现）。
type ExecutionLaneSignal interface {
	executionLaneSignal()
	GetSignalID() string
	GetSignalNetwork() Network
	GetWhaleAddress() string
	GetCoin() string
	GetSignalTimeMs() int64
	GetContractDigest() string
}

// RiskReducingSignal 只能由 fast.copy.urgent 反序列化构造。
// 在编译期与 OpenSignal 物理隔离，绝对禁止传入 DecisionEvaluator。
type RiskReducingSignal struct {
	SignalID       string
	SignalNetwork  Network
	WhaleAddress   string
	Coin           string
	SourceTID      int64
	LegSeq         uint32
	Kind           RiskReducingKind
	WhaleSide      SignalSide
	WhalePx        decimal.Decimal
	WhaleSz        decimal.Decimal
	SignalTimeMs         int64
	ContractDigest       string
	TargetSubscriptionID string
}

func (RiskReducingSignal) executionLaneSignal() {}

func (s RiskReducingSignal) GetSignalID() string        { return s.SignalID }
func (s RiskReducingSignal) GetSignalNetwork() Network  { return s.SignalNetwork }
func (s RiskReducingSignal) GetWhaleAddress() string    { return s.WhaleAddress }
func (s RiskReducingSignal) GetCoin() string            { return s.Coin }
func (s RiskReducingSignal) GetSignalTimeMs() int64     { return s.SignalTimeMs }
func (s RiskReducingSignal) GetContractDigest() string  { return s.ContractDigest }

// OpenSignal 只能由 fast.copy.open 反序列化构造，允许进入无锁两阶段决策评估。
type OpenSignal struct {
	SignalID       string
	SignalNetwork  Network
	WhaleAddress   string
	Coin           string
	SourceTID      int64
	LegSeq         uint32
	Kind           OpenKind
	WhaleSide      SignalSide
	WhalePx        decimal.Decimal
	WhaleSz        decimal.Decimal
	SignalTimeMs   int64
	ContractDigest string
	// 可选：由 decision-worker 预评估回流时携带的决策结果。
	Decision *OpenDecisionResult
}

func (OpenSignal) executionLaneSignal() {}

func (s OpenSignal) GetSignalID() string       { return s.SignalID }
func (s OpenSignal) GetSignalNetwork() Network { return s.SignalNetwork }
func (s OpenSignal) GetWhaleAddress() string   { return s.WhaleAddress }
func (s OpenSignal) GetCoin() string           { return s.Coin }
func (s OpenSignal) GetSignalTimeMs() int64    { return s.SignalTimeMs }
func (s OpenSignal) GetContractDigest() string { return s.ContractDigest }

// wireSignalPayload 是从 EXEC_FAST 消息体解析的外部传输结构（仅入口校验一次）。
// 同时兼容 copy_engine 标准嵌套格式与 decision_worker 扁平格式（signal_action/final_action/...）。
type wireSignalPayload struct {
	SignalID       string               `json:"signal_id"`
	SignalNetwork  string               `json:"signal_network"`
	WhaleAddress   string               `json:"whale_address"`
	Coin           string               `json:"coin"`
	SourceTID      int64                `json:"source_tid"`
	LegSeq         uint32               `json:"leg_seq"`
	Kind           string               `json:"signal_kind"`
	SignalAction   string               `json:"signal_action,omitempty"`
	Side           string               `json:"side"`
	WhalePx        json.RawMessage      `json:"whale_px"`
	WhaleSz        json.RawMessage      `json:"whale_sz"`
	SignalTimeMs   int64                `json:"signal_time_ms"`
	ContractDigest string `json:"contract_digest"`
	SubscriptionID string `json:"subscription_id,omitempty"`
	Decision       *wireDecisionPayload `json:"decision,omitempty"`

	// 兼容 decision_worker OpenCopyOrderEvent 扁平字段。
	DecisionID          string  `json:"decision_id,omitempty"`
	FinalAction         string  `json:"final_action,omitempty"`
	SlippageBand        string  `json:"slippage_band,omitempty"`
	MaxOpenSlippageBps  uint32  `json:"max_open_slippage_bps,omitempty"`
	SizeMultiplier      float64 `json:"size_multiplier,omitempty"`
	DegradedToRuleLayer bool    `json:"degraded_to_rule_layer,omitempty"`
}

func (w wireSignalPayload) effectiveKind() string {
	if k := strings.TrimSpace(w.Kind); k != "" {
		return k
	}
	return strings.TrimSpace(w.SignalAction)
}

func (w wireSignalPayload) effectiveDecision() *wireDecisionPayload {
	if w.Decision != nil {
		return w.Decision
	}
	if strings.TrimSpace(w.DecisionID) == "" && strings.TrimSpace(w.FinalAction) == "" {
		return nil
	}
	action := strings.ToLower(strings.TrimSpace(w.FinalAction))
	if action == "" {
		action = "follow"
	} else if action == "follow_reduced" || action == "follow_normal" || action == "reduce" {
		action = "follow"
	}
	var factor string
	if w.SizeMultiplier > 0 {
		factor = decimal.NewFromFloat(w.SizeMultiplier).String()
	}
	return &wireDecisionPayload{
		DecisionID:          w.DecisionID,
		Action:              action,
		SlippageBand:        w.SlippageBand,
		MaxOpenSlippageBps:  w.MaxOpenSlippageBps,
		PositionSizeFactor:  factor,
		DegradedToRuleLayer: w.DegradedToRuleLayer,
	}
}

func parseFlexibleDecimal(raw json.RawMessage) (decimal.Decimal, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return decimal.Zero, errors.New("empty decimal")
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return decimal.Zero, err
		}
		return decimal.NewFromString(strings.TrimSpace(s))
	}
	return decimal.NewFromString(trimmed)
}

type wireDecisionPayload struct {
	DecisionID          string `json:"decision_id"`
	Action              string `json:"action"`
	SlippageBand        string `json:"slippage_band"`
	MaxOpenSlippageBps  uint32 `json:"max_open_slippage_bps"`
	PositionSizeFactor  string `json:"position_size_factor,omitempty"`
	DegradedToRuleLayer bool   `json:"degraded_to_rule_layer,omitempty"`
	Reason              string `json:"reason,omitempty"`
}

// DecodeUrgentSignal 严格从 fast.copy.urgent 载荷构造 RiskReducingSignal。
// 若载荷为 open/add/flip_open 等新增敞口类型，立即返回 ErrWrongSignalLane。
func DecodeUrgentSignal(raw []byte) (RiskReducingSignal, error) {
	wire, err := decodeWireSignal(raw)
	if err != nil {
		return RiskReducingSignal{}, err
	}
	kindRaw := wire.effectiveKind()
	kind, ok := parseRiskReducingKind(kindRaw)
	if !ok {
		return RiskReducingSignal{}, fmt.Errorf("%w: lane=%s got kind=%q", ErrWrongSignalLane, LaneUrgent, kindRaw)
	}
	px, sz, net, side, err := validateCommonWireFields(wire)
	if err != nil {
		return RiskReducingSignal{}, err
	}
	return RiskReducingSignal{
		SignalID:       strings.TrimSpace(wire.SignalID),
		SignalNetwork:  net,
		WhaleAddress:   strings.ToLower(strings.TrimSpace(wire.WhaleAddress)),
		Coin:           strings.TrimSpace(wire.Coin),
		SourceTID:      wire.SourceTID,
		LegSeq:         wire.LegSeq,
		Kind:           kind,
		WhaleSide:      side,
		WhalePx:        px,
		WhaleSz:        sz,
		SignalTimeMs:         wire.SignalTimeMs,
		ContractDigest:       strings.TrimSpace(wire.ContractDigest),
		TargetSubscriptionID: strings.TrimSpace(wire.SubscriptionID),
	}, nil
}

// DecodeOpenSignal 严格从 fast.copy.open 载荷构造 OpenSignal。
// 若载荷为 reduce/close/flip_close/manual_close/circuit_break，立即返回 ErrWrongSignalLane。
func DecodeOpenSignal(raw []byte) (OpenSignal, error) {
	wire, err := decodeWireSignal(raw)
	if err != nil {
		return OpenSignal{}, err
	}
	kindRaw := wire.effectiveKind()
	kind, ok := parseOpenKind(kindRaw)
	if !ok {
		return OpenSignal{}, fmt.Errorf("%w: lane=%s got kind=%q", ErrWrongSignalLane, LaneOpen, kindRaw)
	}
	px, sz, net, side, err := validateCommonWireFields(wire)
	if err != nil {
		return OpenSignal{}, err
	}
	sig := OpenSignal{
		SignalID:       strings.TrimSpace(wire.SignalID),
		SignalNetwork:  net,
		WhaleAddress:   strings.ToLower(strings.TrimSpace(wire.WhaleAddress)),
		Coin:           strings.TrimSpace(wire.Coin),
		SourceTID:      wire.SourceTID,
		LegSeq:         wire.LegSeq,
		Kind:           kind,
		WhaleSide:      side,
		WhalePx:        px,
		WhaleSz:        sz,
		SignalTimeMs:   wire.SignalTimeMs,
		ContractDigest: strings.TrimSpace(wire.ContractDigest),
	}
	if decWire := wire.effectiveDecision(); decWire != nil {
		dec, decErr := parseWireDecision(decWire)
		if decErr != nil {
			return OpenSignal{}, decErr
		}
		sig.Decision = &dec
	}
	return sig, nil
}

// decodeWireSignal 兼容直接 JSON 载荷与 protobuf MessageEnvelope 包装的 JSON 载荷。
func decodeWireSignal(raw []byte) (wireSignalPayload, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return wireSignalPayload{}, fmt.Errorf("%w: empty payload", ErrInvalidSignal)
	}
	payloadBytes := raw
	if trimmed[0] != '{' {
		envMsg, err := envelope.Unmarshal(raw)
		if err != nil {
			return wireSignalPayload{}, fmt.Errorf("%w: unmarshal envelope: %w", ErrInvalidSignal, err)
		}
		payloadBytes = envMsg.GetPayload()
	}
	var wire wireSignalPayload
	if err := json.Unmarshal(payloadBytes, &wire); err != nil {
		return wireSignalPayload{}, fmt.Errorf("%w: unmarshal json: %w", ErrInvalidSignal, err)
	}
	return wire, nil
}

func validateCommonWireFields(w wireSignalPayload) (decimal.Decimal, decimal.Decimal, Network, SignalSide, error) {
	if strings.TrimSpace(w.SignalID) == "" || strings.TrimSpace(w.WhaleAddress) == "" || strings.TrimSpace(w.Coin) == "" {
		return decimal.Zero, decimal.Zero, "", "", fmt.Errorf("%w: signal_id, whale_address and coin are required", ErrInvalidSignal)
	}
	net, err := ValidateNetwork(w.SignalNetwork)
	if err != nil {
		return decimal.Zero, decimal.Zero, "", "", err
	}
	var side SignalSide
	switch SignalSide(strings.ToLower(strings.TrimSpace(w.Side))) {
	case SideBuy:
		side = SideBuy
	case SideSell:
		side = SideSell
	default:
		return decimal.Zero, decimal.Zero, "", "", fmt.Errorf("%w: invalid side %q", ErrInvalidSignal, w.Side)
	}
	px, err := parseFlexibleDecimal(w.WhalePx)
	if err != nil || !px.GreaterThan(decimal.Zero) {
		return decimal.Zero, decimal.Zero, "", "", fmt.Errorf("%w: invalid whale_px %s", ErrInvalidSignal, string(w.WhalePx))
	}
	sz, err := parseFlexibleDecimal(w.WhaleSz)
	if err != nil || !sz.GreaterThan(decimal.Zero) {
		return decimal.Zero, decimal.Zero, "", "", fmt.Errorf("%w: invalid whale_sz %s", ErrInvalidSignal, string(w.WhaleSz))
	}
	return px, sz, net, side, nil
}

func parseRiskReducingKind(raw string) (RiskReducingKind, bool) {
	switch RiskReducingKind(strings.ToLower(strings.TrimSpace(raw))) {
	case RiskReducingReduce:
		return RiskReducingReduce, true
	case RiskReducingClose:
		return RiskReducingClose, true
	case RiskReducingFlipClose:
		return RiskReducingFlipClose, true
	case RiskReducingManualClose:
		return RiskReducingManualClose, true
	case RiskReducingCircuitBreak:
		return RiskReducingCircuitBreak, true
	default:
		return "", false
	}
}

func parseOpenKind(raw string) (OpenKind, bool) {
	switch OpenKind(strings.ToLower(strings.TrimSpace(raw))) {
	case OpenKindOpen:
		return OpenKindOpen, true
	case OpenKindAdd:
		return OpenKindAdd, true
	case OpenKindFlipOpen:
		return OpenKindFlipOpen, true
	default:
		return "", false
	}
}

func parseWireDecision(d *wireDecisionPayload) (OpenDecisionResult, error) {
	action := strings.ToLower(strings.TrimSpace(d.Action))
	switch action {
	case "skip":
		return OpenDecisionResult{
			DecisionID:          strings.TrimSpace(d.DecisionID),
			Follow:              false,
			DegradedToRuleLayer: d.DegradedToRuleLayer,
			Reason:              strings.TrimSpace(d.Reason),
		}, nil
	case "follow":
		factor := decimal.NewFromInt(1)
		if rawFactor := strings.TrimSpace(d.PositionSizeFactor); rawFactor != "" {
			parsed, err := decimal.NewFromString(rawFactor)
			if err != nil || !parsed.GreaterThan(decimal.Zero) {
				return OpenDecisionResult{}, fmt.Errorf("%w: invalid position_size_factor %q", ErrInvalidSignal, d.PositionSizeFactor)
			}
			factor = parsed
		}
		if d.DegradedToRuleLayer {
			return OpenDecisionResult{
				DecisionID:          strings.TrimSpace(d.DecisionID),
				Follow:              true,
				PositionSizeFactor:  factor,
				DegradedToRuleLayer: true,
				Reason:              strings.TrimSpace(d.Reason),
			}, nil
		}
		validated, err := copymath.ValidateBandMatchesBps(strings.TrimSpace(d.SlippageBand), d.MaxOpenSlippageBps)
		if err != nil {
			if errors.Is(err, copymath.ErrSlippageBandReject) {
				return OpenDecisionResult{
					DecisionID: strings.TrimSpace(d.DecisionID),
					Follow:     false,
					Reason:     "slippage_band_reject",
				}, nil
			}
			return OpenDecisionResult{}, fmt.Errorf("validate decision slippage: %w", err)
		}
		return OpenDecisionResult{
			DecisionID:          strings.TrimSpace(d.DecisionID),
			Follow:              true,
			ModelSlippageCap:    validated,
			HasModelSlippageCap: true,
			PositionSizeFactor:  factor,
			Reason:              strings.TrimSpace(d.Reason),
		}, nil
	default:
		return OpenDecisionResult{}, fmt.Errorf("%w: invalid decision action %q", ErrInvalidSignal, d.Action)
	}
}

// SignalFeatureBundle 描述信号级不可变客观特征包（同一信号扇出多个订阅时只构建一次，只读共享）。
type SignalFeatureBundle struct {
	SignalID      string
	SignalNetwork Network
	WhaleAddress  string
	Coin          string
	WhalePx       decimal.Decimal
	WhaleSz       decimal.Decimal
	WhaleEquity   decimal.Decimal
	WhaleMargin   decimal.Decimal
	AssemblerHash string
	BuiltAt       time.Time
}

// SubRiskProfile 描述单订阅传入决策评估器的用户风控画像。
type SubRiskProfile struct {
	SubscriptionID      string
	RiskPreference      string
	MaxLeverage         int32
	MaxOpenSlippageBps  uint32
	MaxSingleMarginRat  decimal.Decimal
	DecisionEnabled     bool
}

// OpenDecisionResult 描述开仓/加仓的决策评估结果。
type OpenDecisionResult struct {
	DecisionID          string
	Follow              bool
	ModelSlippageCap    copymath.ValidatedSlippageBps
	HasModelSlippageCap bool
	PositionSizeFactor  decimal.Decimal
	DegradedToRuleLayer bool
	Reason              string
}

// SignalFeatureBuilder 按 signal_id 单次构建不可变客观特征包。
type SignalFeatureBuilder interface {
	Build(ctx context.Context, sig OpenSignal) (*SignalFeatureBundle, error)
}

// DecisionEvaluator 在函数签名上严格只接收 OpenSignal，编译器永久阻断平仓误调 LLM。
type DecisionEvaluator interface {
	EvaluateOpen(ctx context.Context, sig OpenSignal, bundle *SignalFeatureBundle, sub SubRiskProfile) (OpenDecisionResult, error)
}

// SubscriptionView 描述与 engine.subscriptions 对齐的只读活跃订阅快照。
type SubscriptionView struct {
	ID                   string
	UserID               string
	CopyAccountID        string
	CopyAccountAddress   string
	WhaleAddress         string
	SignalNetwork        Network
	ExecutionNetwork     Network
	Status               string
	CopyMode             string
	FollowDirection      string
	FixedMarginUSDC      decimal.Decimal
	ProportionalRatio    decimal.Decimal
	MaxLeverage          int32
	MaxSingleMarginRatio decimal.Decimal
	MaxOpenSlippageBps   uint32
	AntiKnifeFloorBps    uint32
	StopLossPct          decimal.Decimal
	TakeProfitPct        *decimal.Decimal
	DailyMaxLossPct      decimal.Decimal
	RiskPreference       string
	DecisionEnabled      bool
	AllowEarlyReduce     bool
	// CoinAccountRoutes 为可选的同币冲突隔离子账户路由：coin -> IsolatedAccountRoute。
	// 若无冲突默认直连主账户（CopyAccountID / CopyAccountAddress）。
	CoinAccountRoutes map[string]IsolatedAccountRoute
	ConfigDigest      string
}

// IsolatedAccountRoute 描述同币冲突时的隔离子账户路由目标。
type IsolatedAccountRoute struct {
	AccountID   string
	AccountAddr string
}

// EffectiveOrderSide 根据订阅跟单方向（forward 正向 / reverse 反向）计算实际下单方向。
func EffectiveOrderSide(whaleSide SignalSide, followDirection string) SignalSide {
	if strings.EqualFold(strings.TrimSpace(followDirection), "reverse") {
		if whaleSide == SideBuy {
			return SideSell
		}
		if whaleSide == SideSell {
			return SideBuy
		}
	}
	return whaleSide
}

// ResolveExecutionAccount 根据币种冲突路由决定本次下单账户。
// 无冲突默认直连主账户。
func (s SubscriptionView) ResolveExecutionAccount(coin string) (accountID, accountAddr string, isolated bool) {
	if route, ok := s.CoinAccountRoutes[coin]; ok && strings.TrimSpace(route.AccountID) != "" && strings.TrimSpace(route.AccountAddr) != "" {
		return strings.TrimSpace(route.AccountID), strings.ToLower(strings.TrimSpace(route.AccountAddr)), true
	}
	return strings.TrimSpace(s.CopyAccountID), strings.ToLower(strings.TrimSpace(s.CopyAccountAddress)), false
}

// SubscriptionStore 定义订阅查询与隔离路由更新的最小接口（对齐 engine_subscriptions.sql）。
type SubscriptionStore interface {
	ListActiveSubscriptionsBySignalWhale(ctx context.Context, signalNetwork Network, whaleAddr string) ([]SubscriptionView, error)
	ListRiskReducingSubscriptionsBySignalWhale(ctx context.Context, signalNetwork Network, whaleAddr string) ([]SubscriptionView, error)
	GetSubscriptionByID(ctx context.Context, subscriptionID string) (SubscriptionView, bool, error)
	UpdateSubscriptionCoinRoutes(ctx context.Context, subscriptionID string, routes map[string]IsolatedAccountRoute) error
}
