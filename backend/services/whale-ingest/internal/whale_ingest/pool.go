package whale_ingest

import (
	"context"
	"fmt"
	"hash/fnv"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"echelonfi/pkg/hlsdk"
)

type pooledConn struct {
	id        string
	conn      WSConn
	whales    map[string]struct{}
	idleSince int64
}

// ShardPoolManager 管理单实例内多条 WS 连接与稳定粘性分片算法，突破 HL 单连接 10 地址上限。
// 物理绑定单一 signal_network，任何跨网 WhaleKey 直接拒绝。
type ShardPoolManager struct {
	cfg         Config
	factory     WSConnFactory
	onFill      func(whale string, fill hlsdk.UserFill, isSnapshot bool, subscribedAtMs int64)
	onReconnect func(whales []string)
	nowFn       func() time.Time

	mu          sync.Mutex
	conns       map[string]*pooledConn
	whaleToConn map[string]string
	nextSeq     atomic.Uint64
	draining    atomic.Bool
}

// NewShardPoolManager 创建物理绑定 signal_network 的多 WS 连接池。
func NewShardPoolManager(
	cfg Config,
	factory WSConnFactory,
	onFill func(whale string, fill hlsdk.UserFill, isSnapshot bool, subscribedAtMs int64),
	onReconnect func(whales []string),
	nowFn func() time.Time,
) *ShardPoolManager {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &ShardPoolManager{
		cfg:         cfg,
		factory:     factory,
		onFill:      onFill,
		onReconnect: onReconnect,
		nowFn:       nowFn,
		conns:       make(map[string]*pooledConn),
		whaleToConn: make(map[string]string),
	}
}

// DiffWhales 计算当前已订阅集合与期望集合的对称差集（按规范化小写地址比较）。
func (p *ShardPoolManager) DiffWhales(desired []WhaleKey) (toAdd, toRemove []WhaleKey, err error) {
	desiredSet := make(map[string]struct{}, len(desired))
	for _, k := range desired {
		if k.SignalNetwork != p.cfg.SignalNetwork {
			return nil, nil, fmt.Errorf("%w: pool=%s got=%s addr=%s", ErrNetworkMismatch, p.cfg.SignalNetwork, k.SignalNetwork, k.WhaleAddress)
		}
		addr, normErr := NormalizeAddress(k.WhaleAddress)
		if normErr != nil {
			return nil, nil, normErr
		}
		desiredSet[addr] = struct{}{}
	}

	p.mu.Lock()
	defer p.mu.Unlock()

	for addr := range desiredSet {
		if _, exists := p.whaleToConn[addr]; !exists {
			toAdd = append(toAdd, WhaleKey{SignalNetwork: p.cfg.SignalNetwork, WhaleAddress: addr})
		}
	}
	for addr := range p.whaleToConn {
		if _, keep := desiredSet[addr]; !keep {
			toRemove = append(toRemove, WhaleKey{SignalNetwork: p.cfg.SignalNetwork, WhaleAddress: addr})
		}
	}
	slices.SortFunc(toAdd, func(a, b WhaleKey) int {
		if a.WhaleAddress < b.WhaleAddress {
			return -1
		}
		if a.WhaleAddress > b.WhaleAddress {
			return 1
		}
		return 0
	})
	slices.SortFunc(toRemove, func(a, b WhaleKey) int {
		if a.WhaleAddress < b.WhaleAddress {
			return -1
		}
		if a.WhaleAddress > b.WhaleAddress {
			return 1
		}
		return 0
	})
	return toAdd, toRemove, nil
}

