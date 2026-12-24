package copy_engine

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	commonpb "echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/model/mq"
	"echelonfi/internal/platform/hmacauth"
	"echelonfi/internal/platform/lifecycle"
	"echelonfi/internal/platform/metrics"
	"echelonfi/pkg/copymath"
	"echelonfi/pkg/hlsdk"
	"github.com/shopspring/decimal"
)

// --- 内存测试替身（仅用于单元测试，严禁进入生产代码） ---

type memEpochStore struct {
	mu    sync.Mutex
	rows  map[string]EpochState
	nowFn func() time.Time
}

func newMemEpochStore(nowFn func() time.Time) *memEpochStore {
	return &memEpochStore{rows: make(map[string]EpochState), nowFn: nowFn}
}

func epochKey(net Network, addr, coin string) string {
	return string(net) + "|" + strings.ToLower(addr) + "|" + coin
}

func (s *memEpochStore) EnsurePositionEpochRow(_ context.Context, execNet Network, accountAddr, coin string) (EpochState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := epochKey(execNet, accountAddr, coin)
	row, ok := s.rows[k]
	if !ok {
		row = EpochState{ExecutionNetwork: execNet, AccountAddr: strings.ToLower(accountAddr), Coin: coin}
		s.rows[k] = row
	}
	return row, nil
}

func (s *memEpochStore) ReadObservedOpenEpoch(_ context.Context, execNet Network, accountAddr, coin string) (EpochState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := epochKey(execNet, accountAddr, coin)
	return s.rows[k], nil
}

func (s *memEpochStore) AcquireOpenFenceIfFresh(_ context.Context, execNet Network, accountAddr, coin, ownerID string, observedOpenEpoch int64, ttl time.Duration) (LeaseHandle, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := epochKey(execNet, accountAddr, coin)
	row := s.rows[k]
	now := s.nowFn()
	if row.OpenEpoch != observedOpenEpoch || row.PendingRiskCnt != 0 {
		return LeaseHandle{}, false, nil
	}
	if !row.LeaseExpiresAt.IsZero() && row.LeaseExpiresAt.After(now) {
		return LeaseHandle{}, false, nil
	}
	row.FenceToken++
	row.LeaseOwner = ownerID
	row.LeaseExpiresAt = now.Add(ttl)
	s.rows[k] = row
	return LeaseHandle{
		ExecutionNetwork: execNet,
		AccountAddr:      strings.ToLower(accountAddr),
		Coin:             coin,
		OpenEpoch:        row.OpenEpoch,
		PendingRiskCnt:   row.PendingRiskCnt,
		FenceToken:       row.FenceToken,
		OwnerID:          ownerID,
		ExpiresAt:        row.LeaseExpiresAt,
	}, true, nil
}

func (s *memEpochStore) AcquireRiskReducingFence(_ context.Context, execNet Network, accountAddr, coin, ownerID string, ttl time.Duration) (LeaseHandle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := epochKey(execNet, accountAddr, coin)
	row := s.rows[k]
	row.ExecutionNetwork = execNet
	row.AccountAddr = strings.ToLower(accountAddr)
	row.Coin = coin
	row.OpenEpoch++
	row.PendingRiskCnt++
	row.FenceToken++
	now := s.nowFn()
	if row.LeaseExpiresAt.IsZero() || !row.LeaseExpiresAt.After(now) || row.LeaseOwner == ownerID {
		row.LeaseOwner = ownerID
		row.LeaseExpiresAt = now.Add(ttl)
	}
	s.rows[k] = row
	return LeaseHandle{
		ExecutionNetwork: execNet,
		AccountAddr:      strings.ToLower(accountAddr),
		Coin:             coin,
		OpenEpoch:        row.OpenEpoch,
		PendingRiskCnt:   row.PendingRiskCnt,
		FenceToken:       row.FenceToken,
		OwnerID:          ownerID,
		ExpiresAt:        row.LeaseExpiresAt,
	}, nil
}

func (s *memEpochStore) RenewEpochLease(_ context.Context, handle LeaseHandle, ttl time.Duration) (LeaseHandle, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := epochKey(handle.ExecutionNetwork, handle.AccountAddr, handle.Coin)
	row := s.rows[k]
	if row.LeaseOwner != handle.OwnerID || row.FenceToken != handle.FenceToken {
		return LeaseHandle{}, ErrFenceLost
	}
	row.LeaseExpiresAt = s.nowFn().Add(ttl)
	s.rows[k] = row
	handle.ExpiresAt = row.LeaseExpiresAt
	return handle, nil
}

func (s *memEpochStore) ReleaseEpochLease(_ context.Context, handle LeaseHandle, decrementPendingRisk bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := epochKey(handle.ExecutionNetwork, handle.AccountAddr, handle.Coin)
	row := s.rows[k]
	if row.LeaseOwner != handle.OwnerID || row.FenceToken != handle.FenceToken {
		return ErrFenceLost
	}
	row.LeaseOwner = ""
	row.LeaseExpiresAt = time.Time{}
	if decrementPendingRisk && row.PendingRiskCnt > 0 {
		row.PendingRiskCnt--
	}
	s.rows[k] = row
	return nil
}

func (s *memEpochStore) DecrementPendingRiskCount(_ context.Context, execNet Network, accountAddr, coin string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := epochKey(execNet, accountAddr, coin)
	row := s.rows[k]
	if row.PendingRiskCnt > 0 {
		row.PendingRiskCnt--
	}
	s.rows[k] = row
	return nil
}

type memOrderStore struct {
	mu     sync.Mutex
	byID   map[string]OrderRecord
	byCl   map[string]string
	seq    int64
	onSave func(OrderRecord)
}

func newMemOrderStore() *memOrderStore {
	return &memOrderStore{byID: make(map[string]OrderRecord), byCl: make(map[string]string)}
}

func (s *memOrderStore) InsertOrder(_ context.Context, p InsertOrderParams) (OrderRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	id := "ord-" + decimal.NewFromInt(s.seq).String()
	rec := OrderRecord{
		ID:                   id,
		SubscriptionID:       p.SubscriptionID,
		SignalID:             p.SignalID,
		ExecutionNetwork:     p.ExecutionNetwork,
		AccountAddr:          strings.ToLower(p.AccountAddr),
		Coin:                 p.Coin,
		Leg:                  p.Leg,
		LegSeq:               p.LegSeq,
		Side:                 p.Side,
		OrderType:            p.OrderType,
		ReduceOnly:           p.ReduceOnly,
		Cloid:                strings.ToLower(p.Cloid),
		ObservedOpenEpoch:    p.ObservedOpenEpoch,
		EffectiveSlippageBps: p.EffectiveSlippageBps,
		SlippageSource:       p.SlippageSource,
		LimitPx:              p.LimitPx,
		RequestedSz:          p.RequestedSz,
		Status:               p.Status,
		CrossNetworkMode:     p.CrossNetworkMode,
		ConfigDigest:         p.ConfigDigest,
		DecisionID:           p.DecisionID,
	}
	s.byID[id] = rec
	s.byCl[rec.Cloid] = id
	return rec, nil
}

func (s *memOrderStore) GetOrderByCloid(_ context.Context, cloid string) (OrderRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.byCl[strings.ToLower(cloid)]
	if !ok {
		return OrderRecord{}, errors.New("not found")
	}
	return s.byID[id], nil
}

func (s *memOrderStore) RecordOrderSubmitting(_ context.Context, p RecordOrderSubmittingParams) (OrderRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.byID[p.OrderID]
	if !ok || rec.Status != p.ExpectedStatus {
		return OrderRecord{}, ErrOrderCASConflict
	}
	ft := p.FenceToken
	exp := p.ExpiresAfterMs
	rec.Status = OrderStatusSubmitting
	rec.FenceToken = &ft
	rec.ExpiresAfterMs = &exp
	s.byID[p.OrderID] = rec
	if s.onSave != nil {
		s.onSave(rec)
	}
	return rec, nil
}

func (s *memOrderStore) AdvanceOrderStatusCAS(_ context.Context, p AdvanceOrderCASParams) (OrderRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec, ok := s.byID[p.OrderID]
	if !ok || rec.Status != p.ExpectedStatus {
		return OrderRecord{}, ErrOrderCASConflict
	}
	rec.Status = p.NextStatus
	if p.HLOid != nil {
		rec.HLOid = p.HLOid
	}
	if p.FilledSz != nil {
		rec.FilledSz = *p.FilledSz
	}
	if p.AvgFillPx != nil {
		rec.AvgFillPx = p.AvgFillPx
	}
	if p.ErrorCode != "" {
		rec.ErrorCode = p.ErrorCode
	}
	if p.ErrorMessage != "" {
		rec.ErrorMessage = p.ErrorMessage
	}
	s.byID[p.OrderID] = rec
	return rec, nil
}

func (s *memOrderStore) ListPendingVerifyOrders(_ context.Context, execNet Network, accountAddr, coin string) ([]OrderRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []OrderRecord
	for _, r := range s.byID {
		if r.ExecutionNetwork == execNet && r.AccountAddr == strings.ToLower(accountAddr) && r.Coin == coin &&
			(r.Status == OrderStatusSubmitting || r.Status == OrderStatusSubmittedPendingVerify) {
			out = append(out, r)
		}
	}
	return out, nil
}

type memSubStore struct {
	mu   sync.Mutex
	subs []SubscriptionView
}

