package hlsdk

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	secp256k1ecdsa "github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	"github.com/vmihailenco/msgpack/v5"
	"golang.org/x/crypto/sha3"
)

const (
	// CloidPrefix 为业务侧确定性 cloid 哈希前缀（零业务版本号）。
	CloidPrefix = "echelonfi:"

	l1DomainName         = "Exchange"
	l1DomainVersion      = "1"
	l1DomainChainID      = uint64(1337)
	userDomainName       = "HyperliquidSignTransaction"
	userDomainVersion    = "1"
	zeroVerifyingAddress = "0x0000000000000000000000000000000000000000"
)

var (
	// ErrInvalidPrivateKey 表示 secp256k1 私钥十六进制格式或长度非法。
	ErrInvalidPrivateKey = errors.New("hlsdk: invalid secp256k1 private key")
	// ErrInvalidAddress 表示以太坊地址格式非法。
	ErrInvalidAddress = errors.New("hlsdk: invalid ethereum address")
	// ErrInvalidAction 表示待签名动作参数非法或缺失必填字段。
	ErrInvalidAction = errors.New("hlsdk: invalid action")
	// ErrInvalidSignature 表示 ECDSA 签名组件非法。
	ErrInvalidSignature = errors.New("hlsdk: invalid signature")

	eip712DomainTypeHash = keccak256([]byte("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"))
	l1AgentTypeHash      = keccak256([]byte("Agent(string source,bytes32 connectionId)"))
	approveAgentTypeHash = keccak256([]byte("HyperliquidTransaction:ApproveAgent(string hyperliquidChain,address agentAddress,string agentName,uint64 nonce)"))
	approveBldTypeHash   = keccak256([]byte("HyperliquidTransaction:ApproveBuilderFee(string hyperliquidChain,string maxFeeRate,address builder,uint64 nonce)"))
	sendAssetTypeHash    = keccak256([]byte("HyperliquidTransaction:SendAsset(string hyperliquidChain,string destination,string sourceDex,string destinationDex,string token,string amount,string fromSubAccount,uint64 nonce)"))
	withdrawTypeHash     = keccak256([]byte("HyperliquidTransaction:Withdraw(string hyperliquidChain,string destination,string amount,uint64 time)"))
)

// Signature 表示 Hyperliquid API 要求的 ECDSA 签名组件（r/s 均带 0x 前缀且固定 66 字符，v 为 27 或 28）。
type Signature struct {
	R string `json:"r"`
	S string `json:"s"`
	V byte   `json:"v"`
}

// ParsePrivateKey 解析 32 字节十六进制 secp256k1 私钥（兼容有无 0x 前缀）。
func ParsePrivateKey(rawHex string) (*secp256k1.PrivateKey, error) {
	cleaned := strings.TrimPrefix(strings.TrimSpace(rawHex), "0x")
	cleaned = strings.TrimPrefix(cleaned, "0X")
	if len(cleaned) != 64 {
		return nil, fmt.Errorf("%w: expected 64 hex chars, got %d", ErrInvalidPrivateKey, len(cleaned))
	}
	b, err := hex.DecodeString(cleaned)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidPrivateKey, err)
	}
	var keyBytes [32]byte
	copy(keyBytes[:], b)
	// 常量时间校验私钥范围 [1, n-1]。
	var scalar secp256k1.ModNScalar
	if scalar.SetBytes(&keyBytes) != 0 || scalar.IsZero() {
		return nil, fmt.Errorf("%w: scalar out of secp256k1 curve range", ErrInvalidPrivateKey)
	}
	return secp256k1.PrivKeyFromBytes(keyBytes[:]), nil
}

// DeriveAddress 从 secp256k1 私钥推导 EIP-55 校验和以太坊地址。
func DeriveAddress(privKey *secp256k1.PrivateKey) string {
	return pubKeyToChecksumAddress(privKey.PubKey())
}

func pubKeyToChecksumAddress(pub *secp256k1.PublicKey) string {
	uncompressed := pub.SerializeUncompressed() // 65 bytes: 0x04 || X(32) || Y(32)
	hash := keccak256(uncompressed[1:])
	addrHex := hex.EncodeToString(hash[12:])
	return toChecksumAddress(addrHex)
}

