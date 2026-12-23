package whale_ingest

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/internal/model/envelope"
	"echelonfi/internal/platform/buildinfo"
	"echelonfi/pkg/hlsdk"
	"github.com/google/uuid"
	"github.com/shopspring/decimal"
)

var evmAddrRe = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)

// NormalizeAddress 校验 EVM 地址格式并统一转为小写。
func NormalizeAddress(addr string) (string, error) {
	trimmed := strings.TrimSpace(addr)
	if !evmAddrRe.MatchString(trimmed) {
		return "", fmt.Errorf("%w: %q", ErrInvalidAddress, addr)
	}
	return strings.ToLower(trimmed), nil
}

// RouteLane 根据信号动作语义物理分流至快/慢双轨：
//   - open / add / flip_open -> fast.copy.open
//   - reduce / close / flip_close -> fast.copy.urgent
func RouteLane(kind SignalKind) SignalLane {
	switch kind {
	case SignalKindReduce, SignalKindClose, SignalKindFlipClose:
		return LaneUrgent
	case SignalKindOpen, SignalKindAdd, SignalKindFlipOpen:
		return LaneOpen
	default:
		return LaneOpen
	}
}

// IsRiskReducing 判断信号是否属于减仓/平仓/反手先平段。
func IsRiskReducing(kind SignalKind) bool {
	return RouteLane(kind) == LaneUrgent
}

// NormalizeUserFill 将 HL 原始 UserFill 归一化为 1~2 条确定性信号（反手自动拆为 flip_close + flip_open）。
// 当 source == IngestSourceWS 时，严格过滤 isSnapshot == true 与订阅前早于 skewGraceMs 的历史成交。
func NormalizeUserFill(
	network Network,
	whaleAddr string,
	raw hlsdk.UserFill,
	subscribedAtMs int64,
	ingestedAtMs int64,
	skewGraceMs int64,
	isSnapshot bool,
	source string,
) ([]NormalizedWhaleFill, bool, error) {
	if _, err := ParseNetwork(string(network)); err != nil {
		return nil, false, err
	}
	normAddr, err := NormalizeAddress(whaleAddr)
	if err != nil {
		return nil, false, err
	}

	// WS 首帧快照与订阅前历史帧一律丢弃，由窄窗 REST 回补按 sync_watermarks 精确接缝。
	if source == IngestSourceWS {
		if isSnapshot {
			return nil, true, nil
		}
		if subscribedAtMs > 0 && raw.Time < subscribedAtMs-skewGraceMs {
			return nil, true, nil
		}
	}

	px, err := decimal.NewFromString(strings.TrimSpace(raw.Px))
	if err != nil || px.LessThanOrEqual(decimal.Zero) {
		return nil, false, fmt.Errorf("whale_ingest: invalid fill px %q (tid=%d)", raw.Px, raw.TID)
	}
	sz, err := decimal.NewFromString(strings.TrimSpace(raw.Sz))
	if err != nil || sz.LessThanOrEqual(decimal.Zero) {
		return nil, false, fmt.Errorf("whale_ingest: invalid fill sz %q (tid=%d)", raw.Sz, raw.TID)
	}
	closedPnl := decimal.Zero
	if s := strings.TrimSpace(raw.ClosedPnl); s != "" {
		closedPnl, err = decimal.NewFromString(s)
		if err != nil {
			return nil, false, fmt.Errorf("whale_ingest: invalid closedPnl %q (tid=%d): %w", raw.ClosedPnl, raw.TID, err)
		}
	}
	startPos := decimal.Zero
	if s := strings.TrimSpace(raw.StartPosition); s != "" {
		if parsed, pErr := decimal.NewFromString(s); pErr == nil {
			startPos = parsed
		}
	}

	side := "sell"
	if strings.EqualFold(strings.TrimSpace(raw.Side), "B") || strings.EqualFold(strings.TrimSpace(raw.Side), "buy") {
		side = "buy"
	}

	rawBytes, err := json.Marshal(raw)
	if err != nil {
		return nil, false, fmt.Errorf("whale_ingest: marshal raw fill: %w", err)
	}

	base := NormalizedWhaleFill{
		SignalNetwork: network,
		WhaleAddress:  normAddr,
		Coin:          raw.Coin,
		SourceTID:     int64(raw.TID), //nolint:gosec // HL tid 在 int64 范围内
		OID:           int64(raw.OID), //nolint:gosec // HL oid 在 int64 范围内
		Hash:          strings.TrimSpace(raw.Hash),
		Side:          side,
		Dir:           strings.TrimSpace(raw.Dir),
		Px:            px,
		Sz:            sz,
		ClosedPnl:     closedPnl,
		Crossed:       raw.Crossed,
		SignalTimeMs:  raw.Time,
		IngestedAtMs:  ingestedAtMs,
		IngestSource:  source,
		RawPayload:    rawBytes,
	}

	// 反手拆解为先平段（leg_seq=0, urgent）与后开段（leg_seq=1, open）。
	dirLower := strings.ToLower(base.Dir)
	if strings.Contains(dirLower, "short > long") || strings.Contains(dirLower, "long > short") {
		closeSz := startPos.Abs()
		if closeSz.LessThanOrEqual(decimal.Zero) || closeSz.GreaterThanOrEqual(sz) {
			closeSz = sz
		}
		openSz := sz.Sub(closeSz)
		closeLeg := base
		closeLeg.LegSeq = 0
		closeLeg.SignalKind = SignalKindFlipClose
		closeLeg.Sz = closeSz

		legs := []NormalizedWhaleFill{closeLeg}
		if openSz.GreaterThan(decimal.Zero) {
			openLeg := base
			openLeg.LegSeq = 1
			openLeg.SignalKind = SignalKindFlipOpen
			openLeg.Sz = openSz
			openLeg.ClosedPnl = decimal.Zero
			legs = append(legs, openLeg)
		}
		return legs, false, nil
	}

	leg := base
	leg.LegSeq = 0
	leg.SignalKind = classifyNonFlipDir(dirLower, startPos, sz)
	return []NormalizedWhaleFill{leg}, false, nil
}