func (s *memSubStore) ListActiveSubscriptionsBySignalWhale(_ context.Context, signalNetwork Network, whaleAddr string) ([]SubscriptionView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []SubscriptionView
	for _, sub := range s.subs {
		if sub.SignalNetwork == signalNetwork && strings.EqualFold(sub.WhaleAddress, whaleAddr) && sub.Status == "active" {
			out = append(out, sub)
		}
	}
	return out, nil
}

func (s *memSubStore) ListRiskReducingSubscriptionsBySignalWhale(_ context.Context, signalNetwork Network, whaleAddr string) ([]SubscriptionView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []SubscriptionView
	for _, sub := range s.subs {
		if sub.SignalNetwork == signalNetwork && strings.EqualFold(sub.WhaleAddress, whaleAddr) &&
			(sub.Status == "active" || sub.Status == "paused" || sub.Status == "circuit_broken") {
			out = append(out, sub)
		}
	}
	return out, nil
}

func (s *memSubStore) GetSubscriptionByID(_ context.Context, subscriptionID string) (SubscriptionView, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sub := range s.subs {
		if sub.ID == subscriptionID {
			return sub, true, nil
		}
	}
	return SubscriptionView{}, false, nil
}

func (s *memSubStore) UpdateSubscriptionCoinRoutes(_ context.Context, subscriptionID string, routes map[string]IsolatedAccountRoute) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.subs {
		if s.subs[i].ID == subscriptionID {
			s.subs[i].CoinAccountRoutes = routes
		}
	}
	return nil
}

type memAllocStore struct {
	mu   sync.Mutex
	recs map[string]AllocationRecord
}

func newMemAllocStore() *memAllocStore {
	return &memAllocStore{recs: make(map[string]AllocationRecord)}
}

func allocKey(net Network, addr, coin, subID string) string {
	return string(net) + "|" + strings.ToLower(addr) + "|" + coin + "|" + subID
}

func (s *memAllocStore) UpsertPositionAllocation(_ context.Context, rec AllocationRecord) (AllocationRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rec.AccountAddr = strings.ToLower(rec.AccountAddr)
	s.recs[allocKey(rec.ExecutionNetwork, rec.AccountAddr, rec.Coin, rec.SubscriptionID)] = rec
	return rec, nil
}

func (s *memAllocStore) SumAllocationsByAccountCoin(_ context.Context, execNet Network, accountAddr, coin string) (decimal.Decimal, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sum := decimal.Zero
	for _, r := range s.recs {
		if r.ExecutionNetwork == execNet && r.AccountAddr == strings.ToLower(accountAddr) && r.Coin == coin {
			sum = sum.Add(r.AllocatedSzi)
		}
	}
	return sum, nil
}

func (s *memAllocStore) ListOpenAllocationsByAccount(_ context.Context, execNet Network, accountAddr string) ([]AllocationRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []AllocationRecord
	for _, r := range s.recs {
		if r.ExecutionNetwork == execNet && r.AccountAddr == strings.ToLower(accountAddr) && !r.AllocatedSzi.IsZero() {
			out = append(out, r)
		}
	}
	return out, nil
}

func (s *memAllocStore) ZeroAllocationsForExternalClose(_ context.Context, execNet Network, accountAddr, coin string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, r := range s.recs {
		if r.ExecutionNetwork == execNet && r.AccountAddr == strings.ToLower(accountAddr) && r.Coin == coin {
			r.AllocatedSzi = decimal.Zero
			r.DriftReason = "external_close_detected"
			s.recs[k] = r
		}
	}
	return nil
}

type memRepairStore struct {
	mu    sync.Mutex
	tasks map[string]StopLossRepairTask
	seq   int64
}

func newMemRepairStore() *memRepairStore {
	return &memRepairStore{tasks: make(map[string]StopLossRepairTask)}
}

func (s *memRepairStore) InsertStopLossRepairTask(_ context.Context, p InsertStopLossRepairParams) (StopLossRepairTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	id := "sl-" + decimal.NewFromInt(s.seq).String()
	t := StopLossRepairTask{
		ID:               id,
		ExecutionNetwork: p.ExecutionNetwork,
		SubscriptionID:   p.SubscriptionID,
		AccountAddr:      strings.ToLower(p.AccountAddr),
		Coin:             p.Coin,
		SourceOrderID:    p.SourceOrderID,
		RemainingSz:      p.RemainingSz,
		TargetStopPx:     p.TargetStopPx,
		Side:             p.Side,
		Status:           RepairStatusPending,
		MaxAttempts:      DefaultMaxStopLossAttempts,
		LastError:        p.LastError,
	}
	s.tasks[id] = t
	return t, nil
}

func (s *memRepairStore) ClaimStopLossRepairTasks(_ context.Context, limit int32) ([]StopLossRepairTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []StopLossRepairTask
	for id, t := range s.tasks {
		if t.Status == RepairStatusPending && int32(len(out)) < limit {
			t.Status = RepairStatusProcessing
			t.AttemptCount++
			s.tasks[id] = t
			out = append(out, t)
		}
	}
	return out, nil
}

func (s *memRepairStore) ResolveStopLossRepairTask(_ context.Context, taskID string, status StopLossRepairStatus, restoredCloid string) (StopLossRepairTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.tasks[taskID]
	t.Status = status
	t.RestoredCloid = restoredCloid
	t.LastError = ""
	s.tasks[taskID] = t
	return t, nil
}

func (s *memRepairStore) RetryOrEscalateStopLossRepairTask(_ context.Context, taskID, lastErr string, _ int32) (StopLossRepairTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.tasks[taskID]
	t.LastError = lastErr
	if t.AttemptCount >= t.MaxAttempts {
		t.Status = RepairStatusEscalatedEmergency
	} else {
		t.Status = RepairStatusPending
	}
	s.tasks[taskID] = t
	return t, nil
}

func (s *memRepairStore) ListPendingRepairTasks(_ context.Context, limit int32) ([]StopLossRepairTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []StopLossRepairTask
	for _, t := range s.tasks {
		if (t.Status == RepairStatusPending || t.Status == RepairStatusProcessing) && int32(len(out)) < limit {
			out = append(out, t)
		}
	}
	return out, nil
}

type memReclaimStore struct {
	mu    sync.Mutex
	tasks map[string]ReclaimTask
	seq   int64
}

func newMemReclaimStore() *memReclaimStore {
	return &memReclaimStore{tasks: make(map[string]ReclaimTask)}
}

func (s *memReclaimStore) InsertReclaimTask(_ context.Context, p InsertReclaimParams) (ReclaimTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	id := "rc-" + decimal.NewFromInt(s.seq).String()
	t := ReclaimTask{
		ID:                   id,
		ExecutionNetwork:     p.ExecutionNetwork,
		UserID:               p.UserID,
		SourceAccountID:      p.SourceAccountID,
		SourceAccountAddress: strings.ToLower(p.SourceAccountAddress),
		TargetFundingAddress: strings.ToLower(p.TargetFundingAddress),
		TriggerOrderID:       p.TriggerOrderID,
		IdempotencyKey:       p.IdempotencyKey,
		Status:               ReclaimStatusPending,
		MaxAttempts:          DefaultMaxReclaimAttempts,
	}
	s.tasks[id] = t
	return t, nil
}

func (s *memReclaimStore) ClaimReclaimTasks(_ context.Context, limit int32) ([]ReclaimTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []ReclaimTask
	for id, t := range s.tasks {
		if t.Status == ReclaimStatusPending && int32(len(out)) < limit {
			t.Status = ReclaimStatusInProgress
			t.AttemptCount++
			s.tasks[id] = t
			out = append(out, t)
		}
	}
	return out, nil
}

func (s *memReclaimStore) CompleteReclaimTask(_ context.Context, taskID string, status ReclaimStatus, amount *decimal.Decimal, txHash string) (ReclaimTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.tasks[taskID]
	t.Status = status
	t.ReclaimedAmountUSDC = amount
	t.TransferTxHash = txHash
	s.tasks[taskID] = t
	return t, nil
}

func (s *memReclaimStore) RetryOrEscalateReclaimTask(_ context.Context, taskID, lastErr string, _ int32) (ReclaimTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.tasks[taskID]
	t.LastError = lastErr
	if t.AttemptCount >= t.MaxAttempts {
		t.Status = ReclaimStatusManualRequired
	} else {
		t.Status = ReclaimStatusPending
	}
	s.tasks[taskID] = t
	return t, nil
}

type outboxEvent struct {
	EventID string
	Stream  string
	Subject string
	Payload []byte
}

type memOutbox struct {
	mu     sync.Mutex
	events []outboxEvent
}

func (o *memOutbox) EnqueueOutbox(_ context.Context, eventID, streamName, subject, _ string, payload []byte) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.events = append(o.events, outboxEvent{EventID: eventID, Stream: streamName, Subject: subject, Payload: payload})
	return nil
}

type fakeSigner struct {
	mu            sync.Mutex
	placed        []PlaceOrderRequest
	placeFn       func(PlaceOrderRequest) (HLPlaceResponse, error)
	orderStatusFn func(cloid string) (HLOrderStatus, error)
	canceled      []string
	snapshot      HLAccountSnapshot
}

func (s *fakeSigner) SignAndPlaceOrder(_ context.Context, req PlaceOrderRequest) (HLPlaceResponse, error) {
	s.mu.Lock()
	s.placed = append(s.placed, req)
	fn := s.placeFn
	s.mu.Unlock()
	if fn != nil {
		return fn(req)
	}
	oid := int64(1001)
	px := req.LimitPx
	return HLPlaceResponse{Accepted: true, Filled: true, HLOid: &oid, FilledSz: req.Size, AvgFillPx: &px}, nil
}

