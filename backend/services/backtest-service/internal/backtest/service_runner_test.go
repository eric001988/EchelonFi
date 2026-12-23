package backtest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"
	"echelonfi/gen/echelon/common"
	internalpb "echelonfi/gen/echelon/internalpb"
	"echelonfi/gen/echelon/internalpb/internalpbconnect"
	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
	"echelonfi/internal/platform/hmacauth"
	"github.com/shopspring/decimal"
)

type memJobRepo struct {
	mu          sync.Mutex
	seq         int64
	jobs        map[string]pg.BacktestJob
	checkpoints map[string]pg.BacktestJobCheckpoint
	events      []pg.BacktestJobEvent
	rejectRenew bool
}

func newMemJobRepo() *memJobRepo {
	return &memJobRepo{
		jobs:        make(map[string]pg.BacktestJob),
		checkpoints: make(map[string]pg.BacktestJobCheckpoint),
	}
}

func (r *memJobRepo) InsertBacktestJobOrGet(_ context.Context, arg pg.InsertBacktestJobParams) (pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, j := range r.jobs {
		if j.UserID == arg.UserID && j.IdempotencyKey == arg.IdempotencyKey {
			return pg.BacktestJob{}, ErrJobNotFound
		}
	}
	r.seq++
	id := fmt.Sprintf("00000000-0000-0000-0000-%012d", r.seq)
	now := time.Now().UTC()
	job := pg.BacktestJob{
		ID:             id,
		UserID:         arg.UserID,
		IdempotencyKey: arg.IdempotencyKey,
		Name:           arg.Name,
		Network:        arg.Network,
		DatasetSplit:   arg.DatasetSplit,
		Status:         "created",
		WindowStartMs:  arg.WindowStartMs,
		WindowEndMs:    arg.WindowEndMs,
		ConfigSnapshot: append([]byte(nil), arg.ConfigSnapshot...),
		ProgressPct:    decimal.Zero,
		StateEpoch:     0,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	r.jobs[id] = job
	return job, nil
}

func (r *memJobRepo) GetBacktestJob(_ context.Context, id string) (pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	j, ok := r.jobs[id]
	if !ok {
		return pg.BacktestJob{}, ErrJobNotFound
	}
	return j, nil
}

func (r *memJobRepo) GetBacktestJobByUserAndIdempotencyKey(_ context.Context, userID, idempotencyKey string) (pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, j := range r.jobs {
		if j.UserID == userID && j.IdempotencyKey == idempotencyKey {
			return j, nil
		}
	}
	return pg.BacktestJob{}, ErrJobNotFound
}

func (r *memJobRepo) ListBacktestJobsByUser(_ context.Context, userID string, limit, offset int32) ([]pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var matched []pg.BacktestJob
	for _, j := range r.jobs {
		if j.UserID == userID {
			matched = append(matched, j)
		}
	}
	start := int(offset)
	if start >= len(matched) {
		return nil, nil
	}
	end := min(start+int(limit), len(matched))
	return matched[start:end], nil
}

func (r *memJobRepo) ClaimBacktestJobs(_ context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now().UTC()
	exp := now.Add(time.Duration(leaseSecs) * time.Second)
	var claimed []pg.BacktestJob
	for id, j := range r.jobs {
		if int32(len(claimed)) >= limit {
			break
		}
		expired := j.OwnerInstanceID == "" || j.LeaseExpiresAt == nil || j.LeaseExpiresAt.Before(now)
		if j.Status == "created" || (j.Status == "running" && expired) {
			j.Status = "running"
			j.OwnerInstanceID = ownerInstanceID
			j.LeaseExpiresAt = &exp
			j.StateEpoch++
			j.UpdatedAt = now
			r.jobs[id] = j
			claimed = append(claimed, j)
		}
	}
	return claimed, nil
}

func (r *memJobRepo) RenewBacktestJobLease(_ context.Context, id, ownerInstanceID string, stateEpoch int64, leaseSecs int32) (pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.rejectRenew {
		return pg.BacktestJob{}, ErrStaleEpoch
	}
	j, ok := r.jobs[id]
	if !ok || j.OwnerInstanceID != ownerInstanceID || j.StateEpoch != stateEpoch {
		return pg.BacktestJob{}, ErrStaleEpoch
	}
	exp := time.Now().UTC().Add(time.Duration(leaseSecs) * time.Second)
	j.LeaseExpiresAt = &exp
	r.jobs[id] = j
	return j, nil
}

func (r *memJobRepo) ReleaseBacktestJobOnDrain(_ context.Context, id, ownerInstanceID string, stateEpoch int64) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	j, ok := r.jobs[id]
	if !ok || j.OwnerInstanceID != ownerInstanceID || j.StateEpoch != stateEpoch {
		return nil
	}
	j.OwnerInstanceID = ""
	j.LeaseExpiresAt = nil
	r.jobs[id] = j
	return nil
}

