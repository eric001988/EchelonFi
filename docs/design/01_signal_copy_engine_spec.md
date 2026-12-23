# 01. 信号接入与跟单引擎架构与编码规范（`whale-ingest` / `copy-engine`）

> **文档定位**：本文档面向 Phase 1~3 直接编码落地，完整覆盖 **P0-1 信号接入重构（`whale-ingest`）**、**P0-3 跟单引擎快慢双轨与无状态排水（`copy-engine`）**、**P1-1 动态价格风险区间贯通与统一口径**，以及 **实盘资金雷区与 P1-2 运维断点的数据库级根除方案**。
>
> **上游真相源**：看板 `#371`《EchelonFi 0.0.2 六层无状态微服务与零停机热升级最终架构定案书》、[EchelonFi_0.0.2_架构诊断与重构方案.md](../EchelonFi_0.0.2_架构诊断与重构方案.md)、旧版参考 `docs/legacy-schema-ref/postgres/`（仅语义对照，严禁直接复用旧列）。
>
> **硬性红线**：
> 1. **零业务版本号**：本文档涉及的代码、Proto、表列、索引、队列名、Subject、`cloid` 与密文前缀均禁止出现业务版本号（`cloid` 前缀固定 `echelonfi:`，密文前缀固定 `aes256gcm:`，配置快照使用 `config_digest`，消息契约使用 `contract_digest`）。
> 2. **零 Valkey 资金锁**：PG `engine.position_epochs` 是资金栅栏与执行租约的唯一真源，Valkey 绝不充当资金锁、去重真源或 Fencing Token。
> 3. **零 0.0.1 污染**：开发联调严禁连接 `0.0.1` 端口（`15432/18123/19000/16379/4101-4108/5180`）或触碰备份目录。`0.0.2` 统一使用独立端口：`whale-ingest:4201`（探针）、`copy-engine:4206`（探针）、`PG:25432`、`CH:28123/29000`、`Valkey:26379`、`NATS:24222/28222`。

---

## 一、层级归属、依赖边界与资源配额

### 1.1 模块归属与 `depguard` 边界

| 模块路径 | 架构层级 | 职责摘要 | 允许依赖 | 禁止依赖 |
| --- | --- | --- | --- | --- |
| `backend/internal/workers/whale_ingest/` | L3 无状态 | 多 WS 连接池监听巨鲸成交、`engine.subscriptions` 自动恢复与增量对账、窄窗 REST 回补、单事务落 `engine.signals` + `ops.msg_outbox` | `pkg/{hlsdk,copymath}`、`internal/{model,platform}`、`gen/` | 其它 `internal/workers/*`、`internal/services/*`、直引 L6 驱动、写 CH `market_trades_slice` |
| `backend/internal/workers/copy_engine/` | L3 无状态 | 消费 `EXEC_FAST` 双轨队列、PG 资金栅栏协调、无锁两阶段决策评估、本地 Agent 直签下单、密封 `CloseOutcome`、回收与止损修复对账 | `pkg/{hlsdk,copymath}`、`internal/{model,platform}`、`gen/` | 其它 `internal/workers/*`、`internal/services/*`（**严禁直连 `account-vault`**）、直引 L6 驱动 |
| `backend/internal/workers/outbox_relay/` | L3 无状态 | 全仓唯一 `ops.msg_outbox` 中继器，`SKIP LOCKED` 抢占后附 `Nats-Msg-Id` 发布至 NATS JetStream | `internal/{model,platform}` | 其它 `internal/workers/*`、业务决策逻辑 |
| `backend/pkg/copymath/` | 共享纯函数 | `ValidatedSlippageBps`、滑点护栏、防飞刀下限、名义仓位与保证金比例计算、确定性 `cloid` 派生（实盘与回测共用） | Go 标准库、`shopspring/decimal`、`golang.org/x/crypto/sha3` | 任何 `internal/**`、网络 IO、数据库 |

> **L3↔L4 零直连约束**：`copy-engine` 下单签名仅读取 `vault.agent_keys` 只读视图，并持有物理隔离的 `AGENT_KEK` 在进程内存解密 30d 无提币权限 Agent 私钥（`<1ms` 本地直签）。Privy 主密钥、Key Quorum、Withdraw Deny Policy 与 RS256 私钥永不出 `account-vault`。

### 1.2 连接池与运行模式配额

| 运行模式 | `whale-ingest` | `copy-engine` | `outbox-relay` | 备注 |
| --- | --- | --- | --- | --- |
| **0.0.2 本机聚合** | 并入 `worker-bundle`（总池 `12`） | 独立进程（`MaxConns=10`） | 并入 `worker-bundle`（总池 `12`） | PG `max_connections=100` |
| **生产 HA（14 容器）** | `×1`（`MaxConns=4`） | `×1`（`MaxConns=8`） | `×2`（`MaxConns=2 × 2 = 4`） | PG `max_connections=150`，并发滚动 `≤2` |

---

## 二、P0-1：信号接入彻底重构（`whale-ingest`）

### 2.1 彻底收口 `market_trades_slice` 写入权

在 `0.0.1` 中，`ingest-service` 与 `data-center-service` 重复写 ClickHouse `hl_market_trades_slice`。`0.0.2` 执行物理职责切割：

| 数据流 | 唯一写者 | 目标存储 | 说明 |
| --- | --- | --- | --- |
| 全量 371+ 币实时市场成交切片 | `trade-collector` | CH `market_trades_slice`（直刷 `PrepareBatch`） | `TRADE_STREAM` 已删除，不经 NATS |
| 已订阅活跃巨鲸 `userFills` 信号 | `whale-ingest` | PG `engine.signals` + `ops.msg_outbox` | 单事务原子落库，由 `outbox-relay` 投递 `EXEC_FAST` / `EVT_DOMAIN` |
| 历史成交缺口窄窗回补 | `whale-ingest` | PG `engine.signals` + `ops.msg_outbox` | 仅补 `sync_watermarks` 窄窗内缺失的巨鲸信号 |

**硬性检查**：`whale-ingest` 初始化构造器不接收 ClickHouse Writer 依赖，编译期杜绝误写 `market_trades_slice`。

### 2.2 `signal_network` 与 `execution_network` 物理拆分

为支持「测试网实盘账号跟随主网巨鲸」演练及未来多网扩展，彻底废除旧版单一 `network` 字段混用：

- **`signal_network`**（枚举 `'mainnet' | 'testnet'`，默认 `'mainnet'`）：巨鲸成交信号发生的真实网络，决定 `whale-ingest` 订阅哪条 HL WS 端点、REST 回补端点以及 `engine.signals` 幂等键。
- **`execution_network`**（枚举 `'mainnet' | 'testnet'`）：用户跟单资金账户与 API Agent 所在的执行网络，决定 `copy-engine` 从哪条 HL 交易所下发订单、读取盘口与对账。
- **路由匹配铁律**：
  1. `whale-ingest` 按 `(signal_network, whale_address)` 去重建立 WS 监听。
  2. `copy-engine` 按 `(signal_network, whale_address, status = 'active')` 查询订阅，随后使用每条订阅自身的 `execution_network` 与 `copy_account_address` 执行下单。
  3. 同一 `signal_id` 允许同时扇出到 `execution_network = 'mainnet'` 的生产订阅与 `execution_network = 'testnet'` 的演练订阅；订单 `cloid` 哈希包含 `execution_network` 防跨网碰撞。
  4. 实盘价差护栏读取 `execution_network` 实时 `midPx`；当 `signal_network != execution_network` 时，在 `order_meta` 显式标记 `cross_network_mode = true`，滑点校验基准为 `signal.whale_px` 与 `execution_network` 对应币种盘口（若测试网未上架该币种，拒单并写明确原因 `coin_not_listed_on_execution_network`）。

### 2.3 多 WS 连接池与稳定分片算法（突破单连接 10 地址上限）

Hyperliquid 官方单条 WebSocket 连接对 `userFills` 订阅数有限制（硬上限 `10` 地址/连接）。`whale-ingest` 设计动态多连接池 `ShardPoolManager`：

#### 2.3.1 稳定分片算法与容量参数

```go
const (
    MaxWhalesPerWSConn   = 10 // HL 单连接硬上限
    TargetWhalesPerShard = 8  // 预留 2 个热新增槽位，减少新增订阅时触发整片重连
    MaxWSConnsPerProcess = 64 // 单实例连接上限（支持 512~640 位活跃去重巨鲸）
)
```

分片键与分配规则：
1. **规范化地址**：所有巨鲸地址入口统一校验 EVM 格式并转小写 `strings.ToLower(addr)`。
2. **双层分片（多容器 HA 防 HL 429）**：
   - 第一层：**进程级分片租约**。使用 PG `collector.shard_leases`（`shard_id = "whale_ingest:" + signalNetwork + ":" + idx`，TTL `10s`，每 `3s` 续期）。双容器滚更时单时刻最多 1 个分片处于双活交接窗（`T_overlap = 3~5s`）。
   - 第二层：**连接级桶分配**。分片内采用**最小负载粘性分配 + 一致性哈希回退**：
     - 既有地址保留在原 WS 连接（只要连接未满 `MaxWhalesPerWSConn`），新增订阅不抖动已有连接。
     - 新增地址优先分配给当前活跃数 `< TargetWhalesPerShard` 且负载最低的连接；若所有连接均 `>= TargetWhalesPerShard`，优先选 `< MaxWhalesPerWSConn` 的连接；仍无空位则创建新连接并受 `MaxWSConnsPerProcess` 限流（超限触发 P1 告警并暂停新增非核心候选）。
     - 移除地址仅对目标连接发送 `{"method":"unsubscribe","subscription":{"type":"userFills","user":"0x..."}}`；若某连接订阅数降为 `0` 且连续空闲 `60s`，平滑关闭回收 FD。

#### 2.3.2 WS 连接状态机、心跳与退避重连