func (s *fakeSigner) QueryOrderStatus(_ context.Context, _ Network, _, cloid string) (HLOrderStatus, error) {
	if s.orderStatusFn != nil {
		return s.orderStatusFn(cloid)
	}
	return HLOrderStatus{State: HLOrderStateUnknown}, nil
}

func (s *fakeSigner) CancelByCloid(_ context.Context, _ Network, _, _, cloid string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.canceled = append(s.canceled, cloid)
	return nil
}

func (s *fakeSigner) FetchClearinghouseState(_ context.Context, _ Network, _ string) (HLAccountSnapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapshot, nil
}

type fakePrices struct {
	mid   decimal.Decimal
	asset hlsdk.ResolvedPerpAsset
}

func (p fakePrices) MidPrice(_ context.Context, _ Network, _ string) (decimal.Decimal, bool, error) {
	return p.mid, true, nil
}

func (p fakePrices) ResolveAsset(_ context.Context, _ Network, _ string) (hlsdk.ResolvedPerpAsset, bool, error) {
	return p.asset, true, nil
}

type fakeVetoCounter struct {
	mu     sync.Mutex
	counts map[string]int
}

func (c *fakeVetoCounter) IncrementCloseVeto(_ context.Context, net Network, addr, coin string) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.counts == nil {
		c.counts = make(map[string]int)
	}
	k := epochKey(net, addr, coin)
	c.counts[k]++
	return c.counts[k], nil
}

func (c *fakeVetoCounter) ResetCloseVeto(_ context.Context, net Network, addr, coin string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.counts, epochKey(net, addr, coin))
	return nil
}

type alwaysDeferVeto struct{}

func (alwaysDeferVeto) ShouldDeferClose(_ context.Context, _ RiskReducingSignal, _ SubscriptionView) (bool, string, error) {
	return true, "temp_spread_wide", nil
}

type fakeMsg struct {
	id      string
	subject string
	payload []byte
	acked   atomic.Bool
	naked   atomic.Bool
	done    chan struct{}
	once    sync.Once
}

func newFakeMsg(id, subject string, payload []byte) *fakeMsg {
	return &fakeMsg{id: id, subject: subject, payload: payload, done: make(chan struct{})}
}

func (m *fakeMsg) ID() string                          { return m.id }
func (m *fakeMsg) Subject() string                     { return m.subject }
func (m *fakeMsg) Payload() []byte                     { return m.payload }
func (m *fakeMsg) InProgress(_ context.Context) error  { return nil }
func (m *fakeMsg) Ack(_ context.Context) error {
	m.acked.Store(true)
	m.once.Do(func() { close(m.done) })
	return nil
}
func (m *fakeMsg) Nak(_ context.Context) error {
	m.naked.Store(true)
	m.once.Do(func() { close(m.done) })
	return nil
}

type fakeConsumer struct {
	ch       chan mq.Message
	draining atomic.Bool
}

func newFakeConsumer(buf int) *fakeConsumer {
	return &fakeConsumer{ch: make(chan mq.Message, buf)}
}

func (c *fakeConsumer) Fetch(ctx context.Context, _ int) ([]mq.Message, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case m := <-c.ch:
		return []mq.Message{m}, nil
	}
}

func (c *fakeConsumer) Drain(_ context.Context) error {
	c.draining.Store(true)
	return nil
}

type blockingDecision struct {
	started chan struct{}
	release chan struct{}
}

func (d *blockingDecision) EvaluateOpen(ctx context.Context, _ OpenSignal, _ *SignalFeatureBundle, _ SubRiskProfile) (OpenDecisionResult, error) {
	select {
	case d.started <- struct{}{}:
	default:
	}
	select {
	case <-d.release:
		capBps, _ := copymath.NewValidatedSlippageBps(copymath.SlippageBpsNormal)
		return OpenDecisionResult{
			DecisionID:          "dec-1",
			Follow:              true,
			ModelSlippageCap:    capBps,
			HasModelSlippageCap: true,
			PositionSizeFactor:  decimal.NewFromInt(1),
		}, nil
	case <-ctx.Done():
		return OpenDecisionResult{}, ctx.Err()
	}
}

func baseSub() SubscriptionView {
	return SubscriptionView{
		ID:                   "sub-1",
		UserID:               "user-1",
		CopyAccountID:        "acct-main",
		CopyAccountAddress:   "0x1111111111111111111111111111111111111111",
		WhaleAddress:         "0x2222222222222222222222222222222222222222",
		SignalNetwork:        NetworkMainnet,
		ExecutionNetwork:     NetworkTestnet,
		Status:               "active",
		CopyMode:             "fixed_margin",
		FixedMarginUSDC:      decimal.NewFromInt(50),
		ProportionalRatio:    decimal.NewFromInt(1),
		MaxLeverage:          5,
		MaxSingleMarginRatio: decimal.RequireFromString("0.2500"),
		MaxOpenSlippageBps:   50,
		AntiKnifeFloorBps:    200,
		StopLossPct:          decimal.RequireFromString("0.05"),
		DailyMaxLossPct:      decimal.RequireFromString("0.1"),
		RiskPreference:       "balanced",
		DecisionEnabled:      true,
		ConfigDigest:         "0123456789abcdef",
	}
}