func (r *memJobRepo) UpdateBacktestJobProgress(_ context.Context, arg pg.UpdateBacktestJobProgressParams) (pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	j, ok := r.jobs[arg.ID]
	if !ok || j.StateEpoch != arg.StateEpoch || j.Status != "running" {
		return pg.BacktestJob{}, ErrStaleEpoch
	}
	j.ProgressPct = arg.ProgressPct
	j.ProcessedEvents = arg.ProcessedEvents
	j.TotalEventsEst = arg.TotalEventsEst
	r.jobs[arg.ID] = j
	return j, nil
}

func (r *memJobRepo) UpdateBacktestJobTerminal(_ context.Context, arg pg.UpdateBacktestJobTerminalParams) (pg.BacktestJob, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	j, ok := r.jobs[arg.ID]
	if !ok || j.StateEpoch != arg.StateEpoch {
		return pg.BacktestJob{}, ErrStaleEpoch
	}
	j.Status = arg.Status
	j.OwnerInstanceID = ""
	j.LeaseExpiresAt = nil
	if arg.ArtifactPath != nil {
		j.ArtifactPath = *arg.ArtifactPath
	}
	if arg.SummaryMetrics != nil {
		j.SummaryMetrics = append([]byte(nil), arg.SummaryMetrics...)
	}
	if arg.ErrorMessage != nil {
		j.ErrorMessage = *arg.ErrorMessage
	}
	r.jobs[arg.ID] = j
	return j, nil
}

func (r *memJobRepo) UpsertBacktestCheckpoint(_ context.Context, arg pg.UpsertBacktestCheckpointParams) (pg.BacktestJobCheckpoint, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if cur, exists := r.checkpoints[arg.JobID]; exists && arg.StateEpoch < cur.StateEpoch {
		return pg.BacktestJobCheckpoint{}, ErrStaleEpoch
	}
	cp := pg.BacktestJobCheckpoint{
		JobID:           arg.JobID,
		StateEpoch:      arg.StateEpoch,
		CursorTimeMs:    arg.CursorTimeMs,
		CursorSignalID:  arg.CursorSignalID,
		ProcessedEvents: arg.ProcessedEvents,
		PortfolioState:  append([]byte(nil), arg.PortfolioState...),
		MetricsAcc:      append([]byte(nil), arg.MetricsAcc...),
		UpdatedAt:       time.Now().UTC(),
	}
	r.checkpoints[arg.JobID] = cp
	return cp, nil
}

func (r *memJobRepo) GetBacktestCheckpoint(_ context.Context, jobID string) (pg.BacktestJobCheckpoint, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	cp, ok := r.checkpoints[jobID]
	if !ok {
		return pg.BacktestJobCheckpoint{}, ErrCheckpointNotFound
	}
	return cp, nil
}

func (r *memJobRepo) InsertBacktestJobEvent(_ context.Context, jobID, eventType string, payloadJSON []byte) (pg.BacktestJobEvent, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	ev := pg.BacktestJobEvent{
		Seq:         int64(len(r.events) + 1),
		JobID:       jobID,
		EventType:   eventType,
		PayloadJSON: append([]byte(nil), payloadJSON...),
		CreatedAt:   time.Now().UTC(),
	}
	r.events = append(r.events, ev)
	return ev, nil
}

func (r *memJobRepo) ListBacktestJobEventsAfter(_ context.Context, jobID string, afterSeq int64, limit int32) ([]pg.BacktestJobEvent, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []pg.BacktestJobEvent
	for _, ev := range r.events {
		if ev.JobID == jobID && ev.Seq > afterSeq {
			out = append(out, ev)
			if int32(len(out)) >= limit {
				break
			}
		}
	}
	return out, nil
}

type memEventPublisher struct {
	mu       sync.Mutex
	subjects []string
	msgIDs   []string
}

