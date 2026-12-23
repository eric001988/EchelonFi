package ai_research

import (
	"context"
	"errors"
	"fmt"

	"echelonfi/internal/model/ch"
	"echelonfi/internal/model/pg"
)

var (
	// ErrNotFound 表示仓储中未找到目标记录。
	ErrNotFound = errors.New("research record not found")

	// ErrUniqueConflict 表示仓储写入触发唯一约束冲突（如幂等键或盲测窗口重复）。
	ErrUniqueConflict = errors.New("research unique constraint conflict")
)

// Repository 定义 AI 研究服务所需的 PostgreSQL 持久化门面接口（零直引 pgx）。
type Repository interface {
	RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error
	InsertExperimentRound(ctx context.Context, arg pg.InsertExperimentRoundParams) (pg.ResearchExperimentRound, error)
	GetExperimentRound(ctx context.Context, id string) (pg.ResearchExperimentRound, error)
	ListExperimentRoundWindows(ctx context.Context) ([]pg.ExperimentRoundWindow, error)
	ClaimExperimentRounds(ctx context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]pg.ResearchExperimentRound, error)
	UpdateExperimentRoundResult(ctx context.Context, arg pg.UpdateExperimentRoundResultParams) (pg.ResearchExperimentRound, error)
	InsertAgentRun(ctx context.Context, arg pg.InsertAgentRunParams) (pg.ResearchAgentRun, error)
	ListAgentRunsByRound(ctx context.Context, roundID string) ([]pg.ResearchAgentRun, error)
	InsertProposal(ctx context.Context, arg pg.InsertProposalParams) (pg.ResearchProposal, error)
	GetProposal(ctx context.Context, id string) (pg.ResearchProposal, error)
	ListProposalsByStatus(ctx context.Context, status string, limit, offset int32) ([]pg.ResearchProposal, error)
	AdvanceProposalStatusCAS(ctx context.Context, arg pg.AdvanceProposalStatusCASParams) (pg.ResearchProposal, error)
	InsertProposalEvent(ctx context.Context, proposalID, fromStatus, toStatus, actor string, detailJSON []byte) (pg.ResearchProposalEvent, error)
	ListProposalEvents(ctx context.Context, proposalID string) ([]pg.ResearchProposalEvent, error)
}

// PGStoreAdapter 将 *pg.Store 适配为 Repository。
type PGStoreAdapter struct {
	store *pg.Store
}

var _ Repository = (*PGStoreAdapter)(nil)

// NewPGStoreAdapter 构造 PG 仓储适配器。
func NewPGStoreAdapter(store *pg.Store) *PGStoreAdapter {
	return &PGStoreAdapter{store: store}
}

func (a *PGStoreAdapter) RunInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	if err := a.store.RunInTx(ctx, fn); err != nil {
		return fmt.Errorf("research pg tx: %w", err)
	}
	return nil
}

func mapPGError(op string, err error) error {
	if pg.IsNotFound(err) {
		return fmt.Errorf("%s: %w: %w", op, ErrNotFound, err)
	}
	if pg.IsUniqueViolation(err) {
		return fmt.Errorf("%s: %w: %w", op, ErrUniqueConflict, err)
	}
	return fmt.Errorf("%s: %w", op, err)
}