func sealTestAgentKey(t *testing.T, keyID string, kek []byte, aad, plaintext []byte) string {
	t.Helper()
	block, err := aes.NewCipher(kek)
	if err != nil {
		t.Fatalf("new cipher: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("new gcm: %v", err)
	}
	nonce := make([]byte, gcmNonceSize)
	if _, err = io.ReadFull(rand.Reader, nonce); err != nil {
		t.Fatalf("nonce: %v", err)
	}
	sealed := append([]byte(nil), nonce...)
	sealed = gcm.Seal(sealed, nonce, plaintext, aad)
	return envelopePrefix + ":" + keyID + ":" + base64.RawURLEncoding.EncodeToString(sealed)
}

// --- 单元测试 ---

func TestSignalTypeIsolationAndLaneValidation(t *testing.T) {
	openRaw, _ := json.Marshal(map[string]any{
		"signal_id":      "sig-open",
		"signal_network": "mainnet",
		"whale_address":  "0x2222222222222222222222222222222222222222",
		"coin":           "BTC",
		"signal_kind":    "open",
		"side":           "buy",
		"whale_px":       "90000",
		"whale_sz":       "0.5",
	})
	closeRaw, _ := json.Marshal(map[string]any{
		"signal_id":      "sig-close",
		"signal_network": "mainnet",
		"whale_address":  "0x2222222222222222222222222222222222222222",
		"coin":           "BTC",
		"signal_kind":    "close",
		"side":           "sell",
		"whale_px":       "91000",
		"whale_sz":       "0.5",
	})

	if _, err := DecodeUrgentSignal(openRaw); !errors.Is(err, ErrWrongSignalLane) {
		t.Fatalf("expected ErrWrongSignalLane for open on urgent lane, got %v", err)
	}
	if _, err := DecodeOpenSignal(closeRaw); !errors.Is(err, ErrWrongSignalLane) {
		t.Fatalf("expected ErrWrongSignalLane for close on open lane, got %v", err)
	}

	openSig, err := DecodeOpenSignal(openRaw)
	if err != nil {
		t.Fatalf("DecodeOpenSignal failed: %v", err)
	}
	closeSig, err := DecodeUrgentSignal(closeRaw)
	if err != nil {
		t.Fatalf("DecodeUrgentSignal failed: %v", err)
	}
	var _ ExecutionLaneSignal = openSig
	var _ ExecutionLaneSignal = closeSig
	if openSig.Kind != OpenKindOpen || closeSig.Kind != RiskReducingClose {
		t.Fatalf("unexpected decoded kinds: open=%s close=%s", openSig.Kind, closeSig.Kind)
	}
}

func TestFastLaneNeverBlockedBySlowOpenDecision(t *testing.T) {
	now := time.Now()
	epochs := newMemEpochStore(func() time.Time { return now })
	orders := newMemOrderStore()
	subs := &memSubStore{subs: []SubscriptionView{baseSub()}}
	signer := &fakeSigner{
		snapshot: HLAccountSnapshot{
			AccountValue:    decimal.NewFromInt(1000),
			Withdrawable:    decimal.NewFromInt(1000),
			PositionsByCoin: map[string]HLPositionSnapshot{"BTC": {Coin: "BTC", Szi: decimal.RequireFromString("0.01"), EntryPx: decimal.NewFromInt(90000)}},
		},
	}
	dec := &blockingDecision{started: make(chan struct{}, 1), release: make(chan struct{})}
	urgentCons := newFakeConsumer(4)
	openCons := newFakeConsumer(4)

	eng := NewEngine(Config{
		InstanceID:     "eng-test",
		OpenPoolSize:   1,
		UrgentPoolSize: 2,
		DrainTimeout:   2 * time.Second,
	}, Dependencies{
		Epochs:         epochs,
		Orders:         orders,
		Subscriptions:  subs,
		Allocations:    newMemAllocStore(),
		Outbox:         &memOutbox{},
		Signer:         signer,
		Prices:         fakePrices{mid: decimal.NewFromInt(90000), asset: hlsdk.ResolvedPerpAsset{Coin: "BTC", AssetIndex: 0, SzDecimals: 5}},
		Decision:       dec,
		UrgentConsumer: urgentCons,
		OpenConsumer:   openCons,
		Now:            func() time.Time { return now },
	}, slog.New(slog.DiscardHandler))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- eng.Run(ctx) }()

	openPayload, _ := json.Marshal(map[string]any{
		"signal_id": "sig-open-slow", "signal_network": "mainnet",
		"whale_address": "0x2222222222222222222222222222222222222222",
		"coin": "BTC", "signal_kind": "open", "side": "buy", "whale_px": "90000", "whale_sz": "0.1",
	})
	closePayload, _ := json.Marshal(map[string]any{
		"signal_id": "sig-close-fast", "signal_network": "mainnet",
		"whale_address": "0x2222222222222222222222222222222222222222",
		"coin": "BTC", "signal_kind": "close", "side": "sell", "whale_px": "90000", "whale_sz": "0.1",
	})
	openMsg := newFakeMsg("m-open", LaneOpen, openPayload)
	closeMsg := newFakeMsg("m-close", LaneUrgent, closePayload)

	openCons.ch <- openMsg
	<-dec.started // 确认开仓轨已卡在慢速决策评估中

	// 在开仓完全阻塞期间投入快轨平仓信号，必须在极短时间内完成！
	urgentCons.ch <- closeMsg
	select {
	case <-closeMsg.done:
		if !closeMsg.acked.Load() {
			t.Fatalf("expected urgent close message acked")
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("urgent close was blocked by slow open decision")
	}

	// 放行迟到的开仓决策：因 open_epoch 已被平仓递增，必须零上链并计入 openAborted！
	close(dec.release)
	<-openMsg.done
	if eng.openAborted.Load() != 1 {
		t.Fatalf("expected stale open aborted=1, got %d", eng.openAborted.Load())
	}
	signer.mu.Lock()
	placedCount := len(signer.placed)
	signer.mu.Unlock()
	if placedCount != 1 {
		t.Fatalf("expected only 1 order (close) placed, got %d", placedCount)
	}
	if !signer.placed[0].ReduceOnly {
		t.Fatalf("expected placed order to be reduceOnly close")
	}
	cancel()
	<-done
}

func TestFenceConcurrentProtectionAndOrderBeforeSubmit(t *testing.T) {
	now := time.Now()
	epochs := newMemEpochStore(func() time.Time { return now })
	orders := newMemOrderStore()
	var savedBeforeHTTP bool
	var signer *fakeSigner
	orders.onSave = func(rec OrderRecord) {
		signer.mu.Lock()
		defer signer.mu.Unlock()
		if len(signer.placed) == 0 && rec.Status == OrderStatusSubmitting && rec.Cloid != "" && rec.ExpiresAfterMs != nil {
			savedBeforeHTTP = true
		}
	}
	signer = &fakeSigner{
		snapshot: HLAccountSnapshot{AccountValue: decimal.NewFromInt(1000), Withdrawable: decimal.NewFromInt(1000)},
	}
	sub := baseSub()
	exec := NewExecutor(ExecutorConfig{OwnerID: "e1"}, ExecutorDeps{
		Fences: epochs, Orders: orders, Signer: signer,
		Prices: fakePrices{mid: decimal.NewFromInt(90000), asset: hlsdk.ResolvedPerpAsset{Coin: "BTC", AssetIndex: 0, SzDecimals: 5}},
		Now:    func() time.Time { return now },
	})

	row, _ := epochs.EnsurePositionEpochRow(context.Background(), sub.ExecutionNetwork, sub.CopyAccountAddress, "BTC")
	lease, ok, err := epochs.AcquireOpenFenceIfFresh(context.Background(), sub.ExecutionNetwork, sub.CopyAccountAddress, "BTC", "e1", row.OpenEpoch, DefaultLeaseTTL)
	if err != nil || !ok {
		t.Fatalf("acquire open lease failed: ok=%v err=%v", ok, err)
	}
	// 并发测试：另一笔 open 无法抢占已持有租约。
	if _, ok2, _ := epochs.AcquireOpenFenceIfFresh(context.Background(), sub.ExecutionNetwork, sub.CopyAccountAddress, "BTC", "e2", row.OpenEpoch, DefaultLeaseTTL); ok2 {
		t.Fatalf("expected second concurrent open rejected by fence")
	}

	slip, _ := copymath.NewValidatedSlippageBps(50)
	sig := OpenSignal{SignalID: "sig-1", SignalNetwork: NetworkMainnet, WhaleAddress: sub.WhaleAddress, Coin: "BTC", Kind: OpenKindOpen, WhaleSide: SideBuy, WhalePx: decimal.NewFromInt(90000), WhaleSz: decimal.RequireFromString("0.1")}
	out, err := exec.ExecuteOpen(context.Background(), sig, sub, nil, slip, SlippageSourceModelBandCapped, decimal.NewFromInt(1), "dec-1", row.OpenEpoch, lease)
	if err != nil {
		t.Fatalf("ExecuteOpen failed: %v", err)
	}
	if !savedBeforeHTTP {
		t.Fatalf("expected cloid/fence_token/expires_after_ms persisted before HTTP submit")
	}
	if out.Status != OrderStatusFilled {
		t.Fatalf("expected FILLED, got %s", out.Status)
	}
	if signer.placed[0].ExpiresAfterMs != lease.ChainExpiresAfterMs() {
		t.Fatalf("expiresAfter mismatch: got %d want %d", signer.placed[0].ExpiresAfterMs, lease.ChainExpiresAfterMs())
	}
}

func TestSIGKILLPendingVerifyRecovery(t *testing.T) {
	now := time.Now()
	orders := newMemOrderStore()
	expMs := now.Add(2 * time.Second).UnixMilli()
	rec, _ := orders.InsertOrder(context.Background(), InsertOrderParams{
		SubscriptionID: "sub-1", SignalID: "sig-1", ExecutionNetwork: NetworkTestnet,
		AccountAddr: "0x1111111111111111111111111111111111111111", Coin: "BTC",
		Leg: OrderLegEntry, Side: SideBuy, OrderType: "ioc_limit",
		Cloid: "0x1234567890abcdef1234567890abcdef", LimitPx: decimal.NewFromInt(90000),
		RequestedSz: decimal.RequireFromString("0.01"), Status: OrderStatusReadyToSubmit,
	})
	rec, _ = orders.RecordOrderSubmitting(context.Background(), RecordOrderSubmittingParams{
		OrderID: rec.ID, ExpectedStatus: OrderStatusReadyToSubmit, FenceToken: 1, ExpiresAfterMs: expMs,
	})

	signer := &fakeSigner{
		orderStatusFn: func(string) (HLOrderStatus, error) {
			return HLOrderStatus{State: HLOrderStateUnknown}, nil
		},
	}
	exec := NewExecutor(ExecutorConfig{OwnerID: "e2"}, ExecutorDeps{
		Orders: orders, Signer: signer, Now: func() time.Time { return now },
	})

	// 未超过 expires_after_ms + 2000ms 时严禁判定 EXPIRED_SAFE，严禁盲目重发。
	st, err := exec.RecoverPendingVerify(context.Background(), rec, LeaseHandle{})
	if err != nil {
		t.Fatalf("recover early failed: %v", err)
	}
	if st != OrderStatusSubmittedPendingVerify {
		t.Fatalf("expected SUBMITTED_PENDING_VERIFY before buffer, got %s", st)
	}
	if len(signer.placed) != 0 {
		t.Fatalf("recovery must never blindly resend orders")
	}

	// 超过 expires_after_ms + 2000ms 后才允许收口为 EXPIRED_SAFE。
	rec, _ = orders.GetOrderByCloid(context.Background(), rec.Cloid)
	now = time.UnixMilli(expMs + ClockSkewBufferMs + 10)
	st, err = exec.RecoverPendingVerify(context.Background(), rec, LeaseHandle{})
	if err != nil {
		t.Fatalf("recover after buffer failed: %v", err)
	}
	if st != OrderStatusExpiredSafe {
		t.Fatalf("expected EXPIRED_SAFE after buffer, got %s", st)
	}
}

func TestConsecutiveThreeCloseVetoesForceClose(t *testing.T) {
	now := time.Now()
	orders := newMemOrderStore()
	allocs := newMemAllocStore()
	reclaims := newMemReclaimStore()
	subs := &memSubStore{subs: []SubscriptionView{baseSub()}}
	sub := subs.subs[0]
	sub.CoinAccountRoutes = map[string]IsolatedAccountRoute{
		"BTC": {AccountID: "iso-1", AccountAddr: "0x3333333333333333333333333333333333333333"},
	}
	signer := &fakeSigner{
		snapshot: HLAccountSnapshot{
			AccountValue:    decimal.NewFromInt(1000),
			Withdrawable:    decimal.NewFromInt(200),
			PositionsByCoin: map[string]HLPositionSnapshot{"BTC": {Coin: "BTC", Szi: decimal.RequireFromString("0.01"), EntryPx: decimal.NewFromInt(90000)}},
		},
	}
	repairSvc := NewRepairService(RepairConfig{OwnerID: "e1"}, nil, orders, allocs, newMemRepairStore(), reclaims, subs, &memOutbox{}, signer, fakePrices{mid: decimal.NewFromInt(90000), asset: hlsdk.ResolvedPerpAsset{Coin: "BTC", AssetIndex: 0, SzDecimals: 5}}, nil, func() time.Time { return now })
	exec := NewExecutor(ExecutorConfig{OwnerID: "e1"}, ExecutorDeps{
		Orders: orders, Allocations: allocs, RepairSvc: repairSvc, Signer: signer,
		Prices:      fakePrices{mid: decimal.NewFromInt(90000), asset: hlsdk.ResolvedPerpAsset{Coin: "BTC", AssetIndex: 0, SzDecimals: 5}},
		CloseVeto:   alwaysDeferVeto{},
		VetoCounter: &fakeVetoCounter{},
		Now:         func() time.Time { return now },
	})
	lease := LeaseHandle{ExecutionNetwork: sub.ExecutionNetwork, AccountAddr: "0x3333333333333333333333333333333333333333", Coin: "BTC", FenceToken: 1, OwnerID: "e1", ExpiresAt: now.Add(5 * time.Second)}
	sig := RiskReducingSignal{SignalID: "sig-c", SignalNetwork: NetworkMainnet, WhaleAddress: sub.WhaleAddress, Coin: "BTC", Kind: RiskReducingClose, WhaleSide: SideSell, WhalePx: decimal.NewFromInt(90000), WhaleSz: decimal.RequireFromString("0.01")}

	for i := 1; i <= 2; i++ {
		out, err := exec.ExecuteRiskReducing(context.Background(), sig, sub, lease)
		if err != nil {
			t.Fatalf("attempt %d error: %v", i, err)
		}
		def, ok := out.(CloseDeferred)
		if !ok || def.ConsecutiveVeto != i {
			t.Fatalf("attempt %d expected CloseDeferred(%d), got %T %+v", i, i, out, out)
		}
	}
	// 第 3 次否决必须触发强制平仓保护，且隔离子账户自动入队 reclaim_tasks！
	out, err := exec.ExecuteRiskReducing(context.Background(), sig, sub, lease)
	if err != nil {
		t.Fatalf("attempt 3 force close error: %v", err)
	}
	if _, ok := out.(FullyClosed); !ok {
		t.Fatalf("expected FullyClosed on 3rd consecutive veto, got %T", out)
	}
	if len(reclaims.tasks) != 1 {
		t.Fatalf("expected 1 reclaim task enqueued for isolated account, got %d", len(reclaims.tasks))
	}
}

func TestStopLossRepairQueueAndReclaimOutbox(t *testing.T) {
	now := time.Now()
	epochs := newMemEpochStore(func() time.Time { return now })
	orders := newMemOrderStore()
	allocs := newMemAllocStore()
	repairs := newMemRepairStore()
	reclaims := newMemReclaimStore()
	outbox := &memOutbox{}
	subs := &memSubStore{subs: []SubscriptionView{baseSub()}}
	sub := subs.subs[0]

	// 1. 部分平仓后止损单被拒 -> 返回 RepairQueued 并落 engine.stop_loss_repair_tasks。
	call := 0
	signer := &fakeSigner{
		snapshot: HLAccountSnapshot{
			AccountValue:    decimal.NewFromInt(1000),
			Withdrawable:    decimal.NewFromInt(150),
			PositionsByCoin: map[string]HLPositionSnapshot{"BTC": {Coin: "BTC", Szi: decimal.RequireFromString("0.02"), EntryPx: decimal.NewFromInt(90000)}},
		},
		placeFn: func(req PlaceOrderRequest) (HLPlaceResponse, error) {
			call++
			if req.StopLossTriggerPx != nil && call == 2 {
				return HLPlaceResponse{Accepted: false, ErrorMsg: "sl_http_500"}, nil
			}
			oid := int64(2000 + call)
			px := req.LimitPx
			return HLPlaceResponse{Accepted: true, Filled: true, HLOid: &oid, FilledSz: req.Size, AvgFillPx: &px}, nil
		},
	}
	prices := fakePrices{mid: decimal.NewFromInt(90000), asset: hlsdk.ResolvedPerpAsset{Coin: "BTC", AssetIndex: 0, SzDecimals: 5}}
	repairSvc := NewRepairService(RepairConfig{OwnerID: "r1"}, epochs, orders, allocs, repairs, reclaims, subs, outbox, signer, prices, nil, func() time.Time { return now })
	exec := NewExecutor(ExecutorConfig{OwnerID: "r1"}, ExecutorDeps{
		Fences: epochs, Orders: orders, Allocations: allocs, Repairs: repairs, RepairSvc: repairSvc, Outbox: outbox, Signer: signer, Prices: prices, Now: func() time.Time { return now },
	})

	lease := LeaseHandle{ExecutionNetwork: sub.ExecutionNetwork, AccountAddr: sub.CopyAccountAddress, Coin: "BTC", FenceToken: 1, OwnerID: "r1", ExpiresAt: now.Add(5 * time.Second)}
	sig := RiskReducingSignal{SignalID: "sig-red", SignalNetwork: NetworkMainnet, WhaleAddress: sub.WhaleAddress, Coin: "BTC", Kind: RiskReducingReduce, WhaleSide: SideSell, WhalePx: decimal.NewFromInt(90000), WhaleSz: decimal.RequireFromString("0.01")}
	out, err := exec.ExecuteRiskReducing(context.Background(), sig, sub, lease)
	if err != nil {
		t.Fatalf("ExecuteRiskReducing partial failed: %v", err)
	}
	rq, ok := out.(RepairQueued)
	if !ok {
		t.Fatalf("expected RepairQueued, got %T", out)
	}
	if len(repairs.tasks) != 1 {
		t.Fatalf("expected 1 repair task persisted, got %d", len(repairs.tasks))
	}

	// 2. 后台巡检补挂止损恢复 -> resolved_restored。
	n, err := repairSvc.RunStopLossRepairOnce(context.Background())
	if err != nil || n != 1 {
		t.Fatalf("RunStopLossRepairOnce: n=%d err=%v", n, err)
	}
	if repairs.tasks[rq.RepairTaskID].Status != RepairStatusResolvedRestored {
		t.Fatalf("expected resolved_restored, got %s", repairs.tasks[rq.RepairTaskID].Status)
	}

	// 3. 归属聚合对账检测外部平仓归零。
	_, _ = allocs.UpsertPositionAllocation(context.Background(), AllocationRecord{
		ExecutionNetwork: sub.ExecutionNetwork, AccountAddr: sub.CopyAccountAddress, Coin: "BTC", SubscriptionID: sub.ID, AllocatedSzi: decimal.RequireFromString("0.02"),
	})
	signer.snapshot.PositionsByCoin = map[string]HLPositionSnapshot{}
	recRes, err := repairSvc.ReconcileAccountCoin(context.Background(), sub.ExecutionNetwork, sub.CopyAccountAddress, "BTC")
	if err != nil || recRes.Action != "external_close_detected" {
		t.Fatalf("expected external_close_detected, got %+v err=%v", recRes, err)
	}

	// 4. 回收巡检发射 evt.isolated.ready_to_reclaim 至 outbox（零直连 account-vault）。
	_, _ = reclaims.InsertReclaimTask(context.Background(), InsertReclaimParams{
		ExecutionNetwork: NetworkTestnet, UserID: "u1", SourceAccountID: "iso-1",
		SourceAccountAddress: "0x3333333333333333333333333333333333333333",
		TargetFundingAddress: sub.CopyAccountAddress, IdempotencyKey: "k1",
	})
	if nRec, rErr := repairSvc.RunReclaimOnce(context.Background()); rErr != nil || nRec != 1 {
		t.Fatalf("RunReclaimOnce: n=%d err=%v", nRec, rErr)
	}
	var foundReclaimEvt bool
	for _, evt := range outbox.events {
		if evt.Subject == SubjectIsolatedRec {
			foundReclaimEvt = true
		}
	}
	if !foundReclaimEvt {
		t.Fatalf("expected %s event emitted to outbox", SubjectIsolatedRec)
	}
}

func TestAgentKEKDecryptAADTtamperAndHLSign(t *testing.T) {
	kek := bytes.Repeat([]byte{0x42}, aes256KeySize)
	kr, err := NewAgentKeyring(map[string][]byte{"k1": kek})
	if err != nil {
		t.Fatalf("NewAgentKeyring failed: %v", err)
	}
	defer kr.Clear()

	privHex := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	aad, _ := BuildAgentAAD("acct-1", "0xABCD", NetworkTestnet)
	env := sealTestAgentKey(t, "k1", kek, aad, []byte(privHex))

	rec := AgentKeyRecord{
		AccountID: "acct-1", AccountAddress: "0x1111111111111111111111111111111111111111",
		Network: NetworkTestnet, AgentAddress: "0xabcd", KeyID: "k1",
		EncryptedPrivateKey: env, ValidUntil: time.Now().Add(time.Hour), FenceToken: 1,
	}
	plain, err := kr.DecryptAgentKey(rec)
	if err != nil {
		t.Fatalf("DecryptAgentKey failed: %v", err)
	}
	if string(plain) != privHex {
		t.Fatalf("decrypted key mismatch")
	}
	clear(plain)

	// AAD 篡改（跨账户/跨网络）必须拒解！
	tampered := rec
	tampered.Network = NetworkMainnet
	if _, err = kr.DecryptAgentKey(tampered); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed on tampered network AAD, got %v", err)
	}
	tamperedAcct := rec
	tamperedAcct.AccountID = "acct-evil"
	if _, err = kr.DecryptAgentKey(tamperedAcct); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed on tampered account AAD, got %v", err)
	}

	// 验证 HLSignerClient 纯 Go 签名下单携带 expiresAfter 与 cloid。
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","response":{"type":"order","data":{"statuses":[{"filled":{"totalSz":"0.01","avgPx":"90000","oid":777}}]}}}`))
	}))
	defer srv.Close()

	views := stubAgentViews{recs: []AgentKeyRecord{rec}}
	client := NewHLSignerClient(views, kr, HLSignerConfig{TestnetAPIURL: srv.URL, HTTPClient: srv.Client()})
	cloid := copymath.DeriveCloid("testnet", rec.AccountAddress, "sub-1", "sig-1", "entry", 0)
	resp, err := client.SignAndPlaceOrder(context.Background(), PlaceOrderRequest{
		ExecutionNetwork: NetworkTestnet, AccountAddr: rec.AccountAddress, Coin: "BTC",
		AssetIndex: 0, SzDecimals: 5, IsBuy: true, LimitPx: decimal.NewFromInt(90000),
		Size: decimal.RequireFromString("0.01"), Cloid: cloid, ExpiresAfterMs: time.Now().Add(4 * time.Second).UnixMilli(),
	})
	if err != nil || !resp.Filled || resp.HLOid == nil || *resp.HLOid != 777 {
		t.Fatalf("SignAndPlaceOrder unexpected: resp=%+v err=%v", resp, err)
	}
	if _, ok := gotBody["expiresAfter"]; !ok {
		t.Fatalf("expected expiresAfter in signed /exchange payload")
	}
	if _, ok := gotBody["signature"]; !ok {
		t.Fatalf("expected signature in signed /exchange payload")
	}
	_ = hex.EncodeToString(kek)
}