func (p *memEventPublisher) Publish(_ context.Context, subject, msgID string, _ []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.subjects = append(p.subjects, subject)
	p.msgIDs = append(p.msgIDs, msgID)
	return nil
}

type hmacRoundTripper struct {
	secret []byte
	now    func() time.Time
	base   http.RoundTripper
}

func (rt *hmacRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(req.Body)
		body = buf.Bytes()
		req.Body = &bytesReadCloser{Reader: bytes.NewReader(body)}
	}
	hmacauth.SignRequest(req, rt.secret, body, rt.now())
	return rt.base.RoundTrip(req)
}

type bytesReadCloser struct{ *bytes.Reader }

func (bytesReadCloser) Close() error { return nil }

func TestSixInternalRPCsAndHMACMiddleware(t *testing.T) {
	secret := []byte("super-secret-internal-hmac")
	now := time.Unix(1_700_000_000, 0).UTC()
	nowFn := func() time.Time { return now }

	repo := newMemJobRepo()
	svc, err := NewService(ServiceOptions{Jobs: repo, NowFn: nowFn})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /livez", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	if _, err = RegisterInternalRPC(mux, svc, secret, nowFn); err != nil {
		t.Fatalf("RegisterInternalRPC failed: %v", err)
	}
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// /livez 免 HMAC。
	liveResp, err := http.Get(srv.URL + "/livez")
	if err != nil {
		t.Fatalf("GET /livez failed: %v", err)
	}
	_ = liveResp.Body.Close()
	if liveResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for /livez, got %d", liveResp.StatusCode)
	}

	// 未签名请求被 HMAC 中间件拦截（401）。
	unsignedClient := internalpbconnect.NewBacktestInternalServiceClient(srv.Client(), srv.URL)
	_, err = unsignedClient.GetBacktestJobStatus(context.Background(), connect.NewRequest(&internalpb.GetBacktestJobStatusRequest{JobId: "x"}))
	if err == nil {
		t.Fatalf("expected error for unsigned RPC call")
	}

	// 签名客户端走通全部 6 个 RPC。
	signedHTTP := &http.Client{
		Transport: &hmacRoundTripper{secret: secret, now: nowFn, base: http.DefaultTransport},
	}
	client := internalpbconnect.NewBacktestInternalServiceClient(signedHTTP, srv.URL)
	cfgJSON := `{"whale_addresses":["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],"initial_equity_usdc":"5000","max_single_margin_ratio":"0.2"}`

	sub1, err := client.SubmitBacktestJobInternal(context.Background(), connect.NewRequest(&internalpb.SubmitBacktestJobInternalRequest{
		SubjectId:          "user-1",
		IdempotencyKey:     "idem-1",
		Name:               "bt-demo",
		Network:            common.NetworkMode_NETWORK_MODE_MAINNET,
		DatasetSplit:       "validation",
		TimeRange:          &common.TimeRange{StartMs: 1000, EndMs: 5000},
		ConfigSnapshotJson: cfgJSON,
	}))
	if err != nil {
		t.Fatalf("SubmitBacktestJobInternal failed: %v", err)
	}
	jobID := sub1.Msg.GetJobId()

	// 幂等重复提交返回同一 job_id。
	sub2, err := client.SubmitBacktestJobInternal(context.Background(), connect.NewRequest(&internalpb.SubmitBacktestJobInternalRequest{
		SubjectId:          "user-1",
		IdempotencyKey:     "idem-1",
		Name:               "bt-demo",
		Network:            common.NetworkMode_NETWORK_MODE_MAINNET,
		DatasetSplit:       "validation",
		TimeRange:          &common.TimeRange{StartMs: 1000, EndMs: 5000},
		ConfigSnapshotJson: cfgJSON,
	}))
	if err != nil || sub2.Msg.GetJobId() != jobID {
		t.Fatalf("expected idempotent same job_id %s, got %s (err=%v)", jobID, sub2.Msg.GetJobId(), err)
	}

	// Pause -> Resume -> GetStatus -> Cancel
	pauseResp, err := client.PauseBacktestJobInternal(context.Background(), connect.NewRequest(&internalpb.PauseBacktestJobInternalRequest{
		JobId:     jobID,
		SubjectId: "user-1",
		Reason:    "user pause",
	}))
	if err != nil || pauseResp.Msg.GetStatus() != "paused" {
		t.Fatalf("pause failed: resp=%v err=%v", pauseResp, err)
	}

	resumeResp, err := client.ResumeBacktestJobInternal(context.Background(), connect.NewRequest(&internalpb.ResumeBacktestJobInternalRequest{
		JobId:     jobID,
		SubjectId: "user-1",
	}))
	if err != nil || resumeResp.Msg.GetStatus() != "running" {
		t.Fatalf("resume failed: resp=%v err=%v", resumeResp, err)
	}

	stResp, err := client.GetBacktestJobStatus(context.Background(), connect.NewRequest(&internalpb.GetBacktestJobStatusRequest{JobId: jobID}))
	if err != nil || stResp.Msg.GetStatus() != "running" {
		t.Fatalf("status failed: resp=%v err=%v", stResp, err)
	}

	// 写入断点并验证 GetBacktestCheckpoint。
	_, err = repo.UpsertBacktestCheckpoint(context.Background(), pg.UpsertBacktestCheckpointParams{
		JobID:           jobID,
		StateEpoch:      1,
		CursorTimeMs:    2000,
		CursorSignalID:  "0xaa:1",
		ProcessedEvents: 1,
		PortfolioState:  []byte(`{}`),
		MetricsAcc:      []byte(`{}`),
	})
	if err != nil {
		t.Fatalf("seed checkpoint failed: %v", err)
	}
	cpResp, err := client.GetBacktestCheckpoint(context.Background(), connect.NewRequest(&internalpb.GetBacktestCheckpointRequest{JobId: jobID}))
	if err != nil || cpResp.Msg.GetCursorTimeMs() != 2000 || cpResp.Msg.GetCursorSignalId() != "0xaa:1" {
		t.Fatalf("checkpoint failed: resp=%v err=%v", cpResp, err)
	}

	cancelResp, err := client.CancelBacktestJobInternal(context.Background(), connect.NewRequest(&internalpb.CancelBacktestJobInternalRequest{
		JobId:     jobID,
		SubjectId: "user-1",
		Reason:    "done",
	}))
	if err != nil || cancelResp.Msg.GetStatus() != "cancelled" {
		t.Fatalf("cancel failed: resp=%v err=%v", cancelResp, err)
	}
}