func toChecksumAddress(addrHexNoPrefix string) string {
	lower := strings.ToLower(addrHexNoPrefix)
	hash := keccak256([]byte(lower))
	var out strings.Builder
	out.Grow(42)
	out.WriteString("0x")
	for i := range len(lower) {
		ch := lower[i]
		if ch >= 'a' && ch <= 'f' {
			nib := hash[i/2]
			if i%2 == 0 {
				nib >>= 4
			} else {
				nib &= 0x0f
			}
			if nib >= 8 {
				ch -= 32
			}
		}
		out.WriteByte(ch)
	}
	return out.String()
}

// L1Action 定义所有可按 msgpack 规范编码为 Hyperliquid L1 动作的接口。
type L1Action interface {
	encodeMsgpack(enc *msgpack.Encoder) error
}

// LimitOrderType 定义限价单 TIF 参数。
type LimitOrderType struct {
	TIF string `json:"tif"` // "Gtc" | "Ioc" | "Alo" | "FrontendMarket"
}

// TriggerOrderType 定义止损/止盈触发单参数。
type TriggerOrderType struct {
	IsMarket  bool   `json:"isMarket"`
	TriggerPx string `json:"triggerPx"`
	TPSL      string `json:"tpsl"` // "tp" | "sl"
}

// OrderType 描述单个订单的限价或触发类型（二选一）。
type OrderType struct {
	Limit   *LimitOrderType   `json:"limit,omitempty"`
	Trigger *TriggerOrderType `json:"trigger,omitempty"`
}

// OrderWire 描述 Hyperliquid order 动作的单笔委托（字段顺序与协议 msgpack schema 严格一致）。
type OrderWire struct {
	Asset      uint64    `json:"a"`
	IsBuy      bool      `json:"b"`
	LimitPx    string    `json:"p"`
	Size       string    `json:"s"`
	ReduceOnly bool      `json:"r"`
	Type       OrderType `json:"t"`
	Cloid      string    `json:"c,omitempty"`
}

// BuilderFee 描述下单可选附加的 Builder Fee。
type BuilderFee struct {
	Address string `json:"b"`
	Fee     uint64 `json:"f"` // 单位 0.1 bps，50 = 0.05%
}

// OrderAction 描述 Hyperliquid L1 order 动作。
type OrderAction struct {
	Orders   []OrderWire `json:"orders"`
	Grouping string      `json:"grouping"` // 默认 "na"
	Builder  *BuilderFee `json:"builder,omitempty"`
}

func (a OrderAction) encodeMsgpack(enc *msgpack.Encoder) error {
	if len(a.Orders) == 0 {
		return fmt.Errorf("%w: orders cannot be empty", ErrInvalidAction)
	}
	grouping := a.Grouping
	if grouping == "" {
		grouping = "na"
	}
	mapLen := 3
	if a.Builder != nil {
		mapLen = 4
	}
	if err := enc.EncodeMapLen(mapLen); err != nil {
		return fmt.Errorf("hlsdk: encode order map len: %w", err)
	}
	if err := encodeKVString(enc, "type", "order"); err != nil {
		return err
	}
	if err := enc.EncodeString("orders"); err != nil {
		return fmt.Errorf("hlsdk: encode orders key: %w", err)
	}
	if err := enc.EncodeArrayLen(len(a.Orders)); err != nil {
		return fmt.Errorf("hlsdk: encode orders len: %w", err)
	}
	for _, ord := range a.Orders {
		if err := encodeOrderWire(enc, ord); err != nil {
			return err
		}
	}
	if err := encodeKVString(enc, "grouping", grouping); err != nil {
		return err
	}
	if a.Builder != nil {
		if err := enc.EncodeString("builder"); err != nil {
			return fmt.Errorf("hlsdk: encode builder key: %w", err)
		}
		if err := enc.EncodeMapLen(2); err != nil {
			return fmt.Errorf("hlsdk: encode builder len: %w", err)
		}
		if err := encodeKVString(enc, "b", strings.ToLower(a.Builder.Address)); err != nil {
			return err
		}
		if err := encodeKVUint(enc, "f", a.Builder.Fee); err != nil {
			return err
		}
	}
	return nil
}