func (a *PGStoreAdapter) InsertExperimentRound(ctx context.Context, arg pg.InsertExperimentRoundParams) (pg.ResearchExperimentRound, error) {
	row, err := a.store.InsertExperimentRound(ctx, arg)
	if err != nil {
		return pg.ResearchExperimentRound{}, mapPGError("research insert experiment round", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) GetExperimentRound(ctx context.Context, id string) (pg.ResearchExperimentRound, error) {
	row, err := a.store.GetExperimentRound(ctx, id)
	if err != nil {
		return pg.ResearchExperimentRound{}, mapPGError("research get experiment round", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) ListExperimentRoundWindows(ctx context.Context) ([]pg.ExperimentRoundWindow, error) {
	rows, err := a.store.ListExperimentRoundWindows(ctx)
	if err != nil {
		return nil, mapPGError("research list experiment round windows", err)
	}
	return rows, nil
}

func (a *PGStoreAdapter) ClaimExperimentRounds(ctx context.Context, ownerInstanceID string, leaseSecs, limit int32) ([]pg.ResearchExperimentRound, error) {
	rows, err := a.store.ClaimExperimentRounds(ctx, ownerInstanceID, leaseSecs, limit)
	if err != nil {
		return nil, mapPGError("research claim experiment rounds", err)
	}
	return rows, nil
}

func (a *PGStoreAdapter) UpdateExperimentRoundResult(ctx context.Context, arg pg.UpdateExperimentRoundResultParams) (pg.ResearchExperimentRound, error) {
	row, err := a.store.UpdateExperimentRoundResult(ctx, arg)
	if err != nil {
		return pg.ResearchExperimentRound{}, mapPGError("research update experiment round result", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) InsertAgentRun(ctx context.Context, arg pg.InsertAgentRunParams) (pg.ResearchAgentRun, error) {
	row, err := a.store.InsertAgentRun(ctx, arg)
	if err != nil {
		return pg.ResearchAgentRun{}, mapPGError("research insert agent run", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) ListAgentRunsByRound(ctx context.Context, roundID string) ([]pg.ResearchAgentRun, error) {
	rows, err := a.store.ListAgentRunsByRound(ctx, roundID)
	if err != nil {
		return nil, mapPGError("research list agent runs", err)
	}
	return rows, nil
}

func (a *PGStoreAdapter) InsertProposal(ctx context.Context, arg pg.InsertProposalParams) (pg.ResearchProposal, error) {
	row, err := a.store.InsertProposal(ctx, arg)
	if err != nil {
		return pg.ResearchProposal{}, mapPGError("research insert proposal", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) GetProposal(ctx context.Context, id string) (pg.ResearchProposal, error) {
	row, err := a.store.GetProposal(ctx, id)
	if err != nil {
		return pg.ResearchProposal{}, mapPGError("research get proposal", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) ListProposalsByStatus(ctx context.Context, status string, limit, offset int32) ([]pg.ResearchProposal, error) {
	rows, err := a.store.ListProposalsByStatus(ctx, status, limit, offset)
	if err != nil {
		return nil, mapPGError("research list proposals by status", err)
	}
	return rows, nil
}

func (a *PGStoreAdapter) AdvanceProposalStatusCAS(ctx context.Context, arg pg.AdvanceProposalStatusCASParams) (pg.ResearchProposal, error) {
	row, err := a.store.AdvanceProposalStatusCAS(ctx, arg)
	if err != nil {
		return pg.ResearchProposal{}, mapPGError("research advance proposal status cas", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) InsertProposalEvent(ctx context.Context, proposalID, fromStatus, toStatus, actor string, detailJSON []byte) (pg.ResearchProposalEvent, error) {
	row, err := a.store.InsertProposalEvent(ctx, proposalID, fromStatus, toStatus, actor, detailJSON)
	if err != nil {
		return pg.ResearchProposalEvent{}, mapPGError("research insert proposal event", err)
	}
	return row, nil
}

func (a *PGStoreAdapter) ListProposalEvents(ctx context.Context, proposalID string) ([]pg.ResearchProposalEvent, error) {
	rows, err := a.store.ListProposalEvents(ctx, proposalID)
	if err != nil {
		return nil, mapPGError("research list proposal events", err)
	}
	return rows, nil
}

// ResearchDataReader 定义只读脱敏 ClickHouse 视图读取契约。
// 实现仅允许读取 echelonfi.v_intel_media_anonymized / echelonfi.v_trader_fills_dedup 等去重脱敏视图，严禁裸 FINAL。
type ResearchDataReader interface {
	ReadAnonymizedIntelPIT(ctx context.Context, q ch.AnonymizedIntelPITQuery) ([]ch.AnonymizedIntelRow, error)
	ReadWhaleFillsPIT(ctx context.Context, q ch.WhaleFillsPITQuery) ([]ch.TraderFillRow, error)
	ReadWhaleStatsWindow(ctx context.Context, network, traderAddress string, fromMs, toMs int64) (ch.WhaleStatsWindow, error)
}

// CHReaderAdapter 将受限只读 *ch.Client 适配为 ResearchDataReader。
type CHReaderAdapter struct {
	client *ch.Client
}

var _ ResearchDataReader = (*CHReaderAdapter)(nil)

// NewCHReaderAdapter 构造只读 CH 视图适配器。
func NewCHReaderAdapter(client *ch.Client) *CHReaderAdapter {
	return &CHReaderAdapter{client: client}
}

func (a *CHReaderAdapter) ReadAnonymizedIntelPIT(ctx context.Context, q ch.AnonymizedIntelPITQuery) ([]ch.AnonymizedIntelRow, error) {
	rows, err := a.client.ReadAnonymizedIntelPIT(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("read anonymized intel pit: %w", err)
	}
	return rows, nil
}

func (a *CHReaderAdapter) ReadWhaleFillsPIT(ctx context.Context, q ch.WhaleFillsPITQuery) ([]ch.TraderFillRow, error) {
	rows, err := a.client.ReadWhaleFillsPIT(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("read whale fills pit: %w", err)
	}
	return rows, nil
}

func (a *CHReaderAdapter) ReadWhaleStatsWindow(ctx context.Context, network, traderAddress string, fromMs, toMs int64) (ch.WhaleStatsWindow, error) {
	stats, err := a.client.ReadWhaleStatsWindow(ctx, network, traderAddress, fromMs, toMs)
	if err != nil {
		return ch.WhaleStatsWindow{}, fmt.Errorf("read whale stats window: %w", err)
	}
	return stats, nil
}