func TestParseJobConfig_SizingModeMutualExclusion(t *testing.T) {
	const w = `"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`
	cases := []struct {
		name string
		raw  string
	}{
		{"proportional with fixed_margin", `{"whale_addresses":[` + w + `],"sizing_mode":"proportional","fixed_margin_usdc":"100"}`},
		{"proportional with equity_pct", `{"whale_addresses":[` + w + `],"sizing_mode":"proportional","equity_pct":"0.05"}`},
		{"fixed_margin with both", `{"whale_addresses":[` + w + `],"sizing_mode":"fixed_margin","fixed_margin_usdc":"100","equity_pct":"0.05"}`},
	}
	for _, tc := range cases {
		if _, err := ParseJobConfig([]byte(tc.raw)); err == nil {
			t.Fatalf("%s: expected mutual exclusion error", tc.name)
		}
	}
	okCfg, err := ParseJobConfig([]byte(`{"whale_addresses":[` + w + `],"sizing_mode":"proportional"}`))
	if err != nil || okCfg.SizingMode != "proportional" {
		t.Fatalf("valid proportional config rejected: cfg=%+v err=%v", okCfg, err)
	}
}

type rateLimitModel struct{}

func (rateLimitModel) Evaluate(_ context.Context, _ DecisionRequest) (DecisionResponse, error) {
	return DecisionResponse{}, fmt.Errorf("%w: status=429 too many requests", ErrRetryableGemini)
}

func TestCachedDecisionEvaluator_DegradesOn429(t *testing.T) {
	eval := NewCachedDecisionEvaluator(DefaultModelName, newMemPromptCache(), nil, rateLimitModel{}, 1, 100, nil)
	res, err := eval.Evaluate(context.Background(), "u1", "p", "ph", "{}", "qh", 100)
	if err != nil {
		t.Fatalf("expected graceful rule-layer degrade on 429, got err=%v", err)
	}
	if !res.Decision.Degraded || res.Decision.Action != "follow" {
		t.Fatalf("expected degraded follow decision, got %+v", res.Decision)
	}
}