func encodeOrderWire(enc *msgpack.Encoder, ord OrderWire) error {
	fieldCount := 6
	if ord.Cloid != "" {
		fieldCount = 7
	}
	if err := enc.EncodeMapLen(fieldCount); err != nil {
		return fmt.Errorf("hlsdk: encode order wire len: %w", err)
	}
	if err := encodeKVUint(enc, "a", ord.Asset); err != nil {
		return err
	}
	if err := encodeKVBool(enc, "b", ord.IsBuy); err != nil {
		return err
	}
	if err := encodeKVString(enc, "p", ord.LimitPx); err != nil {
		return err
	}
	if err := encodeKVString(enc, "s", ord.Size); err != nil {
		return err
	}
	if err := encodeKVBool(enc, "r", ord.ReduceOnly); err != nil {
		return err
	}
	if err := enc.EncodeString("t"); err != nil {
		return fmt.Errorf("hlsdk: encode order type key: %w", err)
	}
	switch {
	case ord.Type.Limit != nil:
		if err := enc.EncodeMapLen(1); err != nil {
			return fmt.Errorf("hlsdk: encode limit wrapper len: %w", err)
		}
		if err := enc.EncodeString("limit"); err != nil {
			return fmt.Errorf("hlsdk: encode limit key: %w", err)
		}
		if err := enc.EncodeMapLen(1); err != nil {
			return fmt.Errorf("hlsdk: encode limit obj len: %w", err)
		}
		if err := encodeKVString(enc, "tif", ord.Type.Limit.TIF); err != nil {
			return err
		}
	case ord.Type.Trigger != nil:
		if err := enc.EncodeMapLen(1); err != nil {
			return fmt.Errorf("hlsdk: encode trigger wrapper len: %w", err)
		}
		if err := enc.EncodeString("trigger"); err != nil {
			return fmt.Errorf("hlsdk: encode trigger key: %w", err)
		}
		if err := enc.EncodeMapLen(3); err != nil {
			return fmt.Errorf("hlsdk: encode trigger obj len: %w", err)
		}
		if err := encodeKVBool(enc, "isMarket", ord.Type.Trigger.IsMarket); err != nil {
			return err
		}
		if err := encodeKVString(enc, "triggerPx", ord.Type.Trigger.TriggerPx); err != nil {
			return err
		}
		if err := encodeKVString(enc, "tpsl", ord.Type.Trigger.TPSL); err != nil {
			return err
		}
	default:
		return fmt.Errorf("%w: order type must specify limit or trigger", ErrInvalidAction)
	}
	if ord.Cloid != "" {
		if err := encodeKVString(enc, "c", strings.ToLower(ord.Cloid)); err != nil {
			return err
		}
	}
	return nil
}

// CancelWire 描述单条撤单目标。
type CancelWire struct {
	Asset uint64 `json:"a"`
	OID   uint64 `json:"o"`
}

// CancelAction 描述 Hyperliquid L1 cancel 动作。
type CancelAction struct {
	Cancels []CancelWire `json:"cancels"`
	Fast    bool         `json:"f,omitempty"`
}

func (a CancelAction) encodeMsgpack(enc *msgpack.Encoder) error {
	if len(a.Cancels) == 0 {
		return fmt.Errorf("%w: cancels cannot be empty", ErrInvalidAction)
	}
	mapLen := 2
	if a.Fast {
		mapLen = 3
	}
	if err := enc.EncodeMapLen(mapLen); err != nil {
		return fmt.Errorf("hlsdk: encode cancel map len: %w", err)
	}
	if err := encodeKVString(enc, "type", "cancel"); err != nil {
		return err
	}
	if err := enc.EncodeString("cancels"); err != nil {
		return fmt.Errorf("hlsdk: encode cancels key: %w", err)
	}
	if err := enc.EncodeArrayLen(len(a.Cancels)); err != nil {
		return fmt.Errorf("hlsdk: encode cancels len: %w", err)
	}
	for _, c := range a.Cancels {
		if err := enc.EncodeMapLen(2); err != nil {
			return fmt.Errorf("hlsdk: encode cancel item len: %w", err)
		}
		if err := encodeKVUint(enc, "a", c.Asset); err != nil {
			return err
		}
		if err := encodeKVUint(enc, "o", c.OID); err != nil {
			return err
		}
	}
	if a.Fast {
		if err := encodeKVBool(enc, "f", true); err != nil {
			return err
		}
	}
	return nil
}