type stubAgentViews struct{ recs []AgentKeyRecord }

func (v stubAgentViews) ListActiveAgentKeysView(_ context.Context, _ Network, _ string) ([]AgentKeyRecord, error) {
	return v.recs, nil
}

func TestEngineInternalService4RPCsAndHMAC(t *testing.T) {
	now := time.Now()
	epochs := newMemEpochStore(func() time.Time { return now })
	_, _ = epochs.AcquireRiskReducingFence(context.Background(), NetworkTestnet, "0x1111111111111111111111111111111111111111", "ETH", "inst-1", 5*time.Second)
	repairs := newMemRepairStore()
	_, _ = repairs.InsertStopLossRepairTask(context.Background(), InsertStopLossRepairParams{
		ExecutionNetwork: NetworkTestnet, SubscriptionID: "sub-1",
		AccountAddr: "0x1111111111111111111111111111111111111111", Coin: "ETH",
		SourceOrderID: "ord-9", RemainingSz: decimal.RequireFromString("0.5"), TargetStopPx: decimal.NewFromInt(2800), Side: SideSell,
	})
	eng := NewEngine(Config{InstanceID: "inst-1", ConfigDigest: "0123456789abcdef"}, Dependencies{Epochs: epochs, Repairs: repairs}, nil)
	lc := lifecycle.NewController("copy-engine")
	_ = lc.Transition(lifecycle.StateReady)
	_ = lc.Transition(lifecycle.StateRunning)

	secret := []byte("unit-test-hmac-secret-key")
	mux := http.NewServeMux()
	lc.RegisterProbes(mux)
	mux.Handle("GET /metrics", metrics.NewRegistry("copy-engine").Handler())
	rpc := NewInternalRPCHandler("copy-engine", "inst-1", "0123456789abcdef", eng, epochs, repairs, lc, func() time.Time { return now })
	RegisterInternalRPC(mux, rpc, secret, func() time.Time { return now })

	srv := httptest.NewServer(mux)
	defer srv.Close()

	// 探针与指标免 HMAC。
	for _, path := range []string{"/livez", "/readyz", "/health", "/metrics"} {
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatalf("GET %s failed: %v", path, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d, want 200", path, resp.StatusCode)
		}
	}

	// 无 HMAC 签名调用内部 RPC 必须返回 401。
	unauthClient := internalpbconnect.NewEngineInternalServiceClient(srv.Client(), srv.URL)
	if _, err := unauthClient.GetEngineHealth(context.Background(), connect.NewRequest(&internalpb.GetEngineHealthRequest{})); err == nil {
		t.Fatalf("expected unauthenticated RPC rejected")
	}

	// 带合法 HMAC 签名的客户端调用全部 4 个 RPC。
	signedHTTP := &http.Client{Transport: &hmacRoundTripper{base: http.DefaultTransport, secret: secret, nowFn: func() time.Time { return now }}}
	client := internalpbconnect.NewEngineInternalServiceClient(signedHTTP, srv.URL)

	healthResp, err := client.GetEngineHealth(context.Background(), connect.NewRequest(&internalpb.GetEngineHealthRequest{}))
	if err != nil || healthResp.Msg.GetInstanceId() != "inst-1" {
		t.Fatalf("GetEngineHealth failed: %v", err)
	}
	epochResp, err := client.GetPositionEpochState(context.Background(), connect.NewRequest(&internalpb.GetPositionEpochStateRequest{
		ExecutionNetwork: commonpb.NetworkMode_NETWORK_MODE_TESTNET,
		AccountAddr:      "0x1111111111111111111111111111111111111111",
		Coin:             "ETH",
	}))
	if err != nil || epochResp.Msg.GetOpenEpoch() != 1 || epochResp.Msg.GetPendingRiskCnt() != 1 {
		t.Fatalf("GetPositionEpochState unexpected: resp=%+v err=%v", epochResp, err)
	}
	listResp, err := client.ListPendingRepairTasks(context.Background(), connect.NewRequest(&internalpb.ListPendingRepairTasksRequest{Limit: 10}))
	if err != nil || len(listResp.Msg.GetTasks()) != 1 {
		t.Fatalf("ListPendingRepairTasks unexpected: resp=%+v err=%v", listResp, err)
	}
	drainResp, err := client.RequestDrain(context.Background(), connect.NewRequest(&internalpb.RequestDrainRequest{Reason: "rollout"}))
	if err != nil || !drainResp.Msg.GetAccepted() || drainResp.Msg.GetState() != internalpb.InternalServiceState_INTERNAL_SERVICE_STATE_DRAINING {
		t.Fatalf("RequestDrain unexpected: resp=%+v err=%v", drainResp, err)
	}
	if !eng.IsDraining() {
		t.Fatalf("expected engine marked draining")
	}
	if lc.IsReady() || !lc.IsLive() {
		t.Fatalf("expected /readyz=false and /livez=true while draining")
	}
}