func TestRunnerCheckpointResumeAndDrain(t *testing.T) {
	const whale = "0x3333333333333333333333333333333333333333"
	t0 := int64(1_700_000_000_000)
	fills := []ch.TraderFillRow{
		{Network: "mainnet", TraderAddress: whale, Tid: 1, Coin: "BTC", Side: "B", Dir: "Open Long", Px: decimal.NewFromInt(30000), Sz: decimal.NewFromInt(1), NotionalUSD: decimal.NewFromInt(30000), FillTimeMs: t0 + 1000},
		{Network: "mainnet", TraderAddress: whale, Tid: 2, Coin: "BTC", Side: "B", Dir: "Open Long", Px: decimal.NewFromInt(31000), Sz: decimal.NewFromInt(1), NotionalUSD: decimal.NewFromInt(31000), FillTimeMs: t0 + 2000},
		{Network: "mainnet", TraderAddress: whale, Tid: 3, Coin: "BTC", Side: "A", Dir: "Close Long", Px: decimal.NewFromInt(32000), Sz: decimal.NewFromInt(2), NotionalUSD: decimal.NewFromInt(64000), FillTimeMs: t0 + 3000},
		{Network: "mainnet", TraderAddress: whale, Tid: 4, Coin: "ETH", Side: "B", Dir: "Open Long", Px: decimal.NewFromInt(2000), Sz: decimal.NewFromInt(1), NotionalUSD: decimal.NewFromInt(2000), FillTimeMs: t0 + 4000},
	}

	rawCfg := []byte(`{
		"whale_addresses": ["` + whale + `"],
		"initial_equity_usdc": "10000",
		"leverage": "2",
		"sizing_mode": "fixed_margin",
		"fixed_margin_usdc": "1000",
		"max_single_margin_ratio": "0.25",
		"taker_fee_bps": "5",
		"sim_slippage_bps": "2"
	}`)
	parsedCfg, err := ParseJobConfig(rawCfg)
	if err != nil {
		t.Fatalf("ParseJobConfig failed: %v", err)
	}

	// 基线：一次性无中断跑完。
	market := &staticMarketStore{fills: map[string][]ch.TraderFillRow{whale: fills}}
	eval := NewCachedDecisionEvaluator(DefaultModelName, newMemPromptCache(), nil, deterministicModel{}, 2, 100, nil)
	baseRes, err := NewEngine(market, nil, eval, nil).Run(context.Background(), EngineInput{
		JobID: "base", UserID: "u1", Network: "mainnet", WindowStartMs: t0, WindowEndMs: t0 + 10_000, Config: parsedCfg,
	}, EngineHooks{})
	if err != nil {
		t.Fatalf("baseline run failed: %v", err)
	}

	// 断点续跑：先只运行前 2 笔，再从 checkpoint 接管完成剩余 2 笔。
	repo := newMemJobRepo()
	job, err := repo.InsertBacktestJobOrGet(context.Background(), pg.InsertBacktestJobParams{
		UserID: "u1", IdempotencyKey: "resume-1", Name: "resume-job", Network: "mainnet", DatasetSplit: "validation",
		WindowStartMs: t0, WindowEndMs: t0 + 10_000, ConfigSnapshot: rawCfg,
	})
	if err != nil {
		t.Fatalf("insert job failed: %v", err)
	}

	partCtx, cancelPart := context.WithCancel(context.Background())
	halfEngine := NewEngine(market, nil, eval, nil)
	var savedSnap EngineSnapshot
	_, _ = halfEngine.Run(partCtx, EngineInput{
		JobID: job.ID, UserID: "u1", Network: "mainnet", WindowStartMs: t0, WindowEndMs: t0 + 10_000, Config: parsedCfg,
	}, EngineHooks{
		OnTradeEvent: func(_ context.Context, _ TradeEventRecord, snap EngineSnapshot) error {
			savedSnap = snap
			if snap.ProcessedEvents == 2 {
				cancelPart()
			}
			return nil
		},
	})

	// 持久化中途断点，并模拟实例接管运行剩余部分。
	pBytes, _ := json.Marshal(savedSnap.Portfolio)
	mBytes, _ := json.Marshal(savedSnap.Metrics)
	if _, err = repo.UpsertBacktestCheckpoint(context.Background(), pg.UpsertBacktestCheckpointParams{
		JobID: job.ID, StateEpoch: 1, CursorTimeMs: savedSnap.CursorTimeMs, CursorSignalID: savedSnap.CursorSignalID,
		ProcessedEvents: savedSnap.ProcessedEvents, PortfolioState: pBytes, MetricsAcc: mBytes,
	}); err != nil {
		t.Fatalf("save checkpoint failed: %v", err)
	}

	pub := &memEventPublisher{}
	runner := NewRunner(Dependencies{
		Jobs:        repo,
		PromptCache: newMemPromptCache(),
		Market:      market,
		Events:      pub,
		Model:       deterministicModel{},
	}, Config{
		OwnerInstanceID:       "inst-new",
		LeaseSeconds:          15,
		RenewInterval:         100 * time.Millisecond,
		ClaimInterval:         50 * time.Millisecond,
		CheckpointEveryEvents: 1,
		ArtifactDir:           t.TempDir(),
	})

	if err = runner.ClaimOnce(context.Background()); err != nil {
		t.Fatalf("ClaimOnce failed: %v", err)
	}
	runner.Wait()

	finalJob, err := repo.GetBacktestJob(context.Background(), job.ID)
	if err != nil {
		t.Fatalf("GetBacktestJob failed: %v", err)
	}
	if finalJob.Status != "completed" {
		t.Fatalf("expected completed status, got %s (err=%s)", finalJob.Status, finalJob.ErrorMessage)
	}
	if finalJob.ProcessedEvents != 4 {
		t.Fatalf("expected 4 processed events, got %d", finalJob.ProcessedEvents)
	}
	var resumedSum SimulationSummary
	if err = json.Unmarshal(finalJob.SummaryMetrics, &resumedSum); err != nil {
		t.Fatalf("unmarshal summary failed: %v", err)
	}
	if !resumedSum.Blind.FinalEquityUSDC.Equal(baseRes.Summary.Blind.FinalEquityUSDC) {
		t.Fatalf("blind final equity mismatch: resumed=%s base=%s", resumedSum.Blind.FinalEquityUSDC, baseRes.Summary.Blind.FinalEquityUSDC)
	}
	if !resumedSum.Model.FinalEquityUSDC.Equal(baseRes.Summary.Model.FinalEquityUSDC) {
		t.Fatalf("model final equity mismatch: resumed=%s base=%s", resumedSum.Model.FinalEquityUSDC, baseRes.Summary.Model.FinalEquityUSDC)
	}
	if len(pub.subjects) == 0 {
		t.Fatalf("expected progress events published to EVT_DOMAIN")
	}

	// 验证优雅排水：保持 status='running' 并释放租约。
	drainJob, err := repo.InsertBacktestJobOrGet(context.Background(), pg.InsertBacktestJobParams{
		UserID: "u1", IdempotencyKey: "drain-1", Name: "drain-job", Network: "mainnet", DatasetSplit: "validation",
		WindowStartMs: t0, WindowEndMs: t0 + 10_000, ConfigSnapshot: rawCfg,
	})
	if err != nil {
		t.Fatalf("insert drain job failed: %v", err)
	}
	slowModel := &blockingModel{entered: make(chan struct{})}
	drainRunner := NewRunner(Dependencies{
		Jobs:        repo,
		PromptCache: newMemPromptCache(),
		Market:      market,
		Model:       slowModel,
	}, Config{
		OwnerInstanceID: "inst-drain",
		LeaseSeconds:    15,
		RenewInterval:   50 * time.Millisecond,
		ClaimInterval:   50 * time.Millisecond,
		ArtifactDir:     t.TempDir(),
	})
	runCtx, cancelRun := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() { doneCh <- drainRunner.Run(runCtx) }()
	<-slowModel.entered
	cancelRun()
	if err = <-doneCh; err != nil {
		t.Fatalf("drain runner returned error: %v", err)
	}
	afterDrain, err := repo.GetBacktestJob(context.Background(), drainJob.ID)
	if err != nil {
		t.Fatalf("GetBacktestJob after drain failed: %v", err)
	}
	if afterDrain.Status != "running" || afterDrain.OwnerInstanceID != "" {
		t.Fatalf("expected running with cleared owner after drain, got status=%s owner=%q", afterDrain.Status, afterDrain.OwnerInstanceID)
	}
}

type blockingModel struct {
	once    sync.Once
	entered chan struct{}
}

func (b *blockingModel) Evaluate(ctx context.Context, _ DecisionRequest) (DecisionResponse, error) {
	b.once.Do(func() { close(b.entered) })
	<-ctx.Done()
	return DecisionResponse{}, ctx.Err()
}