// ApplyDiff 执行增量订阅与退订；既有地址粘性保留在原连接不抖动。
func (p *ShardPoolManager) ApplyDiff(ctx context.Context, toAdd, toRemove []WhaleKey) error {
	for _, k := range toRemove {
		if k.SignalNetwork != p.cfg.SignalNetwork {
			return fmt.Errorf("%w: pool=%s got=%s", ErrNetworkMismatch, p.cfg.SignalNetwork, k.SignalNetwork)
		}
		addr, err := NormalizeAddress(k.WhaleAddress)
		if err != nil {
			return err
		}
		if err = p.removeOne(ctx, addr); err != nil {
			return err
		}
	}
	for _, k := range toAdd {
		if k.SignalNetwork != p.cfg.SignalNetwork {
			return fmt.Errorf("%w: pool=%s got=%s", ErrNetworkMismatch, p.cfg.SignalNetwork, k.SignalNetwork)
		}
		addr, err := NormalizeAddress(k.WhaleAddress)
		if err != nil {
			return err
		}
		if err = p.addOne(ctx, addr); err != nil {
			return err
		}
	}
	return nil
}

func (p *ShardPoolManager) addOne(ctx context.Context, addr string) error {
	p.mu.Lock()
	if _, exists := p.whaleToConn[addr]; exists {
		p.mu.Unlock()
		return nil
	}
	target := p.pickConnLocked(addr)
	if target == nil {
		if len(p.conns) >= p.cfg.MaxWSConnsPerProcess {
			p.mu.Unlock()
			return fmt.Errorf("%w: max=%d", ErrConnPoolFull, p.cfg.MaxWSConnsPerProcess)
		}
		seq := p.nextSeq.Add(1)
		connID := fmt.Sprintf("ws-%s-%d", p.cfg.SignalNetwork, seq)
		p.mu.Unlock()

		wsConn, err := p.factory.Create(ctx, p.cfg.SignalNetwork, connID, p.onFill, p.onReconnect)
		if err != nil {
			return fmt.Errorf("create ws conn %s: %w", connID, err)
		}
		pc := &pooledConn{
			id:     connID,
			conn:   wsConn,
			whales: make(map[string]struct{}),
		}
		p.mu.Lock()
		p.conns[connID] = pc
		target = pc
	}
	target.whales[addr] = struct{}{}
	target.idleSince = 0
	p.whaleToConn[addr] = target.id
	conn := target.conn
	p.mu.Unlock()

	if err := conn.SubscribeUserFills(ctx, addr); err != nil {
		p.mu.Lock()
		delete(target.whales, addr)
		delete(p.whaleToConn, addr)
		if len(target.whales) == 0 {
			target.idleSince = p.nowFn().UnixMilli()
		}
		p.mu.Unlock()
		return fmt.Errorf("subscribe userFills %s on %s: %w", addr, target.id, err)
	}
	return nil
}

func (p *ShardPoolManager) removeOne(ctx context.Context, addr string) error {
	p.mu.Lock()
	connID, ok := p.whaleToConn[addr]
	if !ok {
		p.mu.Unlock()
		return nil
	}
	pc := p.conns[connID]
	conn := pc.conn
	p.mu.Unlock()

	if err := conn.UnsubscribeUserFills(ctx, addr); err != nil {
		return fmt.Errorf("unsubscribe userFills %s on %s: %w", addr, connID, err)
	}

	p.mu.Lock()
	if curID, exists := p.whaleToConn[addr]; exists && curID == connID {
		delete(p.whaleToConn, addr)
		if curPC, pcOK := p.conns[connID]; pcOK {
			delete(curPC.whales, addr)
			if len(curPC.whales) == 0 {
				curPC.idleSince = p.nowFn().UnixMilli()
			}
		}
	}
	p.mu.Unlock()
	return nil
}