type hmacRoundTripper struct {
	base   http.RoundTripper
	secret []byte
	nowFn  func() time.Time
}

func (rt *hmacRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		body, _ = io.ReadAll(req.Body)
		req.Body = io.NopCloser(bytes.NewReader(body))
	}
	cloned := req.Clone(req.Context())
	hmacauth.SignRequest(cloned, rt.secret, body, rt.nowFn())
	return rt.base.RoundTrip(cloned)
}

func TestDualContextDrainEvaluatingNaksAndSubmittingCompletes(t *testing.T) {
	now := time.Now()
	epochs := newMemEpochStore(func() time.Time { return now })
	orders := newMemOrderStore()
	subs := &memSubStore{subs: []SubscriptionView{baseSub()}}
	dec := &blockingDecision{started: make(chan struct{}, 1), release: make(chan struct{})}
	openCons := newFakeConsumer(4)
	urgentCons := newFakeConsumer(4)

	inFlightCloseEntered := make(chan struct{})
	releaseClose := make(chan struct{})
	signer := &fakeSigner{
		snapshot: HLAccountSnapshot{
			AccountValue:    decimal.NewFromInt(1000),
			PositionsByCoin: map[string]HLPositionSnapshot{"BTC": {Coin: "BTC", Szi: decimal.RequireFromString("0.01"), EntryPx: decimal.NewFromInt(90000)}},
		},
		placeFn: func(req PlaceOrderRequest) (HLPlaceResponse, error) {
			close(inFlightCloseEntered)
			<-releaseClose
			oid := int64(5001)
			px := req.LimitPx
			return HLPlaceResponse{Accepted: true, Filled: true, HLOid: &oid, FilledSz: req.Size, AvgFillPx: &px}, nil
		},
	}

	eng := NewEngine(Config{
		InstanceID: "drain-test", DrainTimeout: 3 * time.Second, UrgentPoolSize: 2, OpenPoolSize: 2,
	}, Dependencies{
		Epochs: epochs, Orders: orders, Subscriptions: subs, Allocations: newMemAllocStore(),
		Signer: signer, Prices: fakePrices{mid: decimal.NewFromInt(90000), asset: hlsdk.ResolvedPerpAsset{Coin: "BTC", AssetIndex: 0, SzDecimals: 5}},
		Decision: dec, UrgentConsumer: urgentCons, OpenConsumer: openCons, Now: func() time.Time { return now },
	}, nil)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- eng.Run(ctx) }()

	openRaw, _ := json.Marshal(map[string]any{
		"signal_id": "sig-eval", "signal_network": "mainnet",
		"whale_address": "0x2222222222222222222222222222222222222222",
		"coin": "BTC", "signal_kind": "open", "side": "buy", "whale_px": "90000", "whale_sz": "0.1",
	})
	closeRaw, _ := json.Marshal(map[string]any{
		"signal_id": "sig-sub", "signal_network": "mainnet",
		"whale_address": "0x2222222222222222222222222222222222222222",
		"coin": "BTC", "signal_kind": "close", "side": "sell", "whale_px": "90000", "whale_sz": "0.1",
	})
	evalMsg := newFakeMsg("m-eval", LaneOpen, openRaw)
	closeMsg := newFakeMsg("m-sub", LaneUrgent, closeRaw)

	openCons.ch <- evalMsg
	<-dec.started
	urgentCons.ch <- closeMsg
	<-inFlightCloseEntered

	// 触发 SIGTERM：cancel(fetchCtx)！
	cancel()

	// EVALUATING 中尚未发单的开仓应立刻取消 LLM 并 Nak()！
	select {
	case <-evalMsg.done:
		if !evalMsg.naked.Load() {
			t.Fatalf("expected EVALUATING open message Nak'd on fetchCtx cancel")
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("EVALUATING open did not Nak promptly on drain")
	}

	// 放行在途 SUBMITTING 平仓：应由 drainCtx 护航完成并 Ack()！
	close(releaseClose)
	select {
	case <-closeMsg.done:
		if !closeMsg.acked.Load() {
			t.Fatalf("expected in-flight close message Ack'd via drainCtx")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("in-flight close did not complete during drain")
	}

	if err := <-done; err != nil {
		t.Fatalf("engine Run returned unexpected error: %v", err)
	}
	if !openCons.draining.Load() || !urgentCons.draining.Load() {
		t.Fatalf("expected both consumers drained")
	}
}

func TestDecodeOpenSignal_FlatDecisionWorkerPayload(t *testing.T) {
	raw := []byte(`{
		"signal_id": "sig-flat-1",
		"signal_network": "mainnet",
		"whale_address": "0x1111111111111111111111111111111111111111",
		"coin": "BTC",
		"source_tid": 42,
		"leg_seq": 0,
		"signal_action": "open",
		"side": "buy",
		"whale_px": 95000.5,
		"whale_sz": "0.1",
		"signal_time_ms": 1790000000000,
		"decision_id": "dec-1",
		"final_action": "follow_reduced",
		"slippage_band": "normal",
		"max_open_slippage_bps": 50,
		"size_multiplier": 0.5,
		"degraded_to_rule_layer": false
	}`)
	sig, err := DecodeOpenSignal(raw)
	if err != nil {
		t.Fatalf("DecodeOpenSignal flat payload failed: %v", err)
	}
	if sig.Kind != OpenKindOpen || sig.Decision == nil || !sig.Decision.Follow || !sig.Decision.HasModelSlippageCap {
		t.Fatalf("unexpected decoded open signal: %+v", sig)
	}
	if !sig.Decision.PositionSizeFactor.Equal(decimal.RequireFromString("0.5")) {
		t.Fatalf("unexpected position size factor: %s", sig.Decision.PositionSizeFactor)
	}
}

func TestParseExchangeOrderResponse_NoFalseAccepted(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"invalid_json", `{"status":"ok","response":"broken"}`},
		{"empty_statuses", `{"status":"ok","response":{"type":"order","data":{"statuses":[]}}}`},
		{"unknown_entry", `{"status":"ok","response":{"type":"order","data":{"statuses":[{"weird":1}]}}}`},
	} {
		resp := parseExchangeOrderResponse([]byte(tc.raw))
		if resp.Accepted {
			t.Errorf("%s: expected Accepted=false, got %+v", tc.name, resp)
		}
	}
	partial := parseExchangeOrderResponse([]byte(`{"status":"ok","response":{"type":"order","data":{"statuses":[{"partial":{"totalSz":"0.2","avgPx":"101.5","oid":7}}]}}}`))
	if !partial.Accepted || !partial.Partial || !partial.FilledSz.Equal(decimal.RequireFromString("0.2")) {
		t.Fatalf("unexpected partial response: %+v", partial)
	}
}