```mermaid
stateDiagram-v2
    [*] --> Disconnected
    Disconnected --> Connecting: "AssignWhales / Reconnect"
    Connecting --> Subscribing: "TCP+TLS+WS OK"
    Subscribing --> Healthy: "收到 subscriptionResponse + T_warmup(2s)"
    Healthy --> Healthy: "每 25s 发 ping / 收到 pong 刷新 deadline"
    Healthy --> Reconnecting: "readErr / pong 超时(60s) / server close"
    Subscribing --> Reconnecting: "订阅确认超时(10s)"
    Reconnecting --> Connecting: "指数退避 [1s,2s,4s,8s,16s,30s] + ±20% 抖动"
    Healthy --> Draining: "SIGTERM / 分片租约交接满 T_overlap"
    Draining --> Closed: "unsubscribe -> Close(1000) -> readLoop 退出 -> chan 排空"
```

- **WS 首帧快照防误判**：HL 在新建 `userFills` 订阅后会回推历史 `isSnapshot: true` 帧。必须严格过滤：`isSnapshot == true` 或 `fill.time < subscribedAtMs - 10_000` 一律丢弃不入信号表（由窄窗 REST 回补按 `sync_watermarks` 精确接缝）。
- **重连后自动触发窄窗回补**：连接由 `Reconnecting` 恢复为 `Healthy` 后，异步提交该连接全部地址的 `GapBackfillRequest{FromMs: max(lastWatermark - 5000, now - 15*60*1000), ToMs: now}`，确保断线窗口零漏单。

### 2.4 启动自动恢复与 30s 增量对账（含 `sync_watermarks` 窄窗回补）

1. **启动恢复（Cold Start）**：
   - 从 PG 查询：
     ```sql
     SELECT DISTINCT signal_network, LOWER(whale_address) AS whale_address
     FROM engine.subscriptions
     WHERE status = 'active'
     ORDER BY signal_network, whale_address;
     ```
   - 同时叠加环境白名单（仅用于演练/压测强制挂载，若为空不影响主流程）。
   - 为每个去重 `(signal_network, whale_address)` 加载 `collector.sync_watermarks`（`task_type = 'whale_signal_ingest'`、`network = signal_network`、`scope_key = whale_address`）。
   - 若存在历史水位线且 `now - last_synced_time_ms > 0`，向 `GapBackfiller` 提交窄窗回补 `[last_synced_time_ms - 5_000, now]`（单次最大回溯封顶 `15m`，超过 `15m` 仅触发 P2 告警并从 `now - 15m` 起补，避免冷启动风暴）。
2. **30s 增量对账（Reconcile Loop）**：
   - 每 `30s`（带 `±3s` 抖动，且由 `evt.config.updated` 或未来订阅变更事件可立即唤醒触发一次）执行一次只读查询，与内存当前已订阅快照集合计算对称差集 `toAdd` 与 `toRemove`。
   - 对 `toAdd`：先挂 WS 订阅并等 `subscriptionResponse`，成功后再推进该地址的 `sync_watermarks` 初始起点（`now - 10_000`）。
   - 对 `toRemove`：取消 WS 订阅并释放桶槽位；**不删除** `sync_watermarks` 历史行（方便短时恢复后无缝续补）。
3. **窄窗 REST 回补防风暴与信号分流**：
   - REST 调用 `userFillsByTime(user, startTime, endTime)` 受全局令牌桶限流（默认 `4 req/s`，触发 HTTP 429 自动退避 `5s -> 15s -> 30s`）。
   - 回补到的成交与实时 WS 成交走完全同一条入库函数 `PersistAndEnqueueSignal`，靠 PG 唯一约束 `UNIQUE (signal_network, whale_address, coin, source_tid)` 绝对幂等去重。
   - **回补信号的时效安全约束**：若 `now - signal_time_ms > max_open_signal_age_ms`（默认 `30s`），`open`/`add` 类型直接落库 `dispatch_status = 'skipped_stale'` **不发 `EXEC_FAST`**；而 `reduce`/`close`/`flip` 类型仍必须投递 `fast.copy.urgent` 触发风控对账与仓位收尾。
4. **双容器无缝交接五步法**（对接 `#371` §2.3）：
   - ① 新容器预热 WS 收 `subscriptionResponse` + 稳定 `T_warmup = 2s`；
   - ② PG CAS 抢占 `collector.shard_leases` 设 `draining_owner`、`handover_at` 与 `T_overlap = 3~5s`；
   - ③ 重叠窗内双容器同时收帧，靠 PG `ON CONFLICT (signal_network, whale_address, coin, source_tid) DO NOTHING` 零重复入库；
   - ④ 旧容器满 `T_overlap` 后按 `unsubscribe -> Close -> 等 readLoop 退 -> close(fillChan) -> 排空并提交最后一批 Outbox 事务` 收尾（任一事务失败严禁推进水位线并报 P1）；
   - ⑤ 新容器按 `sync_watermarks` 异步 REST 回补 `[watermark - 5s, now()]`。

### 2.5 信号归一化与 `whale-ingest` 核心 Go 接口

```go
package whaleingest

import (
    "context"
    "time"

    "github.com/shopspring/decimal"
)

// Network 对应 PG/Proto 网络枚举（零业务版本号）。
type Network string

const (
    NetworkMainnet Network = "mainnet"
    NetworkTestnet Network = "testnet"
)

// SignalLane 对应快慢双轨 Routing Subject。
type SignalLane string

const (
    LaneUrgent SignalLane = "fast.copy.urgent" // reduce / close / flip_close / cancel
    LaneOpen   SignalLane = "fast.copy.open"   // open / add
)

// SignalKind 细分动作语义。
type SignalKind string

const (
    SignalKindOpen      SignalKind = "open"
    SignalKindAdd       SignalKind = "add"
    SignalKindReduce    SignalKind = "reduce"
    SignalKindClose     SignalKind = "close"
    SignalKindFlipClose SignalKind = "flip_close" // 反手拆出的先平段（进 urgent）
    SignalKindFlipOpen  SignalKind = "flip_open"  // 反手拆出的后开段（进 open）
)

// NormalizedWhaleFill 为 WS 与 REST 回补统一的归一化巨鲸成交结构。
type NormalizedWhaleFill struct {
    SignalNetwork Network
    WhaleAddress  string          // 小写 0x + 40 hex
    Coin          string          // HL 原生大小写与 dex: 前缀（如 "BTC" / "xyz:TSLA"）
    SourceTID     int64           // HL 成交唯一 TID
    OID           int64
    Hash          string
    Side          string          // "buy" | "sell"
    Dir           string          // HL 原始 dir（如 "Open Long" / "Close Short"）
    SignalKind    SignalKind
    Px            decimal.Decimal // 严格 decimal，禁止 float64
    Sz            decimal.Decimal
    ClosedPnl     decimal.Decimal
    Crossed       bool
    SignalTimeMs  int64
    IngestedAtMs  int64
    IngestSource  string          // "hl_ws_user_fills" | "hl_rest_backfill"
    RawPayload    []byte
}

// WhaleKey 是监听订阅去重键。
type WhaleKey struct {
    SignalNetwork Network
    WhaleAddress  string
}

// SubscriptionSyncer 从 PG 拉取活跃巨鲸集合并驱动 30s 增量对账。
type SubscriptionSyncer interface {
    ListActiveWhales(ctx context.Context) ([]WhaleKey, error)
    Diff(current, desired []WhaleKey) (toAdd, toRemove []WhaleKey)
}

// ShardPoolManager 管理多 WS 连接池与分片租约交接。
type ShardPoolManager interface {
    ApplyDiff(ctx context.Context, toAdd, toRemove []WhaleKey) error
    MarkDraining(ctx context.Context) error
    WaitAndClose(ctx context.Context) error
    Snapshot() PoolHealthSnapshot
}

// GapBackfiller 按 sync_watermarks 执行限流窄窗 REST 回补。
type GapBackfiller interface {
    ScheduleBackfill(req BackfillRequest)
    Run(ctx context.Context) error
}

// BackfillRequest 窄窗回补请求。
type BackfillRequest struct {
    Key        WhaleKey
    FromTimeMs int64
    ToTimeMs   int64
    Reason     string // "cold_start" | "ws_reconnect" | "handover_tail"
}

// SignalOutboxStore 在单个 PG 事务内原子写入 engine.signals + ops.msg_outbox 并推进水位。
type SignalOutboxStore interface {
    // PersistAndEnqueue 返回 inserted=true 表示首次落库并成功写入 ops.msg_outbox。
    // 若唯一键冲突返回 inserted=false, err=nil；严禁吞掉 DB 错误。
    PersistAndEnqueue(ctx context.Context, fill NormalizedWhaleFill, contractDigest string, staleThreshold time.Duration) (signalID string, inserted bool, err error)
    AdvanceWatermark(ctx context.Context, key WhaleKey, syncedTimeMs int64) error
    LoadWatermark(ctx context.Context, key WhaleKey) (int64, bool, error)
}
```

> **反手（`flip`）拆解规则**：当 HL 原始 `dir` 指示反手（如 `"Short > Long"` 或 `"Long > Short"`）时，`whale-ingest` 在归一化阶段直接拆解为两条确定性信号：
> - 平仓段：`signal_kind = 'flip_close'`、`leg_seq = 0` → 路由 `fast.copy.urgent`；
> - 开仓段：`signal_kind = 'flip_open'`、`leg_seq = 1` → 路由 `fast.copy.open`；
> - 唯一键升级为 `UNIQUE (signal_network, whale_address, coin, source_tid, leg_seq)`，确保平仓段永不被开仓段阻塞！

---

## 三、P0-3：跟单引擎快慢双轨与无状态排水（`copy-engine`）

### 3.1 `EXEC_FAST` 双轨拓扑与 Pull Consumer 参数