// pickConnLocked 按最小负载粘性策略选连接：
// 1. 优先选活跃数 < TargetWhalesPerShard 且负载最低的连接（同负载用 FNV 稳定打破平局）；
// 2. 若全部 >= TargetWhalesPerShard，选 < MaxWhalesPerWSConn 且负载最低的连接；
// 3. 均满则返回 nil 触发新建连接。
func (p *ShardPoolManager) pickConnLocked(addr string) *pooledConn {
	var bestUnderTarget *pooledConn
	var bestUnderMax *pooledConn
	addrHash := fnv32(addr)

	for _, pc := range p.conns {
		cnt := len(pc.whales)
		if cnt < p.cfg.TargetWhalesPerShard {
			if isBetterConn(pc, bestUnderTarget, addrHash) {
				bestUnderTarget = pc
			}
		} else if cnt < p.cfg.MaxWhalesPerWSConn {
			if isBetterConn(pc, bestUnderMax, addrHash) {
				bestUnderMax = pc
			}
		}
	}
	if bestUnderTarget != nil {
		return bestUnderTarget
	}
	return bestUnderMax
}

func isBetterConn(candidate, current *pooledConn, addrHash uint32) bool {
	if current == nil {
		return true
	}
	if len(candidate.whales) != len(current.whales) {
		return len(candidate.whales) < len(current.whales)
	}
	return (fnv32(candidate.id) ^ addrHash) < (fnv32(current.id) ^ addrHash)
}

func fnv32(s string) uint32 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(s))
	return h.Sum32()
}

// ReapIdleConns 回收空置超过 IdleConnTTL 的 WS 连接以释放文件描述符。
func (p *ShardPoolManager) ReapIdleConns(ctx context.Context) int {
	nowMs := p.nowFn().UnixMilli()
	ttlMs := p.cfg.IdleConnTTL.Milliseconds()

	var toClose []*pooledConn
	p.mu.Lock()
	for id, pc := range p.conns {
		if len(pc.whales) == 0 && pc.idleSince > 0 && nowMs-pc.idleSince >= ttlMs {
			toClose = append(toClose, pc)
			delete(p.conns, id)
		}
	}
	p.mu.Unlock()

	for _, pc := range toClose {
		if err := pc.conn.Close(ctx); err != nil {
			slog.Default().Warn("close idle ws conn failed", slog.String("conn_id", pc.id), slog.String("error", err.Error()))
		}
	}
	return len(toClose)
}

// MarkDraining 标记连接池进入排水态。
func (p *ShardPoolManager) MarkDraining() {
	p.draining.Store(true)
}

// WaitAndClose 退订并关闭池内全部 WS 连接。
func (p *ShardPoolManager) WaitAndClose(ctx context.Context) error {
	p.draining.Store(true)
	p.mu.Lock()
	conns := make([]*pooledConn, 0, len(p.conns))
	for _, pc := range p.conns {
		conns = append(conns, pc)
	}
	p.conns = make(map[string]*pooledConn)
	p.whaleToConn = make(map[string]string)
	p.mu.Unlock()

	var firstErr error
	for _, pc := range conns {
		for addr := range pc.whales {
			if err := pc.conn.UnsubscribeUserFills(ctx, addr); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		if err := pc.conn.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Snapshot 返回连接池当前只读观测快照。
func (p *ShardPoolManager) Snapshot() PoolHealthSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	snap := PoolHealthSnapshot{
		SignalNetwork: p.cfg.SignalNetwork,
		ConnCount:     len(p.conns),
		TotalWhales:   len(p.whaleToConn),
		Conns:         make([]ConnSnapshot, 0, len(p.conns)),
	}
	for _, pc := range p.conns {
		whales := make([]string, 0, len(pc.whales))
		for addr := range pc.whales {
			whales = append(whales, addr)
		}
		slices.Sort(whales)
		snap.Conns = append(snap.Conns, ConnSnapshot{
			ConnID:      pc.id,
			WhaleCount:  len(whales),
			Whales:      whales,
			IdleSinceMs: pc.idleSince,
		})
	}
	slices.SortFunc(snap.Conns, func(a, b ConnSnapshot) int {
		if a.ConnID < b.ConnID {
			return -1
		}
		if a.ConnID > b.ConnID {
			return 1
		}
		return 0
	})
	return snap
}