// UpdateLeverageAction 描述 Hyperliquid L1 updateLeverage 动作。
type UpdateLeverageAction struct {
	Asset    uint64 `json:"asset"`
	IsCross  bool   `json:"isCross"`
	Leverage uint64 `json:"leverage"`
}

func (a UpdateLeverageAction) encodeMsgpack(enc *msgpack.Encoder) error {
	if a.Leverage == 0 {
		return fmt.Errorf("%w: leverage must be >= 1", ErrInvalidAction)
	}
	if err := enc.EncodeMapLen(4); err != nil {
		return fmt.Errorf("hlsdk: encode updateLeverage map len: %w", err)
	}
	if err := encodeKVString(enc, "type", "updateLeverage"); err != nil {
		return err
	}
	if err := encodeKVUint(enc, "asset", a.Asset); err != nil {
		return err
	}
	if err := encodeKVBool(enc, "isCross", a.IsCross); err != nil {
		return err
	}
	if err := encodeKVUint(enc, "leverage", a.Leverage); err != nil {
		return err
	}
	return nil
}

// CreateL1ActionHash 按 Hyperliquid L1 规范生成动作 keccak256 摘要：
// keccak256(msgpack(action) || uint64BE(nonce) || vaultMarker(0|1) || vaultAddr? || (0x00 || uint64BE(expiresAfter))?)
func CreateL1ActionHash(action L1Action, nonce uint64, vaultAddress string, expiresAfter *uint64) ([32]byte, error) {
	if action == nil {
		return [32]byte{}, fmt.Errorf("%w: nil action", ErrInvalidAction)
	}
	var buf bytes.Buffer
	enc := msgpack.NewEncoder(&buf)
	enc.UseCompactInts(true)
	if err := action.encodeMsgpack(enc); err != nil {
		return [32]byte{}, err
	}

	var nonceBytes [8]byte
	binary.BigEndian.PutUint64(nonceBytes[:], nonce)
	buf.Write(nonceBytes[:])

	if strings.TrimSpace(vaultAddress) != "" {
		addrBytes, err := parseAddressBytes(vaultAddress)
		if err != nil {
			return [32]byte{}, err
		}
		buf.WriteByte(1)
		buf.Write(addrBytes[:])
	} else {
		buf.WriteByte(0)
	}

	if expiresAfter != nil {
		buf.WriteByte(0)
		var expBytes [8]byte
		binary.BigEndian.PutUint64(expBytes[:], *expiresAfter)
		buf.Write(expBytes[:])
	}

	return keccak256Array(buf.Bytes()), nil
}

// HashL1ActionTypedData 计算 L1 Phantom Agent 的 EIP-712 最终摘要。
func HashL1ActionTypedData(actionHash [32]byte, isTestnet bool) [32]byte {
	domainSep := hashEIP712Domain(l1DomainName, l1DomainVersion, l1DomainChainID)
	source := "a"
	if isTestnet {
		source = "b"
	}
	var structBuf bytes.Buffer
	structBuf.Write(l1AgentTypeHash)
	structBuf.Write(keccak256([]byte(source)))
	structBuf.Write(actionHash[:])
	structHash := keccak256(structBuf.Bytes())
	return hashEIP712Digest(domainSep, structHash)
}