`copy-engine` 彻底消灭 `0.0.1` 的单循环串行队头阻塞。依赖 NATS JetStream 的 `EXEC_FAST` Stream（`Subjects: ["fast.>"]`、`Retention: WorkQueue`、`Storage: File`、`Discard: New`、`MaxAge: 24h`、`MaxBytes: 512MB`、`Duplicates: 2m`），物理隔离两条 Pull Consumer：

| 维度 | 紧急快轨（Risk-Reducing） | 开仓慢轨（Open / Add） |
| --- | --- | --- |
| **Subject** | `fast.copy.urgent` | `fast.copy.open` |
| **Durable Consumer 名** | `copy-engine-urgent` | `copy-engine-open` |
| **允许进入的信号** | `reduce`、`close`、`flip_close`、人工平仓/熔断/撤单 | `open`、`add`、`flip_open` |
| **是否允许调 Gemini** | **绝对禁止**（编译期类型隔离） | 允许（无锁两阶段评估） |
| **AckWait** | `15s` | `30s` |
| **MaxDeliver** | `10`（超限转 `dlq.fast.copy.urgent` + P0 告警） | `5`（超限转 `dlq.fast.copy.open` + P1 告警） |
| **MaxAckPending** | `32` | `16` |
| **InProgress 心跳周期** | 每 `5s`（`AckWait / 3`） | 每 `8s`（`AckWait / 3` 向下取整） |
| **Fetch 批量 & 等待** | `Fetch(8, FetchMaxWait(1s))` | `Fetch(4, FetchMaxWait(2s))` |
| **Goroutine 并发池** | `urgentPool = 16`（独立 `errgroup`，永不与 open 共享） | `openPool = 8`（独立 `errgroup`） |
| **重投退避 `NakWithDelay`** | `500ms -> 1s -> 2s -> 5s`（封顶 `10s`） | `1s -> 3s -> 10s -> 30s` |
| **硬续约上限 `maxTaskLease`** | `180s`（超限取消并转 P0 告警） | `180s`（超限取消并释放） |

> **关键不变量**：即使 `openPool` 的 8 个协程全部因 Gemini 慢响应（`1.5~5s`）或超时（上限 `90s`）打满，`urgentPool` 依然有独立 NATS Consumer、独立 Goroutine 池和独立优先级抢占 DB 栅栏（递增 `open_epoch` + `pending_risk_cnt`），平仓/减仓指令端到端响应维持 `< 1s`。

### 3.2 `OpenSignal` 与 `RiskReducingSignal` 类型物理拆分

严禁使用一个大而全的 `SignalEvent` struct + `if signal.Type == "close"` 分支防错。通过 Go 类型系统在**编译期**杜绝将平仓误送决策队列或将开仓漏过风控门禁：

```go
package copyengine

import (
    "github.com/shopspring/decimal"
    "echelonfi/pkg/copymath"
)

// ExecutionLaneSignal 密封标记接口（仅本包可实现）。
type ExecutionLaneSignal interface {
    executionLaneSignal()
    GetSignalID() string
    GetSignalNetwork() string
    GetWhaleAddress() string
    GetCoin() string
    GetSignalTimeMs() int64
    GetContractDigest() string
}

// RiskReducingSignal 只能由 fast.copy.urgent 反序列化构造；不可传入 DecisionEvaluator。
type RiskReducingSignal struct {
    SignalID       string
    SignalNetwork  string
    WhaleAddress   string
    Coin           string
    SourceTID      int64
    LegSeq         int
    Kind           RiskReducingKind // reduce | close | flip_close | manual_close | circuit_break
    WhaleSide      string           // buy | sell
    WhalePx        decimal.Decimal
    WhaleSz        decimal.Decimal
    SignalTimeMs   int64
    ContractDigest string
}

func (RiskReducingSignal) executionLaneSignal() {}

// OpenSignal 只能由 fast.copy.open 反序列化构造；必须携带已校验的滑点参数与 observed_open_epoch。
type OpenSignal struct {
    SignalID       string
    SignalNetwork  string
    WhaleAddress   string
    Coin           string
    SourceTID      int64
    LegSeq         int
    Kind           OpenKind // open | add | flip_open
    WhaleSide      string   // buy | sell
    WhalePx        decimal.Decimal
    WhaleSz        decimal.Decimal
    SignalTimeMs   int64
    ContractDigest string
}

func (OpenSignal) executionLaneSignal() {}

// DecisionEvaluator 在签名上只接收 OpenSignal，编译器永久阻断平仓误调 LLM。
type DecisionEvaluator interface {
    EvaluateOpen(ctx context.Context, bundle *SignalFeatureBundle, sub SubRiskProfile) (OpenDecisionResult, error)
}
```

### 3.3 信号级客观特征评估复用与并发扇出

当 20 位用户同时跟随同一活跃巨鲸时，`copy-engine` 按两级解耦执行：

1. **第一级：信号级客观特征构造（只做一次）**
   - `SignalFeatureBuilder.Build(ctx, sig)` 按 `signal_id` 单次构建 `SignalFeatureBundle`（包含巨鲸画像快照、币种盘口/波动率特征、Point-in-Time 宏观/个币情报特征与 `assembler_hash`），不依赖任何用户持仓或风险偏好。
   - 当同一个 `OpenSignal` 需要扇出给 `N` 个订阅者时，复用同一个不可变 `*SignalFeatureBundle`（只读共享，零数据竞争）。
   - 对相同 `(prompt_hash, model_name, questions_hash)` 的决策调用强命中 `decision.prompt_cache`，避免重复计费与重复延迟。
2. **第二级：按 `(account_addr, coin)` 并发受控扇出**
   - 对同一条信号的 `N` 个活跃订阅，先随机洗牌（防止固定顺序偏袒大户/前排用户），再通过带并发上限的 `errgroup`（`SetLimit(16)`）并行派发。
   - 跨不同 `(account_addr, coin)` 完全并行；同一 `(account_addr, coin)` 的并发安全**绝不**依赖进程内 Mutex，完全交由 PG `engine.position_epochs` 行级原子栅栏裁决。
   - **进程内禁存清单**：严禁维护内存 `followerPositions` Map、内存 `pendingCloses` 队列、内存 `seenSignals` 去重 Map 或进程内 `sync.Mutex` 资金锁。

### 3.4 双容器 `SIGTERM` 零停机排水时序（`fetchCtx` vs `drainCtx`）

`copy-engine` 遵循 `#371` 五态生命周期（`atomic.Int32`：`Starting → Ready → Running → Draining → Exited`），`SIGTERM` 到达后 `/readyz` 立即切换为 `503`（`/livez` 必须维持 `200` 防止编排器提前 `SIGKILL`）：

```mermaid
sequenceDiagram
    participant K8S as "编排器 / deploy-rollout.go"
    participant OLD as "copy-engine (old)"
    participant NEW as "copy-engine (new)"
    participant NATS as "NATS EXEC_FAST"
    participant PG as "PG engine.position_epochs"

    K8S->>NEW: "启动新容器 (maxSurge=1)"
    NEW->>PG: "校验连接与目标 config_digest"
    NEW->>K8S: "/readyz = 200"
    NEW->>NATS: "开始 Pull fetch (urgent + open)"
    K8S->>OLD: "发送 SIGTERM"
    OLD->>OLD: "state=Draining (/readyz=503, /livez=200)"
    OLD->>OLD: "cancel(fetchCtx) 立即停止拉取新消息"
    Note over OLD: "fetch 协程同步 wg.Add(1) 后才 go handle(msg)"
    OLD-->>NATS: "预取未启动的消息立即 msg.Nak()"
    OLD-->>NATS: "处于 EVALUATING 未发单的 OpenSignal 取消 LLM 并 msg.Nak()"
    loop "drainCtx (30s) 护航已进入 SUBMITTING / 止损修复的任务"
        OLD->>PG: "持 fence_token 写终态 / Outbox / 释放租约"
        OLD->>NATS: "msg.Ack()"
    end
    OLD->>OLD: "wg.Wait() 归零"
    OLD->>K8S: "进程退出 exit=0"
    Note over OLD,K8S: "stop_grace_period / terminationGracePeriodSeconds = 60s (> 30s drain)"
```

**排水伪代码铁律**：
```go
func (w *ConsumerLoop) Run(fetchCtx, drainCtx context.Context) error {
    var wg sync.WaitGroup
    for {
        if fetchCtx.Err() != nil {
            break // SIGTERM 后立即停止 Pull，零新接纳
        }
        msgs, err := w.consumer.Fetch(w.batchSize, nats.FetchMaxWait(w.maxWait))
        if err != nil {
            if errors.Is(err, context.Canceled) || errors.Is(err, nats.ErrTimeout) {
                continue
            }
            // 短退避后重试并上报指标
            continue
        }
        for _, msg := range msgs {
            if fetchCtx.Err() != nil {
                // 竞态窗口刚取到但尚未启动的消息，秒级回吐交新容器
                _ = msg.Nak()
                continue
            }
            wg.Add(1) // 必须在 go 之前同步调用！
            go func(m Msg) {
                defer wg.Done()
                w.handleWithLease(drainCtx, fetchCtx, m)
            }(msg)
        }
    }
    wg.Wait() // 仅当 fetch 循环完全退出后才等待所有在途协程结束
    return nil
}
```
> 若某 `OpenSignal` 处于 `EVALUATING`（尚未申请执行租约、未写 `cloid`、未上链），`handleWithLease` 监听到 `fetchCtx.Done()` 时立即取消 Gemini HTTP 请求、将订单占位行维持/回退至可重试状态并调用 `msg.Nak()`；若已进入 `SUBMITTING` 或 `SUBMITTED_PENDING_VERIFY` 或正在执行 `RiskReducingSignal`/重挂止损，则切换使用 `drainCtx`（`30s`）全力完成收尾、确认终态并 `msg.Ack()`。若 `drainCtx` 仍超时，严禁强行 `Ack()`，留给 NATS 重投 + 新容器接管先查 `orderStatus(cloid)` 收口。

---

## 四、P1-1：动态价格风险区间贯通与统一口径

### 4.1 结构化相对追价容忍档位