func classifyNonFlipDir(dirLower string, startPos, sz decimal.Decimal) SignalKind {
	switch {
	case strings.Contains(dirLower, "close"):
		rem := startPos.Abs().Sub(sz)
		if rem.GreaterThan(decimal.Zero) {
			return SignalKindReduce
		}
		return SignalKindClose
	case strings.Contains(dirLower, "open"):
		if !startPos.IsZero() {
			return SignalKindAdd
		}
		return SignalKindOpen
	case strings.Contains(dirLower, "reduce"):
		return SignalKindReduce
	case strings.Contains(dirLower, "add"):
		return SignalKindAdd
	default:
		return SignalKindOpen
	}
}

// signalEventPayload 为写入 MessageEnvelope.Payload 的确定性 JSON 事件载荷。
type signalEventPayload struct {
	SignalID       string `json:"signal_id"`
	ContractDigest string `json:"contract_digest"`
	SignalNetwork  string `json:"signal_network"`
	WhaleAddress   string `json:"whale_address"`
	Coin           string `json:"coin"`
	SourceTID      int64  `json:"source_tid"`
	LegSeq         int32  `json:"leg_seq"`
	SignalKind     string `json:"signal_kind"`
	Side           string `json:"side"`
	WhalePx        string `json:"whale_px"`
	WhaleSz        string `json:"whale_sz"`
	ClosedPnlUSDC  string `json:"closed_pnl_usdc"`
	SignalTimeMs   int64  `json:"signal_time_ms"`
	IngestedAtMs   int64  `json:"ingested_at_ms"`
	IngestSource   string `json:"ingest_source"`
	DispatchLane   string `json:"dispatch_lane"`
	Crossed        bool   `json:"crossed"`
	OID            int64  `json:"oid"`
	Hash           string `json:"hash"`
}