func TestMapHLOrderStatus_DoesNotMisuseLimitPxAsAvgFillPx(t *testing.T) {
	raw := hlsdk.OrderStatusResponse{
		Status: "order",
		Order:  json.RawMessage(`{"status":"filled","order":{"oid":99,"sz":"0","origSz":"1.0","limitPx":"50000"}}`),
	}
	st := mapHLOrderStatus(raw)
	if st.State != HLOrderStateFilled {
		t.Fatalf("expected filled state, got %s", st.State)
	}
	if st.AvgFillPx != nil {
		t.Fatalf("expected nil AvgFillPx when payload only has limitPx, got %s", st.AvgFillPx)
	}
}

func TestUniqueLeaseOwner(t *testing.T) {
	a := uniqueLeaseOwner("copy-engine-1")
	b := uniqueLeaseOwner("copy-engine-1")
	if a == b || !strings.HasPrefix(a, "copy-engine-1:") {
		t.Fatalf("expected unique owners with prefix, got a=%q b=%q", a, b)
	}
}

func TestExecutor_ExecuteOpen_SkipsOppositeCoinConflict(t *testing.T) {
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	signer := &fakeSigner{
		snapshot: HLAccountSnapshot{
			AccountValue: decimal.NewFromInt(1000),
			Withdrawable: decimal.NewFromInt(1000),
			PositionsByCoin: map[string]HLPositionSnapshot{
				"ETH": {Coin: "ETH", Szi: decimal.RequireFromString("-0.5"), EntryPx: decimal.NewFromInt(3000)},
			},
		},
	}
	orders := newMemOrderStore()
	exec := NewExecutor(ExecutorConfig{OwnerID: "test-conflict"}, ExecutorDeps{
		Orders: orders,
		Signer: signer,
		Prices: fakePrices{
			mid:   decimal.NewFromInt(3000),
			asset: hlsdk.ResolvedPerpAsset{Coin: "ETH", AssetIndex: 1, SzDecimals: 3},
		},
		Now: func() time.Time { return now },
	})
	capBps, err := copymath.NewValidatedSlippageBps(50)
	if err != nil {
		t.Fatalf("validate slippage: %v", err)
	}
	sub := baseSub()
	sub.CoinAccountRoutes = nil
	lease := LeaseHandle{
		ExecutionNetwork: sub.ExecutionNetwork,
		AccountAddr:      sub.CopyAccountAddress,
		Coin:             "ETH",
		FenceToken:       1,
		ExpiresAt:        now.Add(5 * time.Second),
	}
	sigBuy := OpenSignal{
		SignalID:      "sig-conflict-buy",
		SignalNetwork: sub.SignalNetwork,
		WhaleAddress:  sub.WhaleAddress,
		Coin:          "ETH",
		Kind:          OpenKindOpen,
		WhaleSide:     SideBuy,
		WhalePx:       decimal.NewFromInt(3000),
		WhaleSz:       decimal.NewFromInt(1),
	}
	out, err := exec.ExecuteOpen(context.Background(), sigBuy, sub, nil, capBps, SlippageSourceModelBandCapped, decimal.NewFromInt(1), "dec-1", 0, lease)
	if err != nil {
		t.Fatalf("unexpected error on opposite conflict: %v", err)
	}
	if out.Status != OrderStatusAbortedSuperseded || out.Reason != "skipped_coin_conflict" {
		t.Fatalf("expected skipped_coin_conflict, got %+v", out)
	}
	if len(signer.placed) != 0 {
		t.Fatalf("expected no order placed on conflict, got %d", len(signer.placed))
	}
}

type fakeBuilderFeeProvider struct {
	fee    *hlsdk.BuilderFee
	err    error
	called int
}

func (f *fakeBuilderFeeProvider) ResolveOpenBuilderFee(_ context.Context, _ Network, _ string) (*hlsdk.BuilderFee, error) {
	f.called++
	return f.fee, f.err
}

type fakeExecutionRecorder struct {
	records []ExecutionRecord
}

func (f *fakeExecutionRecorder) RecordExecution(_ context.Context, rec ExecutionRecord) error {
	f.records = append(f.records, rec)
	return nil
}