将决策模型对「追价风险容忍度」的输出从散乱自然语言/可空浮点数收敛为强类型枚举档位，彻底消灭 `0.0.1` 中因缺失字段静默退化到 `30 / 50 / 80 bps` 的问题：

| 档位枚举名（Proto / JSON） | 相对追价容忍百分比 | `max_open_slippage_bps` | 适用语义 |
| --- | --- | --- | --- |
| `OPEN_SLIPPAGE_BAND_TIGHT` | `0.3%` | `30` | 极窄容忍（高波动/尾部/低确定性） |
| `OPEN_SLIPPAGE_BAND_NORMAL` | `0.5%` | `50` | 标准容忍（常规均衡信号） |
| `OPEN_SLIPPAGE_BAND_WIDE` | `1.0%` | `100` | 较宽容忍（高确信度动量/趋势起步） |
| `OPEN_SLIPPAGE_BAND_EXTENDED` | `1.5%` | `150` | 扩展容忍（仅限激进风控偏好且高流动性主流币） |
| `OPEN_SLIPPAGE_BAND_REJECT` | `reject` | 拒单（禁入下单） | 信号质量过差或追价风险失控，直接跳过 |

### 4.2 Proto 必填契约与 Go `ValidatedSlippageBps` 非指针值对象

**Protobuf 契约硬约束**（禁止使用 `optional` 导致零值/未填静默穿透）：
```protobuf
enum OpenSlippageBand {
  OPEN_SLIPPAGE_BAND_UNSPECIFIED = 0; // protovalidate: 禁止进入执行链
  OPEN_SLIPPAGE_BAND_TIGHT       = 1; // 30 bps (0.3%)
  OPEN_SLIPPAGE_BAND_NORMAL      = 2; // 50 bps (0.5%)
  OPEN_SLIPPAGE_BAND_WIDE        = 3; // 100 bps (1.0%)
  OPEN_SLIPPAGE_BAND_EXTENDED    = 4; // 150 bps (1.5%)
  OPEN_SLIPPAGE_BAND_REJECT      = 5; // 拒绝开仓
}

message OpenDecisionPayload {
  string decision_id = 1 [(buf.validate.field).string.min_len = 1];
  string action = 2 [(buf.validate.field).string = {in: ["follow", "skip"]}];
  OpenSlippageBand slippage_band = 3 [(buf.validate.field).enum = {defined_only: true, not_in: [0]}];
  // 必填非 optional；当 action == "follow" 时必须与 slippage_band 精确一致且 > 0
  uint32 max_open_slippage_bps = 4 [(buf.validate.field).uint32 = {lte: 150}];
  string questions_hash = 5 [(buf.validate.field).string.len = 16];
  string config_digest = 6 [(buf.validate.field).string.len = 16];
}
```

**Go 入口单一校验值对象（`backend/pkg/copymath/slippage.go`）**：
```go
package copymath

import (
    "errors"
    "fmt"

    "github.com/shopspring/decimal"
)

const (
    SlippageBpsTight    uint32 = 30  // 0.3%
    SlippageBpsNormal   uint32 = 50  // 0.5%
    SlippageBpsWide     uint32 = 100 // 1.0%
    SlippageBpsExtended uint32 = 150 // 1.5%

    DefaultAntiKnifeFloorBps uint32 = 200 // 默认反向极端插针拦截线 -2.0%
)

var (
    ErrInvalidSlippageBps  = errors.New("invalid max_open_slippage_bps")
    ErrSlippageBandReject  = errors.New("decision slippage band rejected open")
    ErrSlippageBandMismatch = errors.New("slippage_band does not match max_open_slippage_bps")
)

// ValidatedSlippageBps 是不可变非指针值对象（零值无效），只能通过构造函数创建。
// 外部输入只在入口校验一次，内部函数签名强约束传值，彻底消除 nil 指针与静默退化。
type ValidatedSlippageBps struct {
    bps   uint32
    valid bool
}

// NewValidatedSlippageBps 校验并构造开仓滑点上限。
func NewValidatedSlippageBps(bps uint32) (ValidatedSlippageBps, error) {
    if bps == 0 || bps > SlippageBpsExtended {
        return ValidatedSlippageBps{}, fmt.Errorf("%w: %d (allowed 1..%d)", ErrInvalidSlippageBps, bps, SlippageBpsExtended)
    }
    return ValidatedSlippageBps{bps: bps, valid: true}, nil
}

// ValidatedSlippageFromBand 由结构化模型档位严格映射。
func ValidatedSlippageFromBand(band string) (ValidatedSlippageBps, error) {
    switch band {
    case "0.3%", "tight":
        return ValidatedSlippageBps{bps: SlippageBpsTight, valid: true}, nil
    case "0.5%", "normal":
        return ValidatedSlippageBps{bps: SlippageBpsNormal, valid: true}, nil
    case "1.0%", "wide":
        return ValidatedSlippageBps{bps: SlippageBpsWide, valid: true}, nil
    case "1.5%", "extended":
        return ValidatedSlippageBps{bps: SlippageBpsExtended, valid: true}, nil
    case "reject":
        return ValidatedSlippageBps{}, ErrSlippageBandReject
    default:
        return ValidatedSlippageBps{}, fmt.Errorf("%w: unknown band %q", ErrInvalidSlippageBps, band)
    }
}

func (v ValidatedSlippageBps) Uint32() uint32 {
    if !v.valid {
        panic("copymath: zero-value ValidatedSlippageBps used without constructor")
    }
    return v.bps
}

// EffectiveOpenSlippageBps 返回最终生效的单边不利追价上限 = min(modelCap, userCap)。
func EffectiveOpenSlippageBps(modelCap, userCap ValidatedSlippageBps) ValidatedSlippageBps {
    if modelCap.Uint32() < userCap.Uint32() {
        return modelCap
    }
    return userCap
}

// SlippageGuardResult 为单边不利追价 + 反向防飞刀校验结果。
type SlippageGuardResult struct {
    Allowed            bool
    Reason             string // "ok" | "adverse_open_slippage_exceeded" | "anti_knife_extreme_reversal"
    AdverseDriftRatio  decimal.Decimal
    EffectiveMaxBps    uint32
    AntiKnifeFloorBps  uint32
}

// EvaluateOpenSlippageGuard 实现多空完全对称的单边不利偏移与防接飞刀检查（实盘与回测共用）。
func EvaluateOpenSlippageGuard(
    whalePx, liveMid decimal.Decimal,
    isBuy bool,
    effectiveCap ValidatedSlippageBps,
    antiKnifeFloorBps uint32,
) (SlippageGuardResult, error) {
    if whalePx.LessThanOrEqual(decimal.Zero) || liveMid.LessThanOrEqual(decimal.Zero) {
        return SlippageGuardResult{}, errors.New("copymath: whalePx and liveMid must be positive")
    }
    var drift decimal.Decimal
    if isBuy {
        drift = liveMid.Sub(whalePx).Div(whalePx)
    } else {
        drift = whalePx.Sub(liveMid).Div(whalePx)
    }
    tenThousand := decimal.NewFromInt(10_000)
    maxRatio := decimal.NewFromInt(int64(effectiveCap.Uint32())).Div(tenThousand)
    minRatio := decimal.NewFromInt(int64(antiKnifeFloorBps)).Div(tenThousand).Neg()

    if drift.GreaterThan(maxRatio) {
        return SlippageGuardResult{
            Allowed:           false,
            Reason:            "adverse_open_slippage_exceeded",
            AdverseDriftRatio: drift,
            EffectiveMaxBps:   effectiveCap.Uint32(),
            AntiKnifeFloorBps: antiKnifeFloorBps,
        }, nil
    }
    if drift.LessThan(minRatio) {
        return SlippageGuardResult{
            Allowed:           false,
            Reason:            "anti_knife_extreme_reversal",
            AdverseDriftRatio: drift,
            EffectiveMaxBps:   effectiveCap.Uint32(),
            AntiKnifeFloorBps: antiKnifeFloorBps,
        }, nil
    }
    return SlippageGuardResult{
        Allowed:           true,
        Reason:            "ok",
        AdverseDriftRatio: drift,
        EffectiveMaxBps:   effectiveCap.Uint32(),
        AntiKnifeFloorBps: antiKnifeFloorBps,
    }, nil
}
```

> **规则降级策略**：若模型因外部超时/限流确需降级到纯规则层，**严禁**隐式编造 `modelCap`；改为显式标记 `degraded_to_rule_layer = true` 并直接使用用户订阅自身已校验的 `userMaxOpenSlippageBps`，同时在订单审计列记录 `slippage_source = 'user_cap_rule_fallback'`。

### 4.3 统一 `max_single_margin_ratio` 配置源（消灭硬编码 `0.2`）

彻底删除前端 `CopyPage.tsx` 及各服务代码中写死的 `maxSingleMarginRatio = 0.2`，建立三级单一真源优先级（全部使用 `decimal`/`NUMERIC(6,4)`，禁 `float`）：

1. **系统默认基准**：PG `ops.runtime_configs` 键 `copy.risk_defaults`（不可变 `config_digest` 命名空间），字段 `max_single_margin_ratio`、`default_max_open_slippage_bps`、`anti_knife_floor_bps`、`max_open_signal_age_ms`、`stop_loss_default_pct`。
2. **订阅级显式覆写**：`engine.subscriptions.max_single_margin_ratio`（创建时从 `ops.runtime_configs` 默认值填充，受 `CHECK (max_single_margin_ratio > 0 AND max_single_margin_ratio <= 0.5000)` 硬约束，并受管理员配置的全局上限 `hard_max_single_margin_ratio` 封顶）。
3. **回测与实盘零漂移**：`backtest-service` 启动回测任务时冻结同一套 `ops.runtime_configs` 快照与 `config_digest` 写入 `config_snapshot`；前端下单/回测表单一律由后端下发当前生效默认参数，**禁止前端硬编码风控常量**。

---