// SignL1Action 对 Hyperliquid L1 动作（Order / Cancel / UpdateLeverage）执行纯 Go 签名。
func SignL1Action(
	privKey *secp256k1.PrivateKey,
	action L1Action,
	nonce uint64,
	isTestnet bool,
	vaultAddress string,
	expiresAfter *uint64,
) ([32]byte, Signature, error) {
	if privKey == nil {
		return [32]byte{}, Signature{}, fmt.Errorf("%w: nil private key", ErrInvalidPrivateKey)
	}
	actionHash, err := CreateL1ActionHash(action, nonce, vaultAddress, expiresAfter)
	if err != nil {
		return [32]byte{}, Signature{}, err
	}
	digest := HashL1ActionTypedData(actionHash, isTestnet)
	return actionHash, signDigestCompact(privKey, digest), nil
}

// ApproveAgentAction 描述 UserSigned EIP-712 approveAgent 动作。
type ApproveAgentAction struct {
	SignatureChainID uint64
	HyperliquidChain string // "Mainnet" | "Testnet"
	AgentAddress     string
	AgentName        string
	Nonce            uint64
}

// HashApproveAgent 计算 ApproveAgent EIP-712 摘要。
func HashApproveAgent(a ApproveAgentAction) ([32]byte, error) {
	addrBytes, err := parseAddressBytes(a.AgentAddress)
	if err != nil {
		return [32]byte{}, err
	}
	domainSep := hashEIP712Domain(userDomainName, userDomainVersion, a.SignatureChainID)
	var buf bytes.Buffer
	buf.Write(approveAgentTypeHash)
	buf.Write(keccak256([]byte(a.HyperliquidChain)))
	buf.Write(encodeABIAddress(addrBytes))
	buf.Write(keccak256([]byte(a.AgentName)))
	buf.Write(encodeABIUint64(a.Nonce))
	return hashEIP712Digest(domainSep, keccak256(buf.Bytes())), nil
}

// SignApproveAgent 签名 ApproveAgent EIP-712 动作。
func SignApproveAgent(privKey *secp256k1.PrivateKey, a ApproveAgentAction) ([32]byte, Signature, error) {
	if privKey == nil {
		return [32]byte{}, Signature{}, fmt.Errorf("%w: nil private key", ErrInvalidPrivateKey)
	}
	digest, err := HashApproveAgent(a)
	if err != nil {
		return [32]byte{}, Signature{}, err
	}
	return digest, signDigestCompact(privKey, digest), nil
}

// ApproveBuilderFeeAction 描述 UserSigned EIP-712 approveBuilderFee 动作。
type ApproveBuilderFeeAction struct {
	SignatureChainID uint64
	HyperliquidChain string
	MaxFeeRate       string
	Builder          string
	Nonce            uint64
}

// HashApproveBuilderFee 计算 ApproveBuilderFee EIP-712 摘要。
func HashApproveBuilderFee(a ApproveBuilderFeeAction) ([32]byte, error) {
	addrBytes, err := parseAddressBytes(a.Builder)
	if err != nil {
		return [32]byte{}, err
	}
	domainSep := hashEIP712Domain(userDomainName, userDomainVersion, a.SignatureChainID)
	var buf bytes.Buffer
	buf.Write(approveBldTypeHash)
	buf.Write(keccak256([]byte(a.HyperliquidChain)))
	buf.Write(keccak256([]byte(a.MaxFeeRate)))
	buf.Write(encodeABIAddress(addrBytes))
	buf.Write(encodeABIUint64(a.Nonce))
	return hashEIP712Digest(domainSep, keccak256(buf.Bytes())), nil
}

// SignApproveBuilderFee 签名 ApproveBuilderFee EIP-712 动作。
func SignApproveBuilderFee(privKey *secp256k1.PrivateKey, a ApproveBuilderFeeAction) ([32]byte, Signature, error) {
	if privKey == nil {
		return [32]byte{}, Signature{}, fmt.Errorf("%w: nil private key", ErrInvalidPrivateKey)
	}
	digest, err := HashApproveBuilderFee(a)
	if err != nil {
		return [32]byte{}, Signature{}, err
	}
	return digest, signDigestCompact(privKey, digest), nil
}

// SendAssetAction 描述 UserSigned EIP-712 sendAsset 动作。
type SendAssetAction struct {
	SignatureChainID uint64
	HyperliquidChain string
	Destination      string
	SourceDex        string
	DestinationDex   string
	Token            string
	Amount           string
	FromSubAccount   string
	Nonce            uint64
}