func TestBuilderFeeAttachmentAndExecutionRecording(t *testing.T) {
	now := time.Unix(1_760_000_000, 0).UTC()
	sub := baseSub()
	capBps, _ := copymath.NewValidatedSlippageBps(50)
	mid := decimal.NewFromInt(3000)
	asset := hlsdk.ResolvedPerpAsset{Coin: "ETH", AssetIndex: 1, SzDecimals: 3}

	// 1. 开仓命中授权：挂载 BuilderFee 且成交后写入 engine.executions（含计算出的 builder_fee_usdc）。
	orders := newMemOrderStore()
	epochs := newMemEpochStore(func() time.Time { return now })
	signer := &fakeSigner{
		snapshot: HLAccountSnapshot{AccountValue: decimal.NewFromInt(1000), Withdrawable: decimal.NewFromInt(1000)},
		placeFn: func(_ PlaceOrderRequest) (HLPlaceResponse, error) {
			oid := int64(99001)
			px := decimal.NewFromInt(3000)
			return HLPlaceResponse{Accepted: true, Filled: true, HLOid: &oid, FilledSz: decimal.RequireFromString("0.1"), AvgFillPx: &px}, nil
		},
	}
	bf := &fakeBuilderFeeProvider{fee: &hlsdk.BuilderFee{Address: "0xac53cf01f29c2daf227bc7d0a1e9581d328c7d1f", Fee: 50}}
	rec := &fakeExecutionRecorder{}
	exec := NewExecutor(ExecutorConfig{OwnerID: "bf-1"}, ExecutorDeps{
		Fences: epochs, Orders: orders, Signer: signer,
		Prices: fakePrices{mid: mid, asset: asset}, BuilderFee: bf, Executions: rec,
		Now: func() time.Time { return now },
	})
	row, _ := epochs.EnsurePositionEpochRow(context.Background(), sub.ExecutionNetwork, sub.CopyAccountAddress, "ETH")
	lease, _, _ := epochs.AcquireOpenFenceIfFresh(context.Background(), sub.ExecutionNetwork, sub.CopyAccountAddress, "ETH", "bf-1", row.OpenEpoch, DefaultLeaseTTL)
	sig := OpenSignal{SignalID: "sig-bf-1", SignalNetwork: sub.SignalNetwork, WhaleAddress: sub.WhaleAddress, Coin: "ETH", Kind: OpenKindOpen, WhaleSide: SideBuy, WhalePx: mid, WhaleSz: decimal.RequireFromString("0.1")}
	out, err := exec.ExecuteOpen(context.Background(), sig, sub, nil, capBps, SlippageSourceModelBandCapped, decimal.NewFromInt(1), "dec-bf", row.OpenEpoch, lease)
	if err != nil || out.Status != OrderStatusFilled {
		t.Fatalf("ExecuteOpen with builder failed: out=%+v err=%v", out, err)
	}
	if len(signer.placed) < 1 || signer.placed[0].Builder == nil || signer.placed[0].Builder.Fee != 50 {
		t.Fatalf("expected open order builder fee=50 attached, got %+v", signer.placed)
	}
	if len(signer.placed) == 2 && (!signer.placed[1].ReduceOnly || signer.placed[1].Builder != nil) {
		t.Fatalf("expected stop-loss order ReduceOnly=true with nil builder, got %+v", signer.placed[1])
	}
	if len(rec.records) != 1 || rec.records[0].HLTid != 99001 {
		t.Fatalf("expected 1 execution recorded with hl_tid=99001, got %+v", rec.records)
	}
	// 3000 * 0.1 * 50 / 100000 = 0.15 USDC
	if !rec.records[0].BuilderFeeUSDC.Equal(decimal.RequireFromString("0.15")) {
		t.Fatalf("expected builder_fee_usdc=0.15, got %s", rec.records[0].BuilderFeeUSDC)
	}

	// 2. BuilderFee 报错/未授权时：安全降级裸单，不阻塞开仓。
	bfErr := &fakeBuilderFeeProvider{err: errors.New("rpc timeout")}
	signer2 := &fakeSigner{
		snapshot: HLAccountSnapshot{AccountValue: decimal.NewFromInt(1000), Withdrawable: decimal.NewFromInt(1000)},
		placeFn: func(_ PlaceOrderRequest) (HLPlaceResponse, error) {
			px := decimal.NewFromInt(3000)
			return HLPlaceResponse{Accepted: true, Filled: true, FilledSz: decimal.RequireFromString("0.1"), AvgFillPx: &px}, nil
		},
	}
	exec2 := NewExecutor(ExecutorConfig{OwnerID: "bf-2"}, ExecutorDeps{
		Fences: newMemEpochStore(func() time.Time { return now }), Orders: newMemOrderStore(), Signer: signer2,
		Prices: fakePrices{mid: mid, asset: asset}, BuilderFee: bfErr,
		Now: func() time.Time { return now },
	})
	lease2 := LeaseHandle{ExecutionNetwork: sub.ExecutionNetwork, AccountAddr: sub.CopyAccountAddress, Coin: "ETH", FenceToken: 1, OwnerID: "bf-2", ExpiresAt: now.Add(5 * time.Second)}
	sig2 := sig
	sig2.SignalID = "sig-bf-2"
	if out2, err2 := exec2.ExecuteOpen(context.Background(), sig2, sub, nil, capBps, SlippageSourceModelBandCapped, decimal.NewFromInt(1), "dec-bf-2", 0, lease2); err2 != nil || out2.Status != OrderStatusFilled {
		t.Fatalf("expected bare-order fallback on builder error, got out=%+v err=%v", out2, err2)
	}
	if len(signer2.placed) < 1 || signer2.placed[0].Builder != nil {
		t.Fatalf("expected nil builder on fallback open order, got %+v", signer2.placed)
	}

	// 3. 风控平仓绝不调 BuilderFeeProvider。
	bfClose := &fakeBuilderFeeProvider{err: errors.New("should never be called")}
	signer3 := &fakeSigner{
		snapshot: HLAccountSnapshot{
			AccountValue: decimal.NewFromInt(1000),
			Withdrawable: decimal.NewFromInt(1000),
			PositionsByCoin: map[string]HLPositionSnapshot{
				"ETH": {Coin: "ETH", Szi: decimal.RequireFromString("0.1"), EntryPx: mid},
			},
		},
		placeFn: func(_ PlaceOrderRequest) (HLPlaceResponse, error) {
			px := decimal.NewFromInt(3000)
			return HLPlaceResponse{Accepted: true, Filled: true, FilledSz: decimal.RequireFromString("0.1"), AvgFillPx: &px}, nil
		},
	}
	rec3 := &fakeExecutionRecorder{}
	exec3 := NewExecutor(ExecutorConfig{OwnerID: "bf-3"}, ExecutorDeps{
		Orders: newMemOrderStore(), Signer: signer3,
		Prices: fakePrices{mid: mid, asset: asset}, BuilderFee: bfClose, Executions: rec3,
		Now: func() time.Time { return now },
	})
	closeSig := RiskReducingSignal{SignalID: "sig-close-bf", SignalNetwork: sub.SignalNetwork, WhaleAddress: sub.WhaleAddress, Coin: "ETH", Kind: RiskReducingClose, WhaleSide: SideSell, WhalePx: mid, WhaleSz: decimal.RequireFromString("0.1")}
	if _, cErr := exec3.ExecuteRiskReducing(context.Background(), closeSig, sub, lease2); cErr != nil {
		t.Fatalf("ExecuteRiskReducing failed: %v", cErr)
	}
	if bfClose.called != 0 {
		t.Fatalf("risk reducing order must never query BuilderFeeProvider, called=%d", bfClose.called)
	}
	if len(rec3.records) != 1 || !rec3.records[0].BuilderFeeUSDC.IsZero() {
		t.Fatalf("expected close execution recorded with zero builder fee, got %+v", rec3.records)
	}
}

func TestUrgentSignal_TargetSubscriptionIsolationAndLeaseRefresh(t *testing.T) {
	now := time.Now().UTC()
	lh := LeaseHandle{}
	lh.InitExpiry(now.Add(1 * time.Second))
	if lh.HasSafeSubmitWindow(now) {
		t.Fatal("expected initial 1s lease below safe submit window")
	}
	copyHandle := lh
	lh.InitExpiry(now.Add(5 * time.Second))
	if !copyHandle.HasSafeSubmitWindow(now) {
		t.Fatal("expected shared atomic expiry visible across value copy")
	}

	raw := []byte(`{
		"signal_id": "sig-manual-1",
		"signal_network": "mainnet",
		"whale_address": "0x1111111111111111111111111111111111111111",
		"coin": "BTC",
		"signal_kind": "manual_close",
		"side": "sell",
		"whale_px": "1",
		"whale_sz": "1",
		"signal_time_ms": 1700000000000,
		"contract_digest": "0123456789abcdef",
		"subscription_id": "sub-target"
	}`)
	sig, err := DecodeUrgentSignal(raw)
	if err != nil {
		t.Fatalf("DecodeUrgentSignal failed: %v", err)
	}
	if sig.TargetSubscriptionID != "sub-target" {
		t.Fatalf("expected TargetSubscriptionID=sub-target, got %q", sig.TargetSubscriptionID)
	}

	subs := &memSubStore{
		subs: []SubscriptionView{
			{ID: "sub-target", SignalNetwork: NetworkMainnet, ExecutionNetwork: NetworkTestnet, WhaleAddress: "0x1111111111111111111111111111111111111111", CopyAccountAddress: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", Status: "stopped", StopLossPct: decimal.RequireFromString("0.05")},
			{ID: "sub-other", SignalNetwork: NetworkMainnet, ExecutionNetwork: NetworkTestnet, WhaleAddress: "0x1111111111111111111111111111111111111111", CopyAccountAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", Status: "active", StopLossPct: decimal.RequireFromString("0.05")},
		},
	}
	var mu sync.Mutex
	var closedAccts []string
	signer := &fakeSigner{
		snapshot: HLAccountSnapshot{
			AccountValue: decimal.NewFromInt(1000),
			Withdrawable: decimal.NewFromInt(1000),
			PositionsByCoin: map[string]HLPositionSnapshot{
				"BTC": {Coin: "BTC", Szi: decimal.RequireFromString("0.1"), EntryPx: decimal.NewFromInt(50000)},
			},
		},
		placeFn: func(req PlaceOrderRequest) (HLPlaceResponse, error) {
			mu.Lock()
			closedAccts = append(closedAccts, strings.ToLower(req.AccountAddr))
			mu.Unlock()
			px := decimal.NewFromInt(50000)
			return HLPlaceResponse{Accepted: true, Filled: true, FilledSz: req.Size, AvgFillPx: &px}, nil
		},
	}
	eng := NewEngine(Config{InstanceID: "ce-test", FanoutConcurrency: 4, LeaseTTL: 5 * time.Second}, Dependencies{
		Subscriptions: subs,
		Epochs:        newMemEpochStore(time.Now),
		Orders:        newMemOrderStore(),
		Signer:        signer,
		Prices:        fakePrices{mid: decimal.NewFromInt(50000), asset: hlsdk.ResolvedPerpAsset{AssetIndex: 0, SzDecimals: 4}},
		Now:           time.Now,
	}, nil)
	if err := eng.processUrgentSignal(context.Background(), sig); err != nil {
		t.Fatalf("processUrgentSignal targeted failed: %v", err)
	}
	if len(closedAccts) != 1 || closedAccts[0] != "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("expected only target account closed, got %v", closedAccts)
	}

	// 无 TargetSubscriptionID 时应覆盖 active/paused/circuit_broken 但排除 stopped。
	subs.subs[0].Status = "paused"
	closedAccts = nil
	whaleClose := sig
	whaleClose.TargetSubscriptionID = ""
	whaleClose.SignalID = "sig-whale-close-2"
	if err := eng.processUrgentSignal(context.Background(), whaleClose); err != nil {
		t.Fatalf("processUrgentSignal whale close failed: %v", err)
	}
	if len(closedAccts) != 2 {
		t.Fatalf("expected active and paused subscriptions closed, got %v", closedAccts)
	}
}