// BuildSignalOutboxBundle 生成单事务原子落库的 SignalPersistenceBundle：
// - 同时生成 EXEC_FAST（fast.copy.open / fast.copy.urgent）与 EVT_DOMAIN（evt.whale.fill）信封；
// - 超龄 open/add/flip_open 标记 skipped_stale，不投递 EXEC_FAST（但仍保留 evt.whale.fill 与 PG signals 留痕）；
// - 超龄 reduce/close/flip_close 仍必须投递 fast.copy.urgent 触发风控收尾。
func BuildSignalOutboxBundle(
	fill NormalizedWhaleFill,
	contractDigest string,
	schemaFingerprint string,
	staleThresholdMs int64,
	nowMs int64,
) (SignalPersistenceBundle, error) {
	lane := RouteLane(fill.SignalKind)
	isStale := staleThresholdMs > 0 && nowMs-fill.SignalTimeMs > staleThresholdMs
	skipFast := isStale && !IsRiskReducing(fill.SignalKind)

	dispatchStatus := DispatchStatusQueued
	if skipFast {
		dispatchStatus = DispatchStatusSkippedStale
	}

	cd := ensureDigest16(contractDigest)
	fp := ensureDigest16(schemaFingerprint)

	payloadStruct := signalEventPayload{
		SignalID:       DeterministicSignalID(fill),
		ContractDigest: cd,
		SignalNetwork:  string(fill.SignalNetwork),
		WhaleAddress:   fill.WhaleAddress,
		Coin:           fill.Coin,
		SourceTID:      fill.SourceTID,
		LegSeq:         fill.LegSeq,
		SignalKind:     string(fill.SignalKind),
		Side:           fill.Side,
		WhalePx:        fill.Px.String(),
		WhaleSz:        fill.Sz.String(),
		ClosedPnlUSDC:  fill.ClosedPnl.String(),
		SignalTimeMs:   fill.SignalTimeMs,
		IngestedAtMs:   fill.IngestedAtMs,
		IngestSource:   fill.IngestSource,
		DispatchLane:   string(lane),
		Crossed:        fill.Crossed,
		OID:            fill.OID,
		Hash:           fill.Hash,
	}
	payloadBytes, err := json.Marshal(payloadStruct)
	if err != nil {
		return SignalPersistenceBundle{}, fmt.Errorf("whale_ingest: marshal signal payload: %w", err)
	}

	records := make([]OutboxRecord, 0, 2)
	primaryID := ""
	if !skipFast {
		fastRec, fastErr := buildEnvelopeOutboxRecord(
			deterministicEventID(fill, string(lane)),
			StreamExecFast,
			string(lane),
			cd,
			fp,
			payloadBytes,
			nowMs,
			fill.SignalNetwork,
		)
		if fastErr != nil {
			return SignalPersistenceBundle{}, fastErr
		}
		primaryID = fastRec.EventID
		records = append(records, fastRec)
	}

	evtRec, evtErr := buildEnvelopeOutboxRecord(
		deterministicEventID(fill, SubjectWhaleFillEvent),
		StreamEvtDomain,
		SubjectWhaleFillEvent,
		cd,
		fp,
		payloadBytes,
		nowMs,
		fill.SignalNetwork,
	)
	if evtErr != nil {
		return SignalPersistenceBundle{}, evtErr
	}
	records = append(records, evtRec)

	return SignalPersistenceBundle{
		Fill:              fill,
		DispatchLane:      lane,
		DispatchStatus:    dispatchStatus,
		ContractDigest:    cd,
		SchemaFingerprint: fp,
		PrimaryOutboxID:   primaryID,
		OutboxRecords:     records,
	}, nil
}

func buildEnvelopeOutboxRecord(
	eventID string,
	streamName string,
	subject string,
	contractDigest string,
	schemaFP string,
	payload []byte,
	nowMs int64,
	signalNetwork Network,
) (OutboxRecord, error) {
	envMsg := &internalpb.MessageEnvelope{
		MessageId:         eventID,
		ContentType:       "application/json",
		SchemaFingerprint: schemaFP,
		ProducedAtMs:      nowMs,
		ProducerBuildSha:  buildinfo.GitSHA,
		Caps:              []string{"signal_network:" + string(signalNetwork)},
		Payload:           payload,
	}
	envBytes, err := envelope.Marshal(envMsg)
	if err != nil {
		return OutboxRecord{}, fmt.Errorf("whale_ingest: marshal envelope for %s: %w", subject, err)
	}
	headersBytes, err := json.Marshal(map[string]string{
		"X-Signal-Network": string(signalNetwork),
		"X-Subject":        subject,
	})
	if err != nil {
		return OutboxRecord{}, fmt.Errorf("whale_ingest: marshal outbox headers: %w", err)
	}
	return OutboxRecord{
		EventID:           eventID,
		StreamName:        streamName,
		Subject:           subject,
		ContractDigest:    contractDigest,
		SchemaFingerprint: schemaFP,
		ContentType:       "application/x-protobuf",
		HeadersJSON:       headersBytes,
		PayloadPB:         envBytes,
	}, nil
}

// DeterministicSignalID 基于唯一业务键生成跨消息确定性 signal_id，供 EXEC_FAST 下游校验与幂等关联。
func DeterministicSignalID(fill NormalizedWhaleFill) string {
	key := fmt.Sprintf("signal|%s|%s|%s|%d|%d",
		fill.SignalNetwork,
		fill.WhaleAddress,
		fill.Coin,
		fill.SourceTID,
		fill.LegSeq,
	)
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte(key)).String()
}

func deterministicEventID(fill NormalizedWhaleFill, subject string) string {
	key := fmt.Sprintf("%s|%s|%s|%d|%d|%s",
		fill.SignalNetwork,
		fill.WhaleAddress,
		fill.Coin,
		fill.SourceTID,
		fill.LegSeq,
		subject,
	)
	return uuid.NewSHA1(uuid.NameSpaceOID, []byte(key)).String()
}