// HashSendAsset 计算 SendAsset EIP-712 摘要。
func HashSendAsset(a SendAssetAction) ([32]byte, error) {
	domainSep := hashEIP712Domain(userDomainName, userDomainVersion, a.SignatureChainID)
	var buf bytes.Buffer
	buf.Write(sendAssetTypeHash)
	buf.Write(keccak256([]byte(a.HyperliquidChain)))
	buf.Write(keccak256([]byte(a.Destination)))
	buf.Write(keccak256([]byte(a.SourceDex)))
	buf.Write(keccak256([]byte(a.DestinationDex)))
	buf.Write(keccak256([]byte(a.Token)))
	buf.Write(keccak256([]byte(a.Amount)))
	buf.Write(keccak256([]byte(a.FromSubAccount)))
	buf.Write(encodeABIUint64(a.Nonce))
	return hashEIP712Digest(domainSep, keccak256(buf.Bytes())), nil
}

// SignSendAsset 签名 SendAsset EIP-712 动作。
func SignSendAsset(privKey *secp256k1.PrivateKey, a SendAssetAction) ([32]byte, Signature, error) {
	if privKey == nil {
		return [32]byte{}, Signature{}, fmt.Errorf("%w: nil private key", ErrInvalidPrivateKey)
	}
	digest, err := HashSendAsset(a)
	if err != nil {
		return [32]byte{}, Signature{}, err
	}
	return digest, signDigestCompact(privKey, digest), nil
}

// WithdrawAction 描述 UserSigned EIP-712 withdraw3 动作。
type WithdrawAction struct {
	SignatureChainID uint64
	HyperliquidChain string
	Destination      string
	Amount           string
	Time             uint64
}

// HashWithdraw 计算 Withdraw EIP-712 摘要。
func HashWithdraw(a WithdrawAction) ([32]byte, error) {
	domainSep := hashEIP712Domain(userDomainName, userDomainVersion, a.SignatureChainID)
	var buf bytes.Buffer
	buf.Write(withdrawTypeHash)
	buf.Write(keccak256([]byte(a.HyperliquidChain)))
	buf.Write(keccak256([]byte(a.Destination)))
	buf.Write(keccak256([]byte(a.Amount)))
	buf.Write(encodeABIUint64(a.Time))
	return hashEIP712Digest(domainSep, keccak256(buf.Bytes())), nil
}

// SignWithdraw 签名 Withdraw EIP-712 动作。
func SignWithdraw(privKey *secp256k1.PrivateKey, a WithdrawAction) ([32]byte, Signature, error) {
	if privKey == nil {
		return [32]byte{}, Signature{}, fmt.Errorf("%w: nil private key", ErrInvalidPrivateKey)
	}
	digest, err := HashWithdraw(a)
	if err != nil {
		return [32]byte{}, Signature{}, err
	}
	return digest, signDigestCompact(privKey, digest), nil
}

// RecoverAddress 从 32 字节摘要与 Signature 恢复 EIP-55 以太坊签名地址。
func RecoverAddress(digest [32]byte, sig Signature) (string, error) {
	if sig.V != 27 && sig.V != 28 {
		return "", fmt.Errorf("%w: invalid v=%d", ErrInvalidSignature, sig.V)
	}
	rBytes, err := decodeHex32(sig.R)
	if err != nil {
		return "", fmt.Errorf("%w: invalid r: %w", ErrInvalidSignature, err)
	}
	sBytes, err := decodeHex32(sig.S)
	if err != nil {
		return "", fmt.Errorf("%w: invalid s: %w", ErrInvalidSignature, err)
	}
	var compact [65]byte
	compact[0] = sig.V
	copy(compact[1:33], rBytes[:])
	copy(compact[33:65], sBytes[:])
	pub, _, err := secp256k1ecdsa.RecoverCompact(compact[:], digest[:])
	if err != nil {
		return "", fmt.Errorf("%w: recover failed: %w", ErrInvalidSignature, err)
	}
	return pubKeyToChecksumAddress(pub), nil
}