## 五、4 颗实盘雷区与 P1-2 运维断点的原生根除方案

### 5.1 雷区 1 & 2：`engine.position_epochs` 唯一资金栅栏 + 无锁两阶段评估 + `SIGKILL` 接管对账

#### 5.1.1 核心不变式
- 资金栅栏键为 **`(execution_network, account_addr, coin)`**（确保测试网与主网地址复用时不互相踩踏）。
- **两阶段无锁评估**：`OpenSignal` 调用 Gemini 前只短事务读 `observed_open_epoch` 并立即释放 DB 连接，**无锁**等待 LLM `1.5~5s`。
- **原子抢占规则**：
  - `RiskReducingSignal`（平/减/撤/熔断）：无论当前 `pending_risk_cnt` 是多少，单事务原子执行 `open_epoch = open_epoch + 1`、`pending_risk_cnt = pending_risk_cnt + 1`、`fence_token = fence_token + 1`，并在原租约空闲或过期时直接抢占 `lease_owner` + `lease_expires_at = NOW() + INTERVAL '5 seconds'`。
  - `OpenSignal` 返回准备下单时，执行条件更新：
    ```sql
    UPDATE engine.position_epochs
    SET fence_token      = fence_token + 1,
        lease_owner      = $3,
        lease_expires_at = NOW() + INTERVAL '5 seconds',
        updated_at       = NOW()
    WHERE execution_network = $1
      AND account_addr      = $2
      AND coin              = $4
      AND open_epoch        = $5 -- 等于 observed_open_epoch
      AND pending_risk_cnt  = 0  -- 有在途平仓时禁开仓插队
      AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
    RETURNING fence_token, lease_expires_at;
    ```
    若影响 **`0` 行**（说明评估期间已被新平仓/减仓超车或被其他协程持有租约）：**零上链**，将订单状态 CAS 更新为 **`ABORTED_SUPERSEDED`** 并直接 `ACK`。

#### 5.1.2 订单单向状态机与三重防穿仓防线

```mermaid
stateDiagram-v2
    [*] --> RECEIVED: "消费到信号创建订单槽位"
    RECEIVED --> EVALUATING: "OpenSignal 读取 observed_open_epoch"
    RECEIVED --> READY_TO_SUBMIT: "RiskReducingSignal 直通(禁进 LLM)"
    EVALUATING --> ABORTED_SUPERSEDED: "open_epoch 已变化 / pending_risk_cnt>0 / 决策拒绝"
    EVALUATING --> READY_TO_SUBMIT: "决策放行 + 通过滑点与防飞刀护栏"
    READY_TO_SUBMIT --> SUBMITTING: "获 PG 租约+先落盘 cloid/fence_token/expires_after_ms!"
    SUBMITTING --> SUBMITTED_PENDING_VERIFY: "HTTP 调用发出（含网络超时/丢响应）"
    SUBMITTED_PENDING_VERIFY --> FILLED: "orderStatus 确认全成"
    SUBMITTED_PENDING_VERIFY --> PARTIAL: "orderStatus 确认部成(按真实残余挂止损)"
    SUBMITTED_PENDING_VERIFY --> CANCELED: "orderStatus 确认撤单/IOC未成"
    SUBMITTED_PENDING_VERIFY --> EXPIRED_SAFE: "查无此单 且 now > expires_after_ms + 2000ms"
    SUBMITTED_PENDING_VERIFY --> REJECTED: "HL 明确拒单"
    FILLED --> [*]
    PARTIAL --> [*]
    CANCELED --> [*]
    EXPIRED_SAFE --> [*]
    REJECTED --> [*]
    ABORTED_SUPERSEDED --> [*]
```

1. **三重防线 A — 租约校验与链上硬过期 `expiresAfter`**：
   - 租约时长 `5s`，执行中每 `1.5s` 续租（带 `WHERE lease_owner = $me AND fence_token = $tok`）。
   - 发出 HL HTTP 下单请求前**必验** `time.Until(leaseExpiresAt) > 1500ms`，不足则放弃发单释放/回退。
   - 所有 HL 交易所动作强制携带 **`expiresAfter = leaseExpiresAt.UnixMilli() - 500`**。即使老容器在 GC STW 恢复后误发出陈旧签名包，Hyperliquid 撮合节点也会按过期时间硬拒。
2. **三重防线 B — 先落盘后发单 + 确定性 `cloid`**：
   - 必须先在 PG 单事务内将订单推进至 `SUBMITTING` 并持久化 `cloid`、`fence_token`、`expires_after_ms`，提交成功后才允许发送 HL HTTP 请求。
   - `cloid` 严格由 `pkg/copymath.DeriveCloid` 确定性生成（16 字节 hex，`0x` + 32 位小写十六进制）：
     ```go
     // 输入规范化：全小写，字段间用 ':' 分隔；零业务版本号前缀 "echelonfi:"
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
     ```
3. **三重防线 C — `SIGKILL` 强杀接管先查 `orderStatus(cloid)`**：
   - 若旧容器在 `SUBMITTING` 或 `SUBMITTED_PENDING_VERIFY` 期间被 `SIGKILL`，租约在 `5s` 后自动过期。
   - 新容器抢占过期租约（`fence_token` 原子 `+1`）后发现存在未决 `cloid`，**严禁盲目重发**！必须执行固定核销序列：
     1. 调 HL `orderStatus(accountAddr, cloid)` 查询链上状态；
     2. 若订单仍在挂单，先调 `cancelByCloid` 确认撤单完成；
     3. 调 `clearinghouseState(accountAddr)` 核实真实 `chainSzi`；
     4. 若 `orderStatus` 返回未知/未上链，只有当 **`nowMs > expires_after_ms + 2000`**（`clockSkewBuffer = 2000ms`）才允许判定为 **`EXPIRED_SAFE`**；在此之前一律维持 `SUBMITTED_PENDING_VERIFY` 并退避重试；
     5. 依据核实后的真实 `chainSzi` 更新 `engine.position_allocations` 并推进后续平仓或止损重挂。

> **异常减计数保护**：无论 `RiskReducingSignal` 成功、已为空仓跳过还是进入 DLQ，终结事务必须原子执行 `pending_risk_cnt = GREATEST(pending_risk_cnt - 1, 0)`，防止计数器永久卡死 `> 0` 锁死该币开仓。

### 5.2 雷区 3：密封接口 `CloseOutcome` 与 `engine.stop_loss_repair_tasks`

在平仓/减仓/部分成交收尾阶段，禁止用裸 `bool` 或忽略止损失败日志敷衍了事。通过密封接口 `CloseOutcome` 强制所有调用方穷举处理三种终局：

```go
package copyengine

import "github.com/shopspring/decimal"

// CloseOutcome 是密封接口：仅本包三个具体类型可实现，强制穷举 switch 处理。
type CloseOutcome interface {
    closeOutcome()
    OrderID() string
}

// FullyClosed 仓位已真实归零（链上核验 |szi| <= dustThreshold），无需再挂止损。
type FullyClosed struct {
    orderID           string
    ExecutionNetwork  string
    AccountAddr       string
    Coin              string
    RealizedPnlUSDC   decimal.Decimal
    IsolatedAccountID string // 非空时触发同事务写 engine.reclaim_tasks
}

func (FullyClosed) closeOutcome()          {}
func (c FullyClosed) OrderID() string      { return c.orderID }

// StopLossRestored 仍有残余仓位，且已按真实剩余规模成功重挂原生止损单。
type StopLossRestored struct {
    orderID          string
    StopLossOrderID  string
    StopLossCloid    string
    RemainingSz      decimal.Decimal
    TriggerPx        decimal.Decimal
}

func (StopLossRestored) closeOutcome()     {}
func (s StopLossRestored) OrderID() string { return s.orderID }

// RepairQueued 仍有残余仓位但原生止损重挂失败（网络抖动/限流/最小名义校验异常），
// 必须已同事务持久化写入 engine.stop_loss_repair_tasks，禁止静默返回 nil。
type RepairQueued struct {
    orderID       string
    RepairTaskID  string
    RemainingSz   decimal.Decimal
    TargetStopPx  decimal.Decimal
    LastError     string
}

func (RepairQueued) closeOutcome()         {}
func (r RepairQueued) OrderID() string     { return r.orderID }
```

- **后台修复循环**：`copy-engine` 内置无状态巡检 goroutine，每 `3s` 通过 `FOR UPDATE SKIP LOCKED` 认领 `engine.stop_loss_repair_tasks(status='pending' AND next_retry_at <= NOW())`，按 `position_epochs` 栅栏核实真实残余 `chainSzi`：
  - 若仓位已平净 → 直接标 `resolved_flat`；
  - 若仍有残余仓位 → 使用确定性 `cloid`（`leg='stop_loss', seq=attempt`）重挂 `reduceOnly` 原生止损，成功标 `resolved_restored`；
  - 若连续失败达 `max_attempts = 5` → 标 `escalated_emergency` 并触发 P0 紧急告警，可选策略开关 `emergency_close_on_sl_failure = true` 时直接发 `RiskReducingSignal` 市价平仓保命。

### 5.3 雷区 4：`engine.signals` Outbox 先落库再经 `outbox-relay` 发布

彻底杜绝「先发 MQ 后落库」或「发 MQ 失败只打 warn 日志」：

1. **生产者（`whale-ingest`）单事务双写**：
   - 在同一个 `UnitOfWork.RunInTx` 中：
     - ① `INSERT INTO engine.signals (...) ON CONFLICT (signal_network, whale_address, coin, source_tid, leg_seq) DO NOTHING RETURNING id`；
     - ② 仅当 ① 确实插入新行（且非超期开仓信号）时，同事务 `INSERT INTO ops.msg_outbox (event_id, subject, contract_digest, payload, status)`（紧急信号 `subject = 'fast.copy.urgent'`，开仓信号 `subject = 'fast.copy.open'`；同时为领域扇出额外写一条 `evt.whale.fill`）；
     - ③ 同步更新 `engine.signals.dispatch_status = 'queued'`（超期开仓标 `'skipped_stale'`，不写 `EXEC_FAST`）；
     - ④ 推进 `collector.sync_watermarks`。
2. **中继器（`outbox-relay`）唯一投递**：
   - 严禁 `whale-ingest` 或 `copy-engine` 自轮询 Outbox。
   - `outbox-relay` 执行 `UPDATE ops.msg_outbox SET status = 'sending', ... WHERE event_id IN (SELECT event_id FROM ops.msg_outbox WHERE status = 'pending' AND contract_digest = ANY($supported) AND next_retry_at <= NOW() ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 100) RETURNING *`。
   - 调用 NATS JetStream `js.PublishMsg` 并强带 `Nats-Msg-Id: <event_id>`；收 `PubAck` 后置 `status = 'sent'` 并回写 `engine.signals.dispatch_status = 'published'`（仅当 `subject` 属于 `fast.copy.*` 时更新）。
3. **闪断与幂等闭环**：
   - **NATS 闪断 `< 2m`**：未收 `PubAck` 的记录保持 `pending` 退避重投，JetStream `Duplicates: 2m` 按 `Nats-Msg-Id` 精确去重，零丢失零重复。
   - **NATS 闪断 `> 2m`**：Outbox 行持久保留绝不丢失；恢复后重投若触发极端重复，由 `copy-engine` 靠 `engine.orders` 确定性 `cloid` 唯一键 + `engine.position_epochs` 资金栅栏终极收口。
   - **`copy-engine` 执行审计事件**：成交/拒单/止损修复/回收创建等同样先同事务写 `ops.msg_outbox`（`evt.order.executed` / `audit.risk.change`），零静默吞错。

### 5.4 雷区 5：`engine.position_allocations` 分订阅归属持久化与聚合对账

解决 `0.0.1` 中多锦鲤共享同一主账户时持仓归属仅存内存 `Map` 的致命隐患：

- **主键粒度**：`(execution_network, account_addr, coin, subscription_id)`，记录每条订阅认领的带符号净仓位 `allocated_szi`（多为正、空为负）、`avg_entry_px`、当前关联的 `active_stop_loss_cloid` 与 `stop_loss_px`。
- **与链上真仓聚合对账不变式**：
  $$\sum_{s \in \text{subs}} \text{allocated\_szi}(net, acc, coin, s) \approx \text{chainSzi}(net, acc, coin)$$
  - `reconciler` 定期拉取 HL `clearinghouseState(acc)`，若偏差 $|\Delta| > \text{dustThreshold}$：
    - 偏差较小（手续费/舍入尾差）→ 记录 `reconcile_drift_minor` 并告警；
    - 链上真实为 `0` 但 DB 仍有正值（用户在 HL 官方前端手动平仓或强平）→ 将相关订阅 `allocated_szi` 归零、标 `drift_reason = 'external_close_detected'`、清理隔离路由并触发 `reclaim_tasks`、写审计事件；
    - 链上实际绝对值小于 DB 总和 → 按比例或 FIFO 调减并标 `partial_external_reduction` 告警。
- **零内存依赖**：任何时刻重启或双容器接管 `copy-engine`，只需查 PG `engine.position_allocations` 即精确还原每条订阅的归属持仓。

### 5.5 P1-2：`engine.reclaim_tasks` 冲突子账户平仓后持久化自动重试回收

彻底替换 `0.0.1` 的 `void reclaimIsolatedAccount(...).catch(...)` 发后即忘模式：

1. 当某隔离子账户（`isolated = true`）下某币种在 `CloseOutcome` 返回 `FullyClosed` 时，在**同一 PG 事务**内检查该子账户下是否已无其他 `ABS(allocated_szi) > 0` 的活跃持仓且无未决 `SUBMITTING` 订单：
   - 满足条件则清除订阅的 `coin_account_routes[coin]`；
   - 同事务 `INSERT INTO engine.reclaim_tasks (execution_network, user_id, source_account_id, source_account_address, target_funding_address, idempotency_key, status)`（`ON CONFLICT (idempotency_key) DO NOTHING`）。
2. **`copy-engine` 无状态回收协程**：
   - 每 `15s` 使用 `FOR UPDATE SKIP LOCKED` 认领 `status = 'pending' AND next_retry_at <= NOW()`。
   - **回收防越权边界**：`copy-engine` **禁直连 `account-vault`**！因此执行回收通过写入 `ops.msg_outbox`（`subject = 'cmd.vault.reclaim'` 或调用幂等网关协作流转）或若属无提币权限的内部子账户划转（`usdClassTransfer`/内部 `account-vault` 巡检），推荐清晰分工：**`engine.reclaim_tasks` 为任务状态真源，由 `copy-engine` 发出 `evt.isolated.ready_to_reclaim` 进 `EVT_DOMAIN` / `CMD_WORK` 并经 L2/独立任务桥接或由 `account-vault` 定时只读巡检 `engine.reclaim_tasks` 视图完成回收后回调更新状态**，严格遵守 `copy-engine` 禁直连 `account-vault` 的铁律！
   - 回收前必二次校验链上 `withdrawable > minReclaimUSDC`（如 `1.00 USDC`）且 `ABS(chainSzi) == 0`；失败指数退避重试（`15s -> 1m -> 5m -> 15m -> 1h`），超 `max_attempts = 12` 置 `status = 'manual_required'` 并触发 P1 告警。

> **架构边界核验**：无论走 `outbox` 事件还是 `account-vault` 巡检只读视图，均保持 **L3(`copy-engine`) ↔ L4(`account-vault`) 零直连** 与 `depguard` 100% 合规。

### 5.6 完整 `engine` Schema PG 18.3 DDL（可直供 Phase 1 `goose` 迁移）