func signDigestCompact(privKey *secp256k1.PrivateKey, digest [32]byte) Signature {
	compact := secp256k1ecdsa.SignCompact(privKey, digest[:], false) // [v(27|28), r(32), s(32)]
	return Signature{
		R: "0x" + hex.EncodeToString(compact[1:33]),
		S: "0x" + hex.EncodeToString(compact[33:65]),
		V: compact[0],
	}
}

func hashEIP712Domain(name, version string, chainID uint64) [32]byte {
	var zero [20]byte
	var buf bytes.Buffer
	buf.Write(eip712DomainTypeHash)
	buf.Write(keccak256([]byte(name)))
	buf.Write(keccak256([]byte(version)))
	buf.Write(encodeABIUint64(chainID))
	buf.Write(encodeABIAddress(zero))
	return keccak256Array(buf.Bytes())
}

func hashEIP712Digest(domainSep [32]byte, structHash []byte) [32]byte {
	var buf bytes.Buffer
	buf.WriteByte(0x19)
	buf.WriteByte(0x01)
	buf.Write(domainSep[:])
	buf.Write(structHash)
	return keccak256Array(buf.Bytes())
}

func encodeABIUint64(v uint64) []byte {
	var word [32]byte
	binary.BigEndian.PutUint64(word[24:], v)
	return word[:]
}

func encodeABIAddress(addr [20]byte) []byte {
	var word [32]byte
	copy(word[12:], addr[:])
	return word[:]
}

func parseAddressBytes(addr string) ([20]byte, error) {
	cleaned := strings.TrimPrefix(strings.TrimSpace(addr), "0x")
	cleaned = strings.TrimPrefix(cleaned, "0X")
	if len(cleaned) != 40 {
		return [20]byte{}, fmt.Errorf("%w: %q", ErrInvalidAddress, addr)
	}
	b, err := hex.DecodeString(cleaned)
	if err != nil {
		return [20]byte{}, fmt.Errorf("%w: %q: %w", ErrInvalidAddress, addr, err)
	}
	var out [20]byte
	copy(out[:], b)
	return out, nil
}

func decodeHex32(s string) ([32]byte, error) {
	cleaned := strings.TrimPrefix(strings.TrimSpace(s), "0x")
	cleaned = strings.TrimPrefix(cleaned, "0X")
	if len(cleaned) != 64 {
		return [32]byte{}, errors.New("expected 64 hex chars")
	}
	b, err := hex.DecodeString(cleaned)
	if err != nil {
		return [32]byte{}, fmt.Errorf("decode hex32: %w", err)
	}
	var out [32]byte
	copy(out[:], b)
	return out, nil
}

func keccak256(data []byte) []byte {
	h := sha3.NewLegacyKeccak256()
	_, _ = h.Write(data)
	return h.Sum(nil)
}

func keccak256Array(data []byte) [32]byte {
	var out [32]byte
	copy(out[:], keccak256(data))
	return out
}

func encodeKVString(enc *msgpack.Encoder, k, v string) error {
	if err := enc.EncodeString(k); err != nil {
		return fmt.Errorf("hlsdk: encode key %q: %w", k, err)
	}
	if err := enc.EncodeString(v); err != nil {
		return fmt.Errorf("hlsdk: encode value for %q: %w", k, err)
	}
	return nil
}

func encodeKVBool(enc *msgpack.Encoder, k string, v bool) error {
	if err := enc.EncodeString(k); err != nil {
		return fmt.Errorf("hlsdk: encode key %q: %w", k, err)
	}
	if err := enc.EncodeBool(v); err != nil {
		return fmt.Errorf("hlsdk: encode bool for %q: %w", k, err)
	}
	return nil
}

func encodeKVUint(enc *msgpack.Encoder, k string, v uint64) error {
	if err := enc.EncodeString(k); err != nil {
		return fmt.Errorf("hlsdk: encode key %q: %w", k, err)
	}
	if err := enc.EncodeUint(v); err != nil {
		return fmt.Errorf("hlsdk: encode uint for %q: %w", k, err)
	}
	return nil
}