```sql
-- +goose Up
-- Expand 模式迁移规范：本表组为 0.0.2 全新 Schema 初始建表；后续增量变更必须遵守 lock_timeout / CONCURRENTLY / NOT VALID。
SET LOCAL lock_timeout = '2s';

CREATE SCHEMA IF NOT EXISTS engine;

-- 1. 订阅配置表（物理拆分 signal_network 与 execution_network，统一 max_single_margin_ratio）
CREATE TABLE engine.subscriptions (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                   UUID NOT NULL,
    copy_account_id           UUID NOT NULL,
    copy_account_address      TEXT NOT NULL CHECK (copy_account_address = LOWER(copy_account_address)),
    whale_address             TEXT NOT NULL CHECK (whale_address = LOWER(whale_address)),
    signal_network            TEXT NOT NULL DEFAULT 'mainnet' CHECK (signal_network IN ('mainnet', 'testnet')),
    execution_network         TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    status                    TEXT NOT NULL CHECK (status IN ('active', 'paused', 'stopped', 'circuit_broken')),
    copy_mode                 TEXT NOT NULL CHECK (copy_mode IN ('fixed_amount', 'proportional')),
    fixed_margin_usdc         NUMERIC(24, 6) NOT NULL CHECK (fixed_margin_usdc >= 0),
    proportional_ratio        NUMERIC(12, 6) NOT NULL DEFAULT 1.000000 CHECK (proportional_ratio > 0),
    max_leverage              INTEGER NOT NULL DEFAULT 5 CHECK (max_leverage BETWEEN 1 AND 50),
    max_single_margin_ratio   NUMERIC(6, 4) NOT NULL CHECK (max_single_margin_ratio > 0 AND max_single_margin_ratio <= 0.5000),
    max_open_slippage_bps     INTEGER NOT NULL CHECK (max_open_slippage_bps BETWEEN 1 AND 150),
    anti_knife_floor_bps      INTEGER NOT NULL DEFAULT 200 CHECK (anti_knife_floor_bps BETWEEN 0 AND 1000),
    stop_loss_pct             NUMERIC(8, 6) NOT NULL CHECK (stop_loss_pct > 0 AND stop_loss_pct < 1),
    take_profit_pct           NUMERIC(8, 6) CHECK (take_profit_pct IS NULL OR (take_profit_pct > 0 AND take_profit_pct < 10)),
    daily_max_loss_pct        NUMERIC(8, 6) NOT NULL CHECK (daily_max_loss_pct > 0 AND daily_max_loss_pct <= 1),
    risk_preference           TEXT NOT NULL DEFAULT 'balanced' CHECK (risk_preference IN ('conservative', 'balanced', 'aggressive')),
    decision_enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    allow_early_reduce        BOOLEAN NOT NULL DEFAULT FALSE,
    coin_account_routes       JSONB NOT NULL DEFAULT '{}'::jsonb,
    decoupled_coins           JSONB NOT NULL DEFAULT '[]'::jsonb,
    config_digest             CHAR(16) NOT NULL,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (copy_account_address, whale_address, signal_network, execution_network)
);
CREATE INDEX idx_engine_subscriptions_signal_active
    ON engine.subscriptions (signal_network, whale_address)
    WHERE status = 'active';
CREATE INDEX idx_engine_subscriptions_user_status
    ON engine.subscriptions (user_id, status, updated_at DESC);

-- 2. 资金栅栏与执行租约唯一真源（Valkey 绝不充当资金锁）
CREATE TABLE engine.position_epochs (
    execution_network TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr      TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin              TEXT NOT NULL,
    open_epoch        BIGINT NOT NULL DEFAULT 0 CHECK (open_epoch >= 0),
    pending_risk_cnt  INTEGER NOT NULL DEFAULT 0 CHECK (pending_risk_cnt >= 0),
    fence_token       BIGINT NOT NULL DEFAULT 0 CHECK (fence_token >= 0),
    lease_owner       TEXT,
    lease_expires_at  TIMESTAMPTZ,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (execution_network, account_addr, coin)
);
CREATE INDEX idx_engine_position_epochs_active_lease
    ON engine.position_epochs (lease_expires_at)
    WHERE lease_owner IS NOT NULL;

-- 3. 巨鲸原始信号表（Outbox 真源之一，与 ops.msg_outbox 同事务原子写入）
CREATE TABLE engine.signals (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    signal_network    TEXT NOT NULL CHECK (signal_network IN ('mainnet', 'testnet')),
    whale_address     TEXT NOT NULL CHECK (whale_address = LOWER(whale_address)),
    coin              TEXT NOT NULL,
    source_tid        BIGINT NOT NULL,
    leg_seq           INTEGER NOT NULL DEFAULT 0 CHECK (leg_seq >= 0),
    signal_kind       TEXT NOT NULL CHECK (signal_kind IN ('open', 'add', 'reduce', 'close', 'flip_close', 'flip_open')),
    side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    whale_px          NUMERIC(28, 10) NOT NULL CHECK (whale_px > 0),
    whale_sz          NUMERIC(28, 10) NOT NULL CHECK (whale_sz > 0),
    closed_pnl_usdc   NUMERIC(24, 6) NOT NULL DEFAULT 0,
    signal_time_ms    BIGINT NOT NULL,
    ingested_at_ms    BIGINT NOT NULL,
    ingest_source     TEXT NOT NULL CHECK (ingest_source IN ('hl_ws_user_fills', 'hl_rest_backfill')),
    dispatch_lane     TEXT NOT NULL CHECK (dispatch_lane IN ('fast.copy.urgent', 'fast.copy.open')),
    dispatch_status   TEXT NOT NULL DEFAULT 'queued' CHECK (dispatch_status IN ('queued', 'published', 'skipped_stale', 'failed')),
    contract_digest   CHAR(16) NOT NULL,
    outbox_event_id   UUID,
    raw_payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (signal_network, whale_address, coin, source_tid, leg_seq)
);
CREATE INDEX idx_engine_signals_whale_time
    ON engine.signals (signal_network, whale_address, signal_time_ms DESC);
CREATE INDEX idx_engine_signals_pending_dispatch
    ON engine.signals (dispatch_status, created_at ASC)
    WHERE dispatch_status = 'queued';

-- 4. 订单状态机表（先落盘 cloid/fence_token/expires_after_ms 再发 HTTP）
CREATE TABLE engine.orders (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id         UUID NOT NULL REFERENCES engine.subscriptions(id),
    signal_id               UUID NOT NULL REFERENCES engine.signals(id),
    execution_network       TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr            TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin                    TEXT NOT NULL,
    leg                     TEXT NOT NULL CHECK (leg IN ('entry', 'add', 'reduce', 'close', 'flip_close', 'flip_open', 'stop_loss')),
    leg_seq                 INTEGER NOT NULL DEFAULT 0,
    side                    TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    order_type              TEXT NOT NULL CHECK (order_type IN ('ioc_limit', 'stop_loss')),
    reduce_only             BOOLEAN NOT NULL DEFAULT FALSE,
    cloid                   TEXT NOT NULL UNIQUE CHECK (cloid ~ '^0x[0-9a-f]{32}$'),
    hl_oid                  BIGINT,
    observed_open_epoch     BIGINT,
    fence_token             BIGINT,
    expires_after_ms        BIGINT,
    effective_slippage_bps  INTEGER CHECK (effective_slippage_bps IS NULL OR effective_slippage_bps BETWEEN 1 AND 150),
    slippage_source         TEXT CHECK (slippage_source IS NULL OR slippage_source IN ('model_band_capped', 'user_cap_rule_fallback', 'risk_reducing_exempt')),
    limit_px                NUMERIC(28, 10) NOT NULL CHECK (limit_px > 0),
    requested_sz            NUMERIC(28, 10) NOT NULL CHECK (requested_sz > 0),
    filled_sz               NUMERIC(28, 10) NOT NULL DEFAULT 0 CHECK (filled_sz >= 0),
    avg_fill_px             NUMERIC(28, 10),
    status                  TEXT NOT NULL CHECK (status IN (
                                'RECEIVED',
                                'EVALUATING',
                                'READY_TO_SUBMIT',
                                'SUBMITTING',
                                'SUBMITTED_PENDING_VERIFY',
                                'FILLED',
                                'PARTIAL',
                                'CANCELED',
                                'EXPIRED_SAFE',
                                'REJECTED',
                                'ABORTED_SUPERSEDED'
                            )),
    cross_network_mode      BOOLEAN NOT NULL DEFAULT FALSE,
    config_digest           CHAR(16) NOT NULL,
    decision_id             UUID,
    error_code              TEXT,
    error_message           TEXT,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_engine_orders_sub_created
    ON engine.orders (subscription_id, created_at DESC);
CREATE INDEX idx_engine_orders_pending_verify
    ON engine.orders (execution_network, account_addr, coin, updated_at ASC)
    WHERE status IN ('SUBMITTING', 'SUBMITTED_PENDING_VERIFY');

-- 5. 成交流水表（严格 decimal）
CREATE TABLE engine.executions (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id          UUID NOT NULL REFERENCES engine.orders(id),
    subscription_id   UUID NOT NULL REFERENCES engine.subscriptions(id),
    execution_network TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr      TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin              TEXT NOT NULL,
    side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    px                NUMERIC(28, 10) NOT NULL CHECK (px > 0),
    sz                NUMERIC(28, 10) NOT NULL CHECK (sz > 0),
    fee_usdc          NUMERIC(24, 8) NOT NULL DEFAULT 0,
    builder_fee_usdc  NUMERIC(24, 8) NOT NULL DEFAULT 0,
    hl_tid            BIGINT NOT NULL,
    executed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (execution_network, account_addr, coin, hl_tid)
);
CREATE INDEX idx_engine_executions_sub_time
    ON engine.executions (subscription_id, executed_at DESC);

-- 6. 分订阅持仓归属表（消除内存 Map，支持聚合对账）
CREATE TABLE engine.position_allocations (
    execution_network      TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    account_addr           TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin                   TEXT NOT NULL,
    subscription_id        UUID NOT NULL REFERENCES engine.subscriptions(id),
    isolated_account_id    UUID,
    allocated_szi          NUMERIC(28, 10) NOT NULL DEFAULT 0,
    avg_entry_px           NUMERIC(28, 10) NOT NULL DEFAULT 0,
    realized_pnl_usdc      NUMERIC(24, 6) NOT NULL DEFAULT 0,
    active_stop_loss_cloid TEXT,
    stop_loss_trigger_px   NUMERIC(28, 10),
    last_order_id          UUID,
    last_reconciled_at     TIMESTAMPTZ,
    drift_reason           TEXT,
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (execution_network, account_addr, coin, subscription_id)
);
CREATE INDEX idx_engine_position_alloc_open
    ON engine.position_allocations (execution_network, account_addr, coin)
    WHERE allocated_szi <> 0;

-- 7. 止损重挂修复任务表（对应 CloseOutcome::RepairQueued）
CREATE TABLE engine.stop_loss_repair_tasks (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    execution_network TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    subscription_id   UUID NOT NULL REFERENCES engine.subscriptions(id),
    account_addr      TEXT NOT NULL CHECK (account_addr = LOWER(account_addr)),
    coin              TEXT NOT NULL,
    source_order_id   UUID NOT NULL REFERENCES engine.orders(id),
    remaining_sz      NUMERIC(28, 10) NOT NULL CHECK (remaining_sz > 0),
    target_stop_px    NUMERIC(28, 10) NOT NULL CHECK (target_stop_px > 0),
    side              TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'resolved_restored', 'resolved_flat', 'escalated_emergency')),
    attempt_count     INTEGER NOT NULL DEFAULT 0,
    max_attempts      INTEGER NOT NULL DEFAULT 5,
    last_error        TEXT,
    restored_cloid    TEXT,
    next_retry_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (source_order_id)
);
CREATE INDEX idx_engine_sl_repair_pending
    ON engine.stop_loss_repair_tasks (next_retry_at ASC)
    WHERE status = 'pending';

-- 8. 冲突隔离子账户资金回收重试任务表（P1-2）
CREATE TABLE engine.reclaim_tasks (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    execution_network      TEXT NOT NULL CHECK (execution_network IN ('mainnet', 'testnet')),
    user_id                UUID NOT NULL,
    source_account_id      UUID NOT NULL,
    source_account_address TEXT NOT NULL CHECK (source_account_address = LOWER(source_account_address)),
    target_funding_address TEXT NOT NULL CHECK (target_funding_address = LOWER(target_funding_address)),
    trigger_order_id       UUID REFERENCES engine.orders(id),
    idempotency_key        TEXT NOT NULL UNIQUE,
    status                 TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'skipped_empty', 'manual_required')),
    reclaimed_amount_usdc  NUMERIC(24, 6),
    transfer_tx_hash       TEXT,
    attempt_count          INTEGER NOT NULL DEFAULT 0,
    max_attempts           INTEGER NOT NULL DEFAULT 12,
    last_error             TEXT,
    next_retry_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_engine_reclaim_tasks_pending
    ON engine.reclaim_tasks (next_retry_at ASC)
    WHERE status = 'pending';

-- +goose Down
-- 开发回滚保护：生产禁止自动执行 Down。
DROP TABLE IF EXISTS engine.reclaim_tasks;
DROP TABLE IF EXISTS engine.stop_loss_repair_tasks;
DROP TABLE IF EXISTS engine.position_allocations;
DROP TABLE IF EXISTS engine.executions;
DROP TABLE IF EXISTS engine.orders;
DROP TABLE IF EXISTS engine.signals;
DROP TABLE IF EXISTS engine.position_epochs;
DROP TABLE IF EXISTS engine.subscriptions;
```

> **依赖协同说明**：
> - `collector.shard_leases` 与 `collector.sync_watermarks` 完整 DDL 由 [03_data_research_loop_spec.md](./03_data_research_loop_spec.md) 定义，`whale-ingest` 按 `task_type = 'whale_signal_ingest'` 与 `shard_id = 'whale_ingest:<network>:<idx>'` 复用同一底座。
> - `ops.msg_outbox`、`ops.dead_letter_events`、`ops.runtime_configs` 与 `vault.agent_keys` 只读视图完整 DDL 由 [02_gateway_vault_ops_spec.md](./02_gateway_vault_ops_spec.md) 定义。

### 5.7 核心 `sqlc` 查询契约清单

| 查询名 | 所属文件 | 关键 SQL 语义要求 |
| --- | --- | --- |
| `AcquireRiskReducingFence` | `engine_epochs.sql` | `INSERT ... ON CONFLICT DO UPDATE` 原子 `open_epoch + 1`, `pending_risk_cnt + 1`, `fence_token + 1` 并尝试抢占 5s 租约 |
| `AcquireOpenFenceIfFresh` | `engine_epochs.sql` | 强校验 `open_epoch = $observed AND pending_risk_cnt = 0 AND (lease_expires_at IS NULL OR lease_expires_at < NOW())` |
| `RenewEpochLease` | `engine_epochs.sql` | 强校验 `lease_owner = $owner AND fence_token = $token` 续期 `+5s` |
| `ReleaseEpochLease` | `engine_epochs.sql` | 强校验 `lease_owner = $owner AND fence_token = $token`，仅在风险缩减路径传 `dec_pending_risk = true` |
| `AdvanceOrderStatusCAS` | `engine_orders.sql` | `WHERE id = $id AND status = $expected_status` 严格单向推进，影响 0 行返回 `ErrConflict` |
| `ListPendingVerifyOrders` | `engine_orders.sql` | 按 `(execution_network, account_addr, coin)` 查 `SUBMITTING`/`SUBMITTED_PENDING_VERIFY` 供接管核销 |
| `ClaimStopLossRepairTasks` | `engine_repairs.sql` | `FOR UPDATE SKIP LOCKED` 批量认领并置 `processing` + 递增 `attempt_count` |
| `ClaimReclaimTasks` | `engine_reclaim.sql` | `FOR UPDATE SKIP LOCKED` 批量认领并置 `in_progress` + 递增 `attempt_count` |
| `SumAllocationsByAccountCoin` | `engine_allocations.sql` | 按 `(execution_network, account_addr, coin)` 求和 `allocated_szi` 供链上对账 |

---

## 六、`copy-engine` 核心 Go 接口与协作总表

```go
package copyengine

import (
    "context"
    "time"

    "github.com/shopspring/decimal"
    "echelonfi/pkg/copymath"
)

// LeaseHandle 表示持有中的 PG position_epochs 执行租约。
type LeaseHandle struct {
    ExecutionNetwork string
    AccountAddr      string
    Coin             string
    OpenEpoch        int64
    FenceToken       int64
    OwnerID          string
    ExpiresAt        time.Time
}

// HasSafeSubmitWindow 校验发 HTTP 前剩余租约是否 > 1.5s。
func (l LeaseHandle) HasSafeSubmitWindow(now time.Time) bool {
    return l.ExpiresAt.Sub(now) > 1500*time.Millisecond
}

// ChainExpiresAfterMs 返回写入 HL 订单的硬过期时间戳（lease_expires_at - 500ms）。
func (l LeaseHandle) ChainExpiresAfterMs() int64 {
    return l.ExpiresAt.Add(-500 * time.Millisecond).UnixMilli()
}

// PositionFenceStore 封装 PG engine.position_epochs（严禁 Valkey 实现）。
type PositionFenceStore interface {
    ReadObservedOpenEpoch(ctx context.Context, execNet, accountAddr, coin string) (int64, error)
    AcquireOpenLease(ctx context.Context, execNet, accountAddr, coin, ownerID string, observedEpoch int64, ttl time.Duration) (LeaseHandle, bool, error)
    AcquireRiskReducingLease(ctx context.Context, execNet, accountAddr, coin, ownerID string, ttl time.Duration) (LeaseHandle, error)
    RenewLease(ctx context.Context, h LeaseHandle, ttl time.Duration) (LeaseHandle, error)
    ReleaseLease(ctx context.Context, h LeaseHandle, decrementPendingRisk bool) error
}

// OrderExecutor 负责先落盘 cloid 再发单、SIGKILL 接管先查 orderStatus(cloid) 与密封 CloseOutcome。
type OrderExecutor interface {
    ExecuteOpen(ctx context.Context, sig OpenSignal, sub SubscriptionView, slippage copymath.ValidatedSlippageBps, lease LeaseHandle) (OpenOrderOutcome, error)
    ExecuteRiskReducing(ctx context.Context, sig RiskReducingSignal, sub SubscriptionView, lease LeaseHandle) (CloseOutcome, error)
    RecoverPendingVerify(ctx context.Context, pending PendingOrderView, lease LeaseHandle) error
}

// LocalAgentSigner 仅从 vault.agent_keys 只读视图读密文并用 AGENT_KEK 内存解密本地直签（零 L4 RPC）。
type LocalAgentSigner interface {
    SignAndPlaceOrder(ctx context.Context, req PlaceOrderRequest) (HLPlaceResponse, error)
    QueryOrderStatus(ctx context.Context, execNet, accountAddr, cloid string) (HLOrderStatus, error)
    CancelByCloid(ctx context.Context, execNet, accountAddr, coin, cloid string) error
    FetchClearinghouseState(ctx context.Context, execNet, accountAddr string) (HLAccountSnapshot, error)
}
```

---

## 七、Phase 1~3 实施与自动化验收矩阵

| 验收维度 | 测试类型 | 关键通过断言 |
| --- | --- | --- |
| **零重复写切片** | 编译/单测 | `whale-ingest` 无 ClickHouse 依赖；全仓仅 `trade-collector` 引用 `market_trades_slice` 写入方法 |
| **多 WS 连接池突破 10 地址上限** | 单元测试（Mock WS） | 注入 25 位去重巨鲸 → 自动分配至 ≥3 条连接、每连接 ≤10；移除 10 位后仅发对应 `unsubscribe` 不影响其余连接 |
| **重启自动恢复 & 30s 对账** | `-tags=integration` | 预置 15 条 `engine.subscriptions(status='active')` → 重启 `whale-ingest` 无需环境变量即全量恢复；模拟断线 8s 重连后窄窗 REST 回补补齐漏单，唯一键零重复 |
| **主/测试网解耦** | `-tags=integration` | `signal_network='mainnet'` 成交事件同时扇出至 `execution_network='mainnet'` 与 `'testnet'` 两条订阅，分别按各自网络生成确定性 `cloid` |
| **快慢双轨零队头阻塞** | `-tags=integration` | 模拟 20 位订阅者同时收 `open`（Inject Gemini 延迟 `3s`），`T+100ms` 注入 `close` → `close` 在 `<1s` 完成上链，且滞后的 `open` 返回后命中 `open_epoch` 变化零上链并标 `ABORTED_SUPERSEDED` |
| **动态滑点与防飞刀护栏** | `go test -race` 黄金向量 | `0.3%/0.5%/1.0%/1.5%/reject` 全档位、`EffectiveOpenSlippageBps = min(model, user)`、多空对称不利追价拦截与 `-2%` 反向插针拦截、零值 `ValidatedSlippageBps` 编译/运行保护 |
| **统一 `max_single_margin_ratio`** | 单测 + 契约测试 | `copy-engine` 与 `backtest-service` 读取同一 `config_digest` 快照计算名义仓位误差为 `0`（精确 `decimal`）；源码无硬编码 `0.2` 魔法数 |
| **双容器 `SIGTERM` 排水零丢单** | 真实双 OS 进程演练 | 旧容器收 `SIGTERM` 后 `/readyz=503`、`/livez=200`、新拉取 `0`、`EVALUATING` 中开仓秒级 `Nak()`、`SUBMITTING` 中任务 `drainCtx` 护航完成并 `exit=0`，总单量零丢零重 |
| **`SIGKILL` 强杀接管终局对账** | 故障注入演练 | 在 `SUBMITTING` 落盘 `cloid` 后对旧容器发 `SIGKILL`；新容器 5s 后抢占过期租约、**零盲重发**、先查 `orderStatus(cloid)` 与 `chainSzi` 后精确核销或待过 `expires_after_ms + 2000ms` 标 `EXPIRED_SAFE` |
| **密封 `CloseOutcome` 与修复表** | `-tags=integration` | 模拟部分平仓后原生止损 HTTP 500 → 返回 `RepairQueued` 并同事务落 `engine.stop_loss_repair_tasks`，后台巡检恢复后成功补挂并标 `resolved_restored` |
| **Outbox 零静默吞错与闪断** | `-tags=integration` | 停 NATS 模拟 `<2m` 与 `>2m` 闪断 → `whale-ingest` 仍事务落库 `engine.signals` + `ops.msg_outbox`；恢复后 `outbox-relay` 自动投递，`Nats-Msg-Id` / 唯一键收口零丢单 |
| **P1-2 隔离子账户回收重试** | `-tags=integration` | 隔离子账户平净后首次回收失败 → `engine.reclaim_tasks` 持久保留并按退避自动重试成功；重启 `copy-engine` 后 `position_allocations` 精确恢复分订阅归属 |
| **Testnet 实链冒烟** | `//go:build live_smoke` | 隔离测试网钱包完成 `open -> reduce -> stop_loss -> close -> reclaim` 闭环验证（含 `expiresAfter` 与 `cloid` 核验） |

---

## 八、核验记录

- **零业务版本号**：全文未引入任何业务版本号字段/前缀/路由/Queue/Subject（`cloid` 固定 `echelonfi:`，密文固定 `aes256gcm:`，配置使用 `config_digest`，契约使用 `contract_digest`）。
- **零敏感信息**：不含任何私钥、助记词、API Key、真实口令或本机绝对秘密路径。
- **架构一致性**：严格对齐 `#371` 六层边界、`depguard` 铁律、`EXEC_FAST` 双轨、`engine.position_epochs` 唯一资金栅栏与 `outbox-relay` 单一中继职责。
