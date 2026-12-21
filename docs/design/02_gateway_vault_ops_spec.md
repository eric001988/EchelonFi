# EchelonFi 0.0.2 网关、金库与动态运维实施规范

> **文档定位**：面向 Phase 1（契约与迁移）→ Phase 2（底座、L5 与金库）→ Phase 3（L2 网关、`streamcore` 与 `ops` 运行时）的**直接编码级技术规范**。
> **真相源对齐**：严格承接 `#371`《EchelonFi 0.0.2 六层无状态微服务与零停机热升级最终架构定案书》、[EchelonFi_0.0.2_架构诊断与重构方案.md](../EchelonFi_0.0.2_架构诊断与重构方案.md) 与 [docs/legacy-schema-ref/postgres/](../legacy-schema-ref/postgres/)；严禁触碰正在运行的 `0.0.1` 实例（`15432/18123/19000/16379/4101-4108/5180`）或备份目录。
> **覆盖问题**：`P0-2`（L2 统一网关、双端隔离、鉴权与配额）、`P1-2`（L4 高安全金库、`vaultcore` 物理隔离与 30d Agent 自动续签）、`P1-4`（`ops` 持久化任务、动态配置热更新与 Webhook 防风暴告警）。

---

## 0. 全局硬性约束与跨文档边界

### 0.1 零业务版本号铁律
1. 本规范所有 **Proto package、URL 路径、RPC 名称、PG schema/表/列/索引、NATS Subject、Stream 名、Valkey key、密文信封前缀与日志字段**一律禁止出现业务版本号（禁止 `/v1`、`/v2`、`echelon.v1`、`schema_version`、`*_version` 等）。
2. 格式演进与不可变追溯统一采用密码学/内容摘要标识：
   - 密文信封前缀：`aes256gcm:<key_id>:<base64(nonce|ciphertext|tag)>`
   - 动态配置隔离：`config_digest`（规范化 JSON 的 `SHA-256` hex）
   - 消息契约兼容性：`contract_digest`（`CHAR(16)`）与 `schema_fingerprint`（规范化 `FileDescriptorProto` 去注释后 `SHA-256[:16]` hex）
   - 仅第三方依赖 import 路径（如 `pgx/v5`、`clickhouse-go/v2`、`goose/v3`）与工具配置自身 schema（如 `buf.yaml` 的 `version: v2`）允许携带主版本后缀。

### 0.2 合法调用有向图（本规范涉及范围）
- **`L1 (web:5280 / admin:5281) → L2 (gateway:4200)`**：仅允许 ConnectRPC（`public` / `app` / `admin`）、Connect Server Streaming 及唯一全双工通道 `/ws/stream`。
- **`L2 (gateway) → L4 (account-vault:4202 / backtest-service:4207 / ai-research-service:4209)`**：仅允许内网/mTLS HMAC 签名 RPC（`echelon.internal`），严禁 L2 直引 `internal/services/**`。
- **`L2 / L4 → L5 (internal/model/) → L6 (PG / CH / Valkey / NATS)`**：严禁业务包绕过 `internal/model/` 直引存储驱动。
- **`L3 (copy-engine) ↔ L4 (account-vault)` 零直连**：`copy-engine` 仅通过只读数据库视图 `vault.v_active_agent_keys` 获取已加密的无提币权限 Agent 密文，并持物理隔离的 `AGENT_KEK` 在本地 `<1ms` 解密直签；金库发版/重启完全不阻塞实盘平仓。

### 0.3 数据库 Schema 归属总表（本规范域）
| Schema | 归属服务 | 写权限 | 跨服务只读权限 | 说明 |
| --- | --- | --- | --- | --- |
| `vault` | `account-vault`（L4） | 仅 `echelon_vault_rw` | 仅 `echelon_copy_agent_ro` 可 `SELECT vault.v_active_agent_keys` | 承接并替代旧 `account.*`；主密钥材料不落明文 |
| `ops` | `gateway` / `outbox-relay` / L3 & L4 协同（经 L5 封装） | 受限应用角色（按表分权） | `gateway` / `admin` 只读视图 | 持久化任务、Outbox、归档队列、死信、动态配置与告警账本 |

> **PG 时间戳与金额铁律**：所有时间戳列统一 `TIMESTAMPTZ`（应用层严格 UTC）；所有链上数量/价格/USDC 金额统一 `NUMERIC(p, s)`（Go 侧映射 `shopspring/decimal.Decimal`），禁止 `FLOAT`/`DOUBLE PRECISION` 存资金。

---

## 1. P0-2：L2 统一网关与双端物理隔离（`gateway`）

### 1.1 双端物理隔离架构

```mermaid
flowchart TB
    subgraph L1["L1 前端（Yarn v4 + Turborepo）"]
        WEB["apps/web (:5280)\n仅可引用 public / app / stream"]
        ADM["apps/admin (:5281)\n可引用 public / app / admin / stream"]
    end

    subgraph L2["L2 统一网关（无状态多副本）"]
        GW["gateway (:4200)\nConnectRPC + Server Streaming\n+ 共享 streamcore /ws/stream"]
        METRICS["127.0.0.1:14200/metrics\n仅限内网 Prometheus 抓取"]
    end

    subgraph L4["L4 独立服务层（HMAC 内部 RPC）"]
        VAULT["account-vault (:4202)\nRS256 私钥 / Privy / Agent 续签"]
        BT["backtest-service (:4207)"]
        AIR["ai-research-service (:4209)"]
    end

    subgraph L5L6["L5 model/ → L6 存储与消息"]
        PG[("PG 18.3 (:25432)\nops.* / engine.*")]
        VK[("Valkey 8 (:26379)\n限流 / ticket / backtest 锁 / 配额")]
        NATS[("NATS JetStream (:24222)\n实时流订阅")]
    end

    WEB -->|"HTTPS ConnectRPC / WSS"| GW
    ADM -->|"HTTPS ConnectRPC / WSS (独立 Origin + RBAC)"| GW
    GW -->|"HMAC 内部 RPC"| VAULT & BT & AIR
    GW --> PG & VK & NATS
```

**双端硬隔离门禁**：
1. `frontend/apps/web` 与 `frontend/apps/admin` 物理拆包、独立构建、独立域名（开发 `127.0.0.1:5280` 与 `127.0.0.1:5281`）。
2. Biome `noRestrictedImports` 禁止 `apps/web` 与 `apps/admin` 导入 `proto/echelon/internal`。
3. `scripts/check-bundle-isolation.sh` 在 CI 中扫描 `frontend/apps/web/dist/**/*.js`，阻断任何 `proto/echelon/internal`、`echelon.admin.`、`ApproveProposal`、`RollbackModel`、`UpdateRuntimeConfig`、`test_eoa` 等特权符号泄露。
4. `gateway` 按请求 Origin 与路径前缀执行严格 CORS 与 RBAC 分域策略，`admin` 命名空间**默认禁止**来自 `web` Origin 的跨域请求。

### 1.2 Protobuf 命名空间与 Service / RPC 清单

严格遵守 `buf STANDARD`（仅关闭 `PACKAGE_VERSION_SUFFIX`）：目录与 `package` 一一对应，Service 以 `Service` 结尾，Request/Response 严格命名为 `<Method>Request` / `<Method>Response` 且全局唯一。

#### 1.2.1 `echelon.public`（无需登录；仅限免鉴权读与登录握手）
| 文件 | Service | RPC | 类型 | 说明 |
| --- | --- | --- | --- | --- |
| `proto/echelon/public/auth.proto` | `AuthService` | `IssueSiweNonce` | Unary | 签发一次性 SIWE nonce（有效期 5 分钟） |
| | | `VerifySiwe` | Unary | 经 `gateway` HMAC 调 `account-vault` 验签，签发 RS256 Access JWT（`15m`）+ HttpOnly Refresh Cookie / Token（`7d`） |
| | | `RefreshSession` | Unary | 刷新会话（强校验 Valkey 会话黑名单与轮换） |
| | | `Logout` | Unary | 吊销当前会话 `jti`（写 Valkey `auth:revoked:<jti>`） |
| `proto/echelon/public/market.proto` | `PublicMarketService` | `ListRadarLeaderboard` | Unary | 公开只读锦鲤榜单摘要（脱敏地址/等级/收益） |
| | | `GetSystemBanner` | Unary | 只读平台状态公告与当前网络模式 |

#### 1.2.2 `echelon.app`（必须登录；`role ∈ {user, admin}`）
> **IDOR 硬红线**：`echelon.app` 命名空间下**全部 `*Request` 消息严禁包含 `user_id`、`owner_id` 或可伪造归属字段**；归属身份 100% 由 `gateway` 验签 JWT 后通过 `context.Context` 中的 `AuthClaims.UserID` 注入。

| 文件 | Service | RPC | 类型 | 异步/锁定特征 |
| --- | --- | --- | --- | --- |
| `proto/echelon/app/account.proto` | `AccountService` | `GetMyProfile` | Unary | 查当前用户信息、主资金账户、托管钱包地址 |
| | | `EnsureTradingAccounts` | Unary | 触发按需开户（0 Privy MAU），HMAC 调 L4 `account-vault` |
| | | `ListMyTransfers` | Unary | 分页查充值/内部划转/提现流水 |
| | | `RequestInternalTransfer` | Unary | 内部划转（主↔子），带 `idempotency_key` |
| | | `SubmitWithdraw` | Unary | 显式主钱包签名提现，校验 Withdraw Deny Policy 边界 |
| | | `GetAgentHealth` | Unary | 仅返回当前账户 Agent 状态与到期时间（绝无密钥） |
| `proto/echelon/app/copy.proto` | `CopyService` | `CreateSubscription` | Unary | 含 `signal_network`、`execution_network`、必填非 `optional` `max_open_slippage_bps` |
| | | `ListSubscriptions` | Unary | 查本人订阅列表与归属仓位汇总 |
| | | `UpdateSubscriptionRisk` | Unary | 修改风控参数（强校验 `max_single_margin_ratio` 范围） |
| | | `PauseSubscription` | Unary | 暂停开仓（不中断已有仓位平/减快轨） |
| | | `StopSubscription` | Unary | **独立快轨**：单事务写 `ops.async_tasks` + `ops.msg_outbox(fast.copy.urgent)` |
| `proto/echelon/app/backtest.proto` | `BacktestService` | `SubmitBacktestJob` | Unary | **Valkey 单用户并发锁 + Gemini UTC 日配额** + 单事务落 `ops.async_tasks` + `ops.msg_outbox`，`<15ms` 返回 `AsyncTaskReceipt` |
| | | `PauseBacktestJob` / `ResumeBacktestJob` / `CancelBacktestJob` | Unary | HMAC 调 L4 `backtest-service` 推进状态机 |
| | | `GetBacktestJob` / `ListBacktestJobs` | Unary | 查任务进度、PIT 快照与逐笔账本 |
| | | `WatchBacktestJob` | Server Streaming | 经 `streamcore` 推送单任务进度与日志帧（支持 `last_event_id`） |
| `proto/echelon/app/task.proto` | `TaskStreamService` | `GetMyTask` | Unary | 查本人异步任务状态（强校验 `user_id` 归属） |
| | | `IssueStreamTicket` | Unary | 签发 **30s 一次性** WS 握手票据（供 `/ws/stream` 使用） |
| | | `WatchMyEvents` | Server Streaming | 经 `streamcore` 单向推送本人成交/告警/任务事件流 |

#### 1.2.3 `echelon.admin`（必须登录且 `role == admin`；全部写操作强落 `AUDIT_LOG`）
| 文件 | Service | RPC | 类型 | 说明 |
| --- | --- | --- | --- | --- |
| `proto/echelon/admin/ops.proto` | `OpsAdminService` | `GetSystemStatus` | Unary | 聚合 L6（`system.parts`/`system.disks` 零 `FINAL`）、服务健康与连接池指标 |
| | | `ListAsyncTasks` | Unary | 全平台任务队列查询（支持按 `scope`/`status`/`user_id` 过滤） |
| | | `CancelAsyncTask` | Unary | 管理员强制取消指定任务并写审计 |
| | | `ListDeadLetters` / `ReplayDeadLetter` | Unary | 死信列表查询与受控重放（幂等键 + 审计） |
| | | `ListRuntimeConfigs` / `UpdateRuntimeConfig` | Unary | 查询与写入 `ops.runtime_configs`（区分 `config_hot_reload` 与 `code_release`） |
| | | `ApproveProposal` | Unary | 审批 AI 研究提案，HMAC 调 L4 `ai-research-service` 进入 `releasing` |
| | | `RejectProposal` | Unary | 驳回研究提案并记录审批备注 |
| | | `RollbackModel` | Unary | 触发模型/规则集回滚并发布 `evt.config.updated` |
| | | `TriggerRadarRescore` | Unary | 投递 `cmd.radar.rescore` 异步重算任务 |
| | | `ForceRotateAgent` | Unary | HMAC 调 `account-vault` 强制对指定账户发起单账户安全续签 |
| | | `ListAlertEvents` / `AckAlertEvent` | Unary | 告警事件历史与人工确认闭环 |
| | | `WatchOpsEvents` | Server Streaming | 管理后台实时运维事件流（告警、发布进度、死信新增） |

#### 1.2.4 `echelon.internal`（仅内网 / mTLS + HMAC；`gateway` 严禁向外网代理）
- `VaultInternalService`（由 `account-vault:4202` 提供，完整契约见第 2.4 节）
- `BacktestInternalService`（由 `backtest-service:4207` 提供）
- `ResearchInternalService`（由 `ai-research-service:4209` 提供）
- `EngineInternalService`（由 `copy-engine:4206` 提供仅只读诊断与紧急状态查询，禁止绕过 NATS 直接下发开仓命令）
- `MessageEnvelope`（定义于 `proto/echelon/internal/envelope.proto`，含 `message_id`、`content_type`、`schema_fingerprint`、`fence_token`、`produced_at_ms`、`producer_build_sha`、`caps`、`payload`）

#### 1.2.5 `echelon.stream`（Connect Streaming 与 `/ws/stream` 共用线协议）
```protobuf
syntax = "proto3";
package echelon.stream;

// 客户端 → 服务端控制帧（仅 /ws/stream 全双工使用）
message ClientStreamFrame {
  oneof body {
    AuthFrame auth = 1;
    SubscribeFrame subscribe = 2;
    UnsubscribeFrame unsubscribe = 3;
    PingFrame ping = 4;
  }
}

message AuthFrame {
  oneof credential {
    string ticket = 1;       // IssueStreamTicket 签发的 30s 一次性不透明票据（推荐）
    string access_token = 2; // RS256 Bearer JWT（不放 URL）
  }
  string last_event_id = 3;  // 断线重连无损补帧游标
  repeated string topics = 4;
}

message SubscribeFrame {
  repeated string topics = 1;
  string last_event_id = 2;
}

message UnsubscribeFrame {
  repeated string topics = 1;
}

message PingFrame {
  int64 client_ts_ms = 1;
}

// 服务端 → 客户端统一信封（Connect Server Streaming 与 /ws/stream 完全共用）
message StreamEnvelope {
  string event_id = 1;         // 全局单调或 topic 内有序游标（对应 last_event_id）
  string topic = 2;            // 如 "task.<task_id>" / "order.user" / "ops.alerts"
  int64 seq = 3;               // 真源单调序号，供升序去重补帧
  int64 server_ts_ms = 4;
  oneof payload {
    Heartbeat heartbeat = 10;
    ResyncRequired resync_required = 11;
    ReconnectSoon reconnect_soon = 12;
    AuthAck auth_ack = 13;
    bytes domain_event = 20;   // 序列化后的领域事件（Protobuf）
  }
}

message Heartbeat {
  int64 server_ts_ms = 1;
}

message ResyncRequired {
  string topic = 1;
  string reason = 2;           // "cursor_expired" | "buffer_overflow" | "epoch_gap"
  int64 earliest_available_seq = 3;
}

message ReconnectSoon {
  int32 jitter_max_ms = 1;     // SIGTERM 优雅停机时下发，客户端随机抖动重连防惊群
  string reason = 2;           // "draining" | "policy_refresh"
}

message AuthAck {
  string session_id = 1;
  int64 expires_at_ms = 2;
}
```

### 1.3 共享 `streamcore` 与唯一全双工通道 `/ws/stream`

**目录定位**：`backend/internal/controller/streamcore/`
- **零双套中间件**：鉴权（`VerifyClaims`）、主题 RBAC 过滤、并发连接限额、指标统计、`last_event_id` 补帧引擎、心跳与排水通知全部下沉 `streamcore`。
- Connect Server Streaming 适配器与 `/ws/stream`（基于 `coder/websocket`）适配器**各自控制在 `<80` 行**，只负责协议编解码（Protobuf 二进制帧为生产默认，开发调试可按 `Sec-WebSocket-Protocol: echelon-stream-json` 或 Connect JSON 协商，共用同一 proto schema）。
- **渐进挂载**：若前端某阶段无动态多主题增删需求，可仅开放 Connect Server Streaming，后续启用 `/ws/stream` 零重构。

#### 1.3.1 WS 鉴权双通道（严禁 `?token=<jwt>` 放 URL）
1. **方式 A（推荐）**：前端先调 ConnectRPC `TaskStreamService.IssueStreamTicket` → `gateway` 生成 256-bit 随机 `ticket`（base64url，无语义）→ 写入 Valkey `SET stream:ticket:<sha256(ticket)> <json(claims+topics)> EX 30 NX` → 返回 `{ticket, expires_at_ms}`。客户端连上 `wss://<host>/ws/stream` 后在 **`3s` 内**发送 `AuthFrame{ticket, last_event_id, topics}` → `gateway` 用 Valkey **`GETDEL`** 原子一次性核销（防重放、防代理日志泄露 JWT）。
2. **方式 B（备用）**：连上 `/ws/stream` 后在 **`3s` 内**发送首帧 `AuthFrame{access_token}` → 走与 Connect 拦截器相同的 `VerifyClaims`。
3. **超时与违规断开**：建立 WS 连接后 `3s` 内未完成认证、首帧非 `AuthFrame`、或 `ticket` 不存在/已消费，立即关闭连接并返回 WebSocket Close Code `4401`（Unauthorized），不进入主题订阅表；**URL Query 中若检测到 `token` / `jwt` 参数，网关直接 `400 Bad Request` 拒绝并记安全日志**。

#### 1.3.2 `last_event_id` 无损补帧四步协议
1. **先订实时（缓冲隔离）**：收到有效 `AuthFrame`/`SubscribeFrame` 后，先向内存/NATS 订阅器注册实时通道，将到达消息暂存至定长有界缓冲（如单连接 `512` 帧），避免补帧期间丢帧。
2. **查真源补历史**：解析 `last_event_id` 为 `(topic, last_seq)`，从权威真源（PG `ops.async_tasks` / 事件表或 `backtest.job_events`）查询 `seq > last_seq` 的有序记录（单次上限 `1,000` 条）。
   - 若 `last_seq < earliest_available_seq - 1`（历史已被清理/归档），跳过回放并立即下发 `ResyncRequired{reason: "cursor_expired"}`，指示前端拉全量快照。
3. **升序回放与去重**：先按 `seq` 升序推送历史帧，再释放实时缓冲，严格跳过 `seq <= max_replayed_seq` 的重复帧，随后切换直通态。
4. **心跳与背压保护**：服务端每 **`15s`** 发送 `Heartbeat`；若客户端消费过慢导致有界缓冲溢出，**严禁无限占内存或静默丢帧**，立即清空该 topic 缓冲并下发 `ResyncRequired{reason: "buffer_overflow"}`（如仍阻塞超过 `10s` 则以 Close Code `4429` 断连）。

#### 1.3.3 无 Sticky 多副本扩缩与 `SIGTERM` 迁流
- 所有会话状态仅存于本副本内存（零 Sticky Session 要求），`gateway` 可任意水平扩容。
- 收到 `SIGTERM` 进入 `Draining` 态：`/readyz` 立即翻为 `503`（`/livez` 维持 `200`）→ 向全部活跃流并行推送 `ReconnectSoon{jitter_max_ms: 2000, reason: "draining"}` → 等待最多 `15s` 让客户端携带最新 `last_event_id` 平滑迁移至新副本 → 超时后关闭剩余连接并退出。

#### 1.3.4 Go 核心接口契约
```go
package streamcore

type AuthClaims struct {
    UserID    string
    Role      string // "user" | "admin"
    SessionID string
    JTI       string
    ExpiresAt time.Time
}

type ReplayItem struct {
    EventID string
    Topic   string
    Seq     int64
    Payload []byte
}

type ReplaySource interface {
    ReplayAfter(ctx context.Context, claims AuthClaims, topic string, lastSeq int64, limit int) (items []ReplayItem, earliestSeq int64, err error)
}

type Engine interface {
    AuthorizeTopic(claims AuthClaims, topic string) error
    Serve(ctx context.Context, claims AuthClaims, topics []string, lastEventID string, send func(*streampb.StreamEnvelope) error) error
    NotifyDraining(jitterMax time.Duration)
}
```

### 1.4 完整拦截器顺序（精确链条）

所有 ConnectRPC Handler 必须统一经由 `NewInterceptorChain(deps)` 挂载，**顺序不可颠倒**：

| 序号 | 拦截器名称 | 职责与精确逻辑 | 失败行为 / 错误码 |
| :---: | --- | --- | --- |
| 1 | `ObservabilityInterceptor` | 提取或生成 `X-Request-Id` / W3C `traceparent`；注入 `slog` 脱敏 Logger（绑定 `request_id`、`procedure`）；统计 RPC QPS、直方图耗时与错误码 Counter（Prometheus） | 不拦截，记录终态指标与访问日志 |
| 2 | `RecoverInterceptor` | `defer recover()` 捕获未预期 panic，记录堆栈与 `trace_id`（经过脱敏），禁止向客户端返回内部堆栈/SQL | 返回 `CodeInternal`（`internal_error`）并触发 P1 告警计数 |
| 3 | `DeadlineAndBodyLimitInterceptor` | 强制请求体上限（默认 `1MiB`，特定上传/配置接口显式白名单 `4MiB`）；若客户端未设 deadline 或超上限，强制夹紧（Unary 默认 `10s`，异步提交 `<15ms` 预算，内部 RPC `5s`） | 超限返回 `CodeResourceExhausted` / `CodeDeadlineExceeded` |
| 4 | `AuthInterceptor` | 按 Procedure 前缀严格分流：<br>• `/echelon.public.*`：免认证（仅解析可选会话用于限流分桶）<br>• `/echelon.app.*`：必带 `Authorization: Bearer <jwt>` → 验 RS256 JWKS（支持双 `kid` 缓存 `5m` + 未知 `kid` 限频 `1次/5s` 强刷）→ 校验 `iss`/`aud`/`exp`/`nbf` → 查 Valkey `auth:revoked:<jti>` → 注入 `AuthClaims`<br>• `/echelon.admin.*`：同 `app` 验签 + 额外核验 Origin 白名单（禁 `web` Origin 跨域）<br>• `/echelon.internal.*`：仅内网监听器接收，强验 `X-Internal-Caller`、`X-Internal-Timestamp`（`±30s`）与 `X-Internal-Signature`（`hmac.Equal`） | 缺失/无效/过期/吊销：`CodeUnauthenticated`；HMAC 失败：`CodeUnauthenticated` |
| 5 | `RBACAndOwnershipInterceptor` | 校验 `procedure → allowedRoles` 矩阵（默认拒绝 Default-Deny）：`app` 允许 `{user, admin}`，`admin` 仅允许 `{admin}`；所有 `admin` 写操作在 Handler 成功后（或同事务）必写 `AUDIT_LOG`（`audit.admin.*`）；`app` 读/改资源时校验 `resource.user_id == claims.UserID` | 越权：`CodePermissionDenied` |
| 6 | `ValidateInterceptor` | 运行 `bufbuild/protovalidate-go`（基于 proto CEL 注解校验数值区间、必填字段、地址格式、枚举范围），避免重复散落校验代码 | 校验失败：`CodeInvalidArgument`（附 `ErrorDetail` 字段路径） |
| 7 | `RateLimitAndLockQuotaInterceptor` | 仅对配置了策略的 Procedure 生效，均走 Valkey 8：<br>① **通用限流**（按 `ip` / `user_id` + `procedure` 滑动窗令牌桶）；<br>② **回测单用户并发锁**（`SubmitBacktestJob` 必抢 `backtest:lock:<user_id>`）；<br>③ **Gemini UTC 自然日配额**（`SubmitBacktestJob` / 需调 LLM 的入口校验配额，**命中 `decision.prompt_cache` 不扣配额**） | 限流：`CodeResourceExhausted`（`rate_limited`）；并发锁冲突：`CodeAlreadyExists`（`backtest_already_running`）；日配额耗尽：`CodeResourceExhausted`（`daily_quota_exceeded`） |
| 8 | `IdempotencyHintInterceptor` | 对声明了 `idempotency_key` 的写命令提取标准化幂等键写入 `ctx`；业务 Handler 在**单 PG 事务**内与 `ops.async_tasks` + `ops.msg_outbox` 原子绑定（详见第 3.2 节） | 幂等重复且参数一致：返回原回执 `deduplicated=true`；同键不同参数哈希：`CodeAlreadyExists`（`idempotency_payload_mismatch`） |

#### 1.4.1 Valkey 单用户回测并发锁 Lua 契约
- **Key**：`backtest:lock:<user_id>`
- **Value**：`<task_id>`（或 `<request_token>`）
- **TTL**：`30m`（由 L4 `backtest-service` 运行期每 `5m` 续租；终态 `completed|cancelled|failed|paused` 时立即释放）
- **抢锁命令**：`SET backtest:lock:<user_id> <token> NX PX 1800000`
- **安全释放 Lua**（严禁直接 `DEL`，防误删新任务锁）：
```lua
-- KEYS[1] = backtest:lock:<user_id>
-- ARGV[1] = expected token (task_id)
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
```
- **提交失败补偿**：若 `SubmitBacktestJob` 抢锁后写 PG 事务失败，必须在 `defer` 中执行上述安全释放 Lua 回收锁，禁止形成 30 分钟死锁。

#### 1.4.2 Gemini UTC 自然日配额（命中 `prompt_cache` 不扣配额）
- **Key**：`quota:gemini:<user_id>:<YYYYMMDD>`（严格按 **UTC 自然日**计算，如 `20261221`；`EXPIREAT` 设为次日 UTC `00:05:00` 留 5 分钟时钟余量）。
- **两段式精准计费语义（零误扣）**：
  1. **入口预检（L2 `gateway`）**：提交需要调用 Gemini 的任务前，读取当前计数 `GET quota:gemini:<user_id>:<YYYYMMDD>`；若 `used >= limit`（按用户层级配置，默认如 `100` 次/UTC 日），直接返回 `CodeResourceExhausted`（`daily_quota_exceeded`）与 `retry_after_sec`（距次日 UTC 零点秒数）。**入口不提前自增配额**，因为此时尚未知晓任务是否命中 `decision.prompt_cache`。
  2. **真实调用扣减（L3 `decision-worker` / L4 `backtest-service`）**：
     - 先查 PG `decision.prompt_cache`（主键 `(prompt_hash, model_name, questions_hash)`）。
     - **命中缓存**：直接返回缓存结果，**完全不触碰 Valkey 配额计数器（零扣减）**，响应与账本标记 `cache_hit = true`。
     - **未命中缓存（即将发起真实 Gemini HTTP 调用）**：调用 L5 `valkey.ConsumeDailyQuota(ctx, userID, utcDay, limit)` 执行原子检查与自增 Lua：
       ```lua
       -- KEYS[1] = quota:gemini:<user_id>:<YYYYMMDD>
       -- ARGV[1] = daily_limit
       -- ARGV[2] = expire_at_unix_sec
       local cur = tonumber(redis.call("GET", KEYS[1]) or "0")
       if cur >= tonumber(ARGV[1]) then
         return -1
       end
       local next_val = redis.call("INCR", KEYS[1])
       if next_val == 1 then
         redis.call("EXPIREAT", KEYS[1], tonumber(ARGV[2]))
       end
       return next_val
       ```
     - 若返回 `-1`，中止真实调用并按降级策略处理（回测标记 `quota_exhausted`，实盘跟单回退规则层保底并告警）。
     - 若真实调用因网络超时/`5xx` 失败且确认未产生上游计费（可选按错误类型），可按需执行 `DECR` 回滚配额。

> **说明**：入口“只预检、不预扣”在极罕见情况下允许同用户并发压入多批任务产生少量超额竞态，但 `backtest:lock:<user_id>` 已锁定单用户同时仅能跑 1 个回测任务，且真实调用前有原子 Lua 兜底，因此不会突破每日预算上限。

### 1.5 统一错误码表

`gateway` 与所有 L4 内部服务统一返回 Connect 错误并附带 `echelon.common.ErrorDetail`（`reason`、`request_id`、`retryable`、`retry_after_ms`、`metadata`）：

| Connect `Code` | HTTP 状态 | 标准业务 `reason` | 可否重试 | 典型触发场景 |
| --- | :---: | --- | :---: | --- |
| `invalid_argument` | `400` | `invalid_argument` / `validation_failed` | 否 | `protovalidate` 失败、URL 含 `?token=`、非法滑点范围 |
| `unauthenticated` | `401` | `token_missing` / `token_expired` / `token_revoked` / `hmac_invalid` / `ticket_invalid` | 仅刷新后 | JWT 缺失/过期/被吊销、HMAC 签名/时间戳越界、WS ticket 失效 |
| `permission_denied` | `403` | `forbidden_role` / `origin_denied` / `resource_not_owned` | 否 | 普通用户调 `admin` RPC、`web` Origin 调后台接口、跨用户查资源 |
| `not_found` | `404` | `resource_not_found` | 否 | 任务/订阅/提案/账户不存在 |
| `already_exists` | `409` | `backtest_already_running` / `idempotency_payload_mismatch` / `stale_fence` | 否 | 回测并发锁占用、幂等键参数不一致、乐观锁/栅栏冲突 |
| `failed_precondition` | `412` | `config_digest_missing` / `state_transition_invalid` / `agent_expired` | 视状态 | 启动缺少目标 `config_digest`、非法状态机跳转、Agent 已过期 |
| `resource_exhausted` | `429` | `rate_limited` / `daily_quota_exceeded` | 是（按 `retry_after_ms`） | 网关限流、Gemini UTC 自然日配额用尽 |
| `unavailable` | `503` | `service_draining` / `dependency_unavailable` | 是（退避） | 服务处于 `Draining` 排水期、L4/PG/Valkey 短暂不可达 |
| `deadline_exceeded` | `504` | `upstream_timeout` | 仅幂等请求 | 上游 RPC 超时 |
| `internal` | `500` | `internal_error` | 谨慎 | Panic 恢复、未预期数据库错误（禁泄细节） |

### 1.6 保留 HTTP 路由与安全响应头

| 路由 | 监听端口 | 鉴权 | 语义与返回 |
| --- | --- | --- | --- |
| `GET /health` | `4200` | 豁免（内网/负载均衡） | 人类可读 JSON 摘要（`service`、`state`、`git_sha`、`build_time`、`uptime_sec`）；正常 `200`，排水 `503` |
| `GET /livez` | `4200` | 豁免 | 存活探针：**`Draining` 排水期必须维持 `200 OK`**，仅进程死锁/致命故障才失败（严禁把排水期判死触发 `SIGKILL`） |
| `GET /readyz` | `4200` | 豁免 | 就绪探针：`Starting`、`Draining` 或关键依赖断开/缺目标 `config_digest` 立即返回 `503 Service Unavailable`；就绪返回 `200 OK` |
| `GET /.well-known/jwks.json` | `4200` | 豁免（公开缓存） | 透传/缓存 `account-vault` 的 RS256 公钥集（**双 `kid` 并存**以支持零停机轮换）；`Cache-Control: public, max-age=300` |
| `GET /ws/stream` | `4200` | 首帧 3s `AuthFrame` / 30s ticket | 唯一全双工 WS 通道，拒绝 URL `?token=` |
| `GET /metrics` | **`127.0.0.1:14200`** | 仅绑定回环/内网网段 | 标准 Prometheus 文本指标；**严禁挂在公网 `:4200`** |
| `POST /echelon.<ns>.<Svc>/<Method>` | `4200` | 见拦截器顺序 | ConnectRPC 路由（支持 `application/proto`、`application/connect+proto`、`application/json`） |

**强制安全响应头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Strict-Transport-Security: max-age=31536000; includeSubDomains`（生产 HTTPS 下发）。

### 1.7 完整 0.0.2 开发端口分配表（避开 0.0.1 全量端口）

> `0.0.1` 占用端口（**严禁触碰**）：前端 `5180`、微服务 `4101–4108`、PG `15432`、CH `18123/19000`、Redis `16379`。

| 层级 | 服务 / 组件 | 0.0.2 开发端口 | 指标/管理端口 | 绑定地址 | 协议 | 聚合模式说明 |
| :---: | --- | :---: | :---: | :---: | --- | --- |
| **L1** | `apps/web` | **`5280`** | — | `127.0.0.1` | HTTP (Vite) | 独立客户端前端 |
| **L1** | `apps/admin` | **`5281`** | — | `127.0.0.1` | HTTP (Vite) | 独立管理后台前端 |
| **L2** | `gateway` | **`4200`** | **`14200`** | `127.0.0.1` | HTTP/ConnectRPC/WS + Prometheus | 唯一公网/前端入口；注：内部 RPC 监听器若需物理分端口建议选 `14201`（避开 `decision-worker:4205`） |
| **L4** | `account-vault` | **`4202`** | —（内网探针） | `127.0.0.1` | HTTP/ConnectRPC (`internal`+HMAC) | 独立进程，绝不入聚合包 |
| **L3** | `copy-engine` | **`4206`** | — | `127.0.0.1` | HTTP 探针 + NATS Pull | 实盘跟单，独立进程 |
| **L4** | `backtest-service` / `research-bundle` | **`4207`** | — | `127.0.0.1` | HTTP/ConnectRPC (`internal`+HMAC) | 本机默认 `research-bundle` 合跑 `backtest` + `ai-research` |
| **L4** | `ai-research-service` | **`4209`** | — | `127.0.0.1` | HTTP/ConnectRPC (`internal`+HMAC) | 生产独立部署时监听 `4209` |
| **L3** | `worker-bundle` | **`4218`** | — | `127.0.0.1` | HTTP 探针 + NATS Pull | 本机聚合除 `copy-engine` 外的 7 个 L3 服务（禁入生产镜像） |
| **L3** | `whale-ingest`（独立探针） | **`4201`** | — | `127.0.0.1` | HTTP `/health`/`/livez`/`/readyz` | 独立运行/生产单容器模式 |
| **L3** | `radar-worker`（独立探针） | **`4203`** | — | `127.0.0.1` | HTTP `/health`/`/livez`/`/readyz` | 独立运行/生产单容器模式 |
| **L3** | `intel-scraper`（独立探针） | **`4204`** | — | `127.0.0.1` | HTTP `/health`/`/livez`/`/readyz` | 独立运行/生产单容器模式 |
| **L3** | `decision-worker`（独立探针） | **`4205`** | — | `127.0.0.1` | HTTP `/health`/`/livez`/`/readyz` | 独立运行/生产单容器模式 |
| **L3** | `trade-collector`（独立探针） | **`4208`** | — | `127.0.0.1` | HTTP `/health`/`/livez`/`/readyz` | 独立运行/生产单容器模式 |
| **L3** | `audit-logger`（独立探针） | **`4210`** | — | `127.0.0.1` | HTTP `/health`/`/livez`/`/readyz` | 独立运行/生产单容器模式 |
| **L3** | `outbox-relay`（独立探针） | **`4211`** | — | `127.0.0.1` | HTTP `/health`/`/livez`/`/readyz` | 独立运行/生产单容器模式 |
| **L6** | `postgres:18.3` | **`25432`** | — | `127.0.0.1` | PostgreSQL TCP | 容器 `echelonfi-next-postgres` |
| **L6** | `clickhouse:24.8` | **`28123`** / **`29000`** | — | `127.0.0.1` | HTTP / Native TCP (LZ4) | 容器 `echelonfi-next-clickhouse` |
| **L6** | `valkey:8-alpine` | **`26379`** | — | `127.0.0.1` | RESP | 容器 `echelonfi-next-valkey` |
| **L6** | `nats:2.11-alpine` | **`24222`** | **`28222`** | `127.0.0.1` | NATS Client / HTTP Monitor | 容器 `echelonfi-next-nats` |

---

## 2. P1-2：高安全金库与 30d Agent 自动续签（`account-vault`，L4）

### 2.1 编译器级 `vaultcore` 隔离与运行边界

目录结构：
```text
backend/internal/services/vault/
├── service.go                  # 暴露 ConnectRPC Handler 与巡检生命周期（仅调 internal/vaultcore）
├── renewer.go                  # 30d Agent 自动续签调度器（<3d 扫描 + 租约 + 状态机）
└── internal/
    └── vaultcore/              # Go 编译器级隔离：包外（含 gateway / copy-engine / backtest）无法 import
        ├── keyring.go          # 多 key_id KEK 管理器（VAULT_MASTER_KEK / AGENT_KEK 物理分离）
        ├── jwt_signer.go       # RS256 私钥签发与双 kid JWKS 导出
        ├── privy_bridge.go     # 封装 pkg/privy（主密钥、Key Quorum、Withdraw Deny Policy）
        └── envelope.go         # aes256gcm:<key_id>:<base64> 加解密与 SecretBytes 擦除
```

**物理与编译期四重硬锁**：
1. **Go `internal/` 强隔离**：`services/vault/internal/vaultcore` 仅对 `services/vault` 及其子包可见。
2. **`depguard` 硬锁**：`internal/{controller,workers}/**` 严禁 `import echelonfi/internal/services/**`；除 `internal/model/**` 外禁引存储驱动。
3. **容器加固**：生产 `account-vault` 强制 `readOnlyRootFilesystem: true`、`no-new-privileges: true`、独立 Secret 挂载，无本地持久化盘状态。
4. **网络零直连**：仅对 L2 `gateway` 开放 HMAC 内部 RPC；严禁 L3（尤其 `copy-engine`、`intel-scraper`、`decision-worker`）通过网络直连 `account-vault:4202`。

### 2.2 密钥体系物理分离矩阵

| 密钥 / 材料 | 注入位置 | 严禁注入位置 | 存储/轮换机制 | 用途 |
| --- | --- | --- | --- | --- |
| **Privy App Secret / Authorization P-256 私钥** | 仅 `account-vault` (`vaultcore`) | `gateway` / L3 / `backtest` / `ai-research` | Secret 挂载，多 `key_id` 平滑轮换 | 调 Privy 创建托管钱包、审批 30d Agent |
| **Privy Key Quorum ID** | 仅 `account-vault` (`vaultcore`) | 除金库外所有服务 | 随策略配置管理 | 强制关键操作多方 Quorum 校验 |
| **Withdraw Deny Policy** | 仅 `account-vault`（并在 Privy 侧服务端强绑定） | 不下发前端 | 声明式策略摘要校验 | 彻底禁止 API/Agent 绕过用户显式签名提现 |
| **RS256 JWT 私钥（`VAULT_JWT_SIGNING_KEYS`）** | 仅 `account-vault` (`vaultcore`) | `gateway`（仅持公钥 JWKS）与所有其他服务 | JSON 数组支持双 `kid` 并存（`active` + `previous`），JWKS 同时暴露，旧签发 JWT 自然过期后移除 | 签发客户端/后台 Access Token |
| **`VAULT_MASTER_KEK`（主加密密钥）** | 仅 `account-vault` (`vaultcore`) | `copy-engine` 及所有其他服务 | 支持多 `key_id` map，密文格式 `aes256gcm:<key_id>:<b64>` | 加密金库内部敏感元数据与备份凭据 |
| **`AGENT_KEK`（Agent 专用密钥）** | `account-vault`（写入/轮换加密）+ **`copy-engine`（只读解密）** | `gateway` / `intel-scraper` / `decision-worker` / `radar-worker` / `backtest` / `ai-research` | **与 `VAULT_MASTER_KEK` 强制不同值**（启动期校验哈希不等，相等则拒绝启动）；支持多 `key_id` 轮换 | 仅加密/解密 30d 无提币权限 Hyperliquid API Agent 私钥 |

**密文自描述信封规范（零业务版本号）**：
```text
aes256gcm:<key_id>:<base64url_raw(12-byte-nonce || ciphertext || 16-byte-gcm-tag)>
```
- **AAD（Additional Authenticated Data）**：强制绑定 `account_id + "|" + agent_address + "|" + network`，防止攻击者把账户 A 的密文挪到账户 B 解密使用。
- **启动自检**：`account-vault` 启动时若检测到 `sha256(AGENT_KEK) == sha256(VAULT_MASTER_KEK)`，立即 `Fatal` 退出并触发 P0 告警，杜绝密钥复用。

### 2.3 `vault` Schema 完整 PostgreSQL DDL

承接并升级自 [legacy-schema-ref/postgres/001_schemas_and_tables.sql](../legacy-schema-ref/postgres/001_schemas_and_tables.sql) 中原 `account.*` 表：

```sql
CREATE SCHEMA IF NOT EXISTS vault;

-- 1. 用户身份映射（替代旧 account.users）
CREATE TABLE IF NOT EXISTS vault.users (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    login_address  TEXT NOT NULL UNIQUE CHECK (login_address = lower(login_address)),
    privy_user_id  TEXT UNIQUE,
    role           TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. 一次性 SIWE Nonce（替代旧 account.siwe_nonces）
CREATE TABLE IF NOT EXISTS vault.siwe_nonces (
    nonce        TEXT PRIMARY KEY,
    address      TEXT NOT NULL CHECK (address = lower(address)),
    chain_id     INTEGER NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    consumed_at  TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vault_siwe_nonces_address_exp
    ON vault.siwe_nonces (address, expires_at DESC);

-- 3. 资金主账户与按需冲突隔离子账户（替代旧 account.accounts）
CREATE TABLE IF NOT EXISTS vault.accounts (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES vault.users(id) ON DELETE RESTRICT,
    account_type     TEXT NOT NULL CHECK (account_type IN ('funding', 'copy_isolated')),
    address          TEXT NOT NULL CHECK (address = lower(address)),
    privy_wallet_id  TEXT,
    derivation_index INTEGER NOT NULL DEFAULT 0 CHECK (derivation_index >= 0),
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reclaiming', 'retired')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (address, network),
    UNIQUE (user_id, account_type, derivation_index, network)
);
CREATE INDEX IF NOT EXISTS idx_vault_accounts_user_net
    ON vault.accounts (user_id, network, status);

-- 4. 资金划转与显式提现流水（替代旧 account.transfers，增加幂等键）
CREATE TABLE IF NOT EXISTS vault.transfers (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES vault.users(id) ON DELETE RESTRICT,
    idempotency_key  TEXT NOT NULL,
    transfer_type    TEXT NOT NULL CHECK (transfer_type IN ('deposit', 'internal_transfer', 'withdraw')),
    from_address     TEXT NOT NULL CHECK (from_address = lower(from_address)),
    to_address       TEXT NOT NULL CHECK (to_address = lower(to_address)),
    amount_usdc      NUMERIC(24, 6) NOT NULL CHECK (amount_usdc > 0),
    network          TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    status           TEXT NOT NULL CHECK (status IN ('pending', 'submitted', 'confirmed', 'failed')),
    tx_hash          TEXT,
    error_message    TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_vault_transfers_user_created
    ON vault.transfers (user_id, created_at DESC);

-- 5. 30 天无提币权限 API Agent 密钥表（替代旧 account.api_agents）
-- 注意：encrypted_private_key 必须使用 AGENT_KEK 加密（前缀 aes256gcm:<key_id>:）
CREATE TABLE IF NOT EXISTS vault.agent_keys (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id             UUID NOT NULL REFERENCES vault.accounts(id) ON DELETE RESTRICT,
    account_address        TEXT NOT NULL CHECK (account_address = lower(account_address)),
    network                TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    agent_address          TEXT NOT NULL UNIQUE CHECK (agent_address = lower(agent_address)),
    agent_name             TEXT NOT NULL,
    key_id                 TEXT NOT NULL,                  -- 与密文前缀中的 AGENT_KEK key_id 一致
    encrypted_private_key  TEXT NOT NULL CHECK (encrypted_private_key LIKE 'aes256gcm:%'),
    valid_until            TIMESTAMPTZ NOT NULL,
    status                 TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'revoked', 'expired')),
    fence_token            BIGINT NOT NULL DEFAULT 1,      -- 每次原子替换单调递增
    rotated_from_id        UUID REFERENCES vault.agent_keys(id) ON DELETE SET NULL,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vault_agent_keys_account_status
    ON vault.agent_keys (account_id, status);
CREATE INDEX IF NOT EXISTS idx_vault_agent_keys_active_expiry
    ON vault.agent_keys (valid_until ASC)
    WHERE status = 'active';
-- 同一账户同一网络在任意时刻最多只有 1 把 active Agent
CREATE UNIQUE INDEX IF NOT EXISTS uq_vault_agent_keys_one_active
    ON vault.agent_keys (account_id, network)
    WHERE status = 'active';

-- 6. 仅供 copy-engine 读取的最小暴露只读视图（L3 ↔ L4 零直连核心）
CREATE OR REPLACE VIEW vault.v_active_agent_keys AS
SELECT
    ak.id              AS agent_key_id,
    ak.account_id,
    ak.account_address,
    ak.network,
    ak.agent_address,
    ak.key_id,
    ak.encrypted_private_key,
    ak.valid_until,
    ak.fence_token,
    ak.updated_at
FROM vault.agent_keys ak
WHERE ak.status = 'active'
  AND ak.valid_until > NOW();

-- 最小权限授权（生产由运维脚本单独管理口令）
-- CREATE ROLE echelon_copy_agent_ro NOINHERIT LOGIN;
-- REVOKE ALL ON SCHEMA vault FROM PUBLIC;
-- GRANT USAGE ON SCHEMA vault TO echelon_copy_agent_ro;
-- REVOKE ALL ON ALL TABLES IN SCHEMA vault FROM echelon_copy_agent_ro;
-- GRANT SELECT ON vault.v_active_agent_keys TO echelon_copy_agent_ro;

-- 7. 30d Agent 自动续签租约与崩溃恢复暂存表
CREATE TABLE IF NOT EXISTS vault.agent_renew_leases (
    account_id               UUID PRIMARY KEY REFERENCES vault.accounts(id) ON DELETE RESTRICT,
    network                  TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')),
    phase                    TEXT NOT NULL CHECK (phase IN (
                               'idle', 'staged', 'approving', 'verifying', 'succeeded', 'failed'
                             )) DEFAULT 'idle',
    fence_token              BIGINT NOT NULL DEFAULT 0,
    lease_owner              TEXT,
    lease_expires_at         TIMESTAMPTZ,
    idempotency_key          TEXT,                         -- 确定性 privy-idempotency-key
    pending_agent_address    TEXT CHECK (pending_agent_address IS NULL OR pending_agent_address = lower(pending_agent_address)),
    pending_agent_name       TEXT,
    pending_key_id           TEXT,
    pending_ciphertext       TEXT CHECK (pending_ciphertext IS NULL OR pending_ciphertext LIKE 'aes256gcm:%'),
    pending_valid_until      TIMESTAMPTZ,
    attempts                 INTEGER NOT NULL DEFAULT 0,
    next_retry_at            TIMESTAMPTZ,
    last_error               TEXT,
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vault_agent_renew_leases_due
    ON vault.agent_renew_leases (phase, next_retry_at ASC)
    WHERE phase IN ('staged', 'approving', 'verifying', 'failed');
```

### 2.4 `VaultInternalService` Protobuf 契约

仅挂在 `account-vault:4202`（HMAC 强认证，绝不暴露至 L1）：
- `GetJwks(GetJwksRequest) returns (GetJwksResponse)`：导出双 `kid` RS256 公钥集。
- `IssueSiweNonce(IssueSiweNonceRequest) returns (IssueSiweNonceResponse)`：落库 `vault.siwe_nonces`。
- `VerifySiweAndIssueToken(VerifySiweAndIssueTokenRequest) returns (VerifySiweAndIssueTokenResponse)`：核销 nonce + 验签 EIP-4361 + 写/查 `vault.users` + `vaultcore` RS256 签发 JWT。
- `EnsureTradingAccounts(EnsureTradingAccountsRequest) returns (EnsureTradingAccountsResponse)`：幂等创建 Privy 托管钱包与初始 30d Agent。
- `ProvisionIsolatedAccount(ProvisionIsolatedAccountRequest) returns (ProvisionIsolatedAccountResponse)`：同币冲突时按需派生/分配 `copy_isolated` 子账户。
- `ReclaimIsolatedAccount(ReclaimIsolatedAccountRequest) returns (ReclaimIsolatedAccountResponse)`：由上层回收流程触发资金归集回 `funding` 主账户（供 `engine.reclaim_tasks` 幂等重试调用）。
- `ExecuteWithdraw(ExecuteWithdrawRequest) returns (ExecuteWithdrawResponse)`：强校验用户显式主钱包签名与 Withdraw Deny Policy 边界。
- `GetAgentHealth(GetAgentHealthRequest) returns (GetAgentHealthResponse)`：返回 `agent_address`、`valid_until`、`status`、`last_renew_error`（**契约层物理不包含密文或私钥**）。
- `ForceRotateAgent(ForceRotateAgentRequest) returns (ForceRotateAgentResponse)`：管理员排障用，走与自动巡检完全相同的 `agent_renew_leases` 暂存-幂等上链-原子替换协议。

### 2.5 `<3d` 巡检与 30d Agent 自动续签全协议

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> staged: 扫描 valid_until < now()+72h<br/>抢占租约(TTL=60s, fence_token+1)<br/>生成新密钥并落 pending_*
    staged --> approving: 带 privy-idempotency-key<br/>调用 Privy ApproveAgent
    approving --> verifying: 上游返回成功/超时/网络不确定
    verifying --> succeeded: 查链上 extraAgents 确认已生效<br/>WHERE fence_token=$tok 原子替换 active
    verifying --> failed: 确认为未生效/永久拒绝
    failed --> staged: 退避重试 (1m/5m/15m/1h)<br/>超 5 次告警 P1
    succeeded --> idle: 清理 pending_* 与 lease
```

**关键防重复上链与零中断规则**：
1. **巡检频率与窗口**：启动后每 `15m` 扫描一次 `vault.agent_keys WHERE status='active' AND valid_until < NOW() + INTERVAL '72 hours'`（只对仍有关联活跃跟单订阅或处于 `active` 的账户触发续签）。
2. **先落暂存再上链**：抢锁（`lease_expires_at = NOW() + 60s`，运行期每 `15s` 续租，同时 `fence_token = fence_token + 1`）后，**必须先在 PG 持久化 `pending_agent_address`、`pending_ciphertext`（`AGENT_KEK` 加密）、`pending_key_id`、`pending_valid_until` 与确定性 `idempotency_key = sha256(account_id || ":" || network || ":" || old_agent_key_id || ":" || date_bucket)`**，再发起外部 Privy/链上请求。
3. **崩溃接管零重复铸造**：若进程在 `approving` 期间被 `SIGKILL` 强杀，新实例抢占过期租约后，**严禁生成新私钥覆盖 `pending_*` 盲目重调**；必先以既有 `idempotency_key` 核查或查询 Hyperliquid `extraAgents(account_address)`：
   - 若链上已存在 `pending_agent_address` → 直接推进 `verifying → succeeded` 原子替换；
   - 若链上不存在且仍在安全窗口内 → 使用**完全相同的** `pending_*` 与 `idempotency_key` 重调 `ApproveAgent`。
4. **原子替换 `replaceActiveAgent`（严禁先删后建）**：在**单 PG 事务**内强带 `WHERE fence_token = $tok` 校验租约归属，将旧 `active` 置为 `superseded`，插入新 `active` 行（`rotated_from_id = old.id`, `fence_token = old.fence_token + 1`），同时置 `agent_renew_leases` 为 `succeeded` 并清空 `pending_*`。`copy-engine` 读取 `vault.v_active_agent_keys` 始终能看到一把有效密钥（平仓永不断档）。
5. **旧 Agent 宽限期清理**：旧 Agent 被替换为 `superseded` 后，待其上在途订单/心跳窗口过去（至少 `10m`）再异步清理（或等待自然 30d 过期）。
6. **优雅排空**：收 `SIGTERM` → `/readyz=503`（`/livez=200`）→ `preStop 5s` 摘流 → 停止巡检 ticker → `http.Server.Shutdown(drainCtx=40s)` 护航在途续签 → 对内存中的私钥字节切片执行 Go 1.21+ `clear(buf)` → 退出码 `0`。

### 2.6 `pkg/privy` RFC 8785 JCS + `ecdsa.SignASN1` 契约

`backend/pkg/privy/` 为纯协议库（**零依赖 `internal/`**），负责 Privy 服务端 Authorization Signature 与策略声明：

1. **规范化签名载荷（RFC 8785 JCS）**：
   ```go
   type AuthPayload struct {
       Method  string         `json:"method"`   // 大写 "POST" | "PUT" | "PATCH" | "DELETE"
       URL     string         `json:"url"`      // 完整 URL（含 query）
       Body    map[string]any `json:"body"`     // 请求体；空体使用空对象 {}
       Headers map[string]string `json:"headers"` // 含 privy-app-id 与 privy-idempotency-key（如有）
   }
   ```
   - 序列化时严格遵循 **RFC 8785 JSON Canonicalization Scheme（JCS）**：键按 UTF-16 code unit 字典序递归排序、无多余空白、数字按 ES6/IEEE 754 最短规范表示。
2. **签名算法**：
   - 对 JCS canonical UTF-8 字节串计算 `digest := sha256.Sum256(canonicalBytes)`；
   - 使用 P-256（`elliptic.P256()`）授权私钥执行 `derSig, err := ecdsa.SignASN1(rand.Reader, privKey, digest[:])`；
   - Base64 标准编码（`base64.StdEncoding.EncodeToString(derSig)`）填入请求头 `privy-authorization-signature`。
3. **必带请求头**：
   - `privy-app-id: <APP_ID>`
   - `privy-authorization-signature: <base64(DER)>`
   - `privy-idempotency-key: <deterministic_key>`（所有写操作与 `ApproveAgent` 强制携带）
4. **Withdraw Deny Policy 与 Key Quorum**：
   - 服务端创建/绑定托管钱包策略时声明式拒绝非用户显式主钱包签名的任何提现与转账调用（`action: "DENY"`, 仅放行 `approveAgent` 与约定 EIP-712 交易域）；
   - Golden Vector 单测：在 `backend/pkg/privy/privy_test.go` 固化一组官方/确定性输入输出，验证 JCS 规范化字节与 `ecdsa.VerifyASN1` 100% 通过。

### 2.7 `SecretBytes` 与 `slog` 全局脱敏规范

定义于 `backend/internal/platform/logging/`，全服务强制启用：
```go
type SecretBytes struct {
    buf []byte
}

func NewSecretBytes(src []byte) SecretBytes {
    cp := make([]byte, len(src))
    copy(cp, src)
    return SecretBytes{buf: cp}
}

func (s SecretBytes) Reveal(fn func(b []byte) error) error { return fn(s.buf) }
func (s SecretBytes) String() string                        { return "[REDACTED]" }
func (s SecretBytes) GoString() string                      { return "[REDACTED]" }
func (s SecretBytes) MarshalJSON() ([]byte, error)          { return []byte(`"[REDACTED]"`), nil }
func (s SecretBytes) LogValue() slog.Value                  { return slog.StringValue("[REDACTED]") }
func (s *SecretBytes) Clear() {
    clear(s.buf)
    s.buf = nil
}
```
**`slog` 全局脱敏 Handler 规则**：
1. **敏感 Key 名黑名单**（不区分大小写，包含匹配）：`secret`、`password`、`token`、`authorization`、`cookie`、`private_key`、`privy_key`、`kek`、`api_key`、`signature`、`ciphertext`、`encrypted_private_key`、`seed`、`mnemonic`。命中即统一替换为 `"[REDACTED]"`。
2. **正则抹除（对所有 string / error 属性值兜底）**：
   - 64 位十六进制私钥串：`(?i)\b0x[0-9a-f]{64}\b` → `"[REDACTED_HEX64]"`
   - JWT 三段式：`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+` → `"[REDACTED_JWT]"`
   - 自描述密文：`aes256gcm:[^\s"']+` → `"aes256gcm:[REDACTED]"`
3. **禁止直接打印 HTTP Request/Response Dump 或 `fmt.Printf("%+v", secretStruct)`**。

---

## 3. P1-4：持久化任务、动态配置热更新与运维告警（`ops` schema）

### 3.1 `ops` Schema 完整 PostgreSQL DDL

```sql
CREATE SCHEMA IF NOT EXISTS ops;

-- 1. 统一异步任务台账（覆盖回测、雷达复算、深度回溯、情报重抓、停跟单快轨等）
CREATE TABLE IF NOT EXISTS ops.async_tasks (
    task_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope                TEXT NOT NULL CHECK (scope IN (
                           'backtest', 'radar_rescore', 'decision_eval',
                           'intel_scrape', 'copy_stop', 'ch_archive', 'ai_research'
                         )),
    user_id              UUID,                         -- 系统级任务可为 NULL
    idempotency_key      TEXT NOT NULL,
    payload_sha256       CHAR(64) NOT NULL,            -- 校验同键不同参（防静默串单）
    status               TEXT NOT NULL CHECK (status IN (
                           'accepted', 'running', 'paused', 'succeeded', 'failed', 'cancelled'
                         )) DEFAULT 'accepted',
    progress_pct         SMALLINT NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
    progress_message     TEXT NOT NULL DEFAULT '',
    request_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb, -- 脱敏参数摘要
    result_summary_json  JSONB,
    error_code           TEXT,
    error_message        TEXT,
    config_digest        CHAR(64),                     -- 提交时冻结的配置摘要
    contract_digest      CHAR(16) NOT NULL,            -- 关联消息契约摘要
    owner_instance_id    TEXT,
    lease_expires_at     TIMESTAMPTZ,
    cancel_requested_at  TIMESTAMPTZ,
    trace_id             TEXT,
    attempts             INTEGER NOT NULL DEFAULT 0,
    started_at           TIMESTAMPTZ,
    completed_at         TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (scope, user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_ops_async_tasks_user_created
    ON ops.async_tasks (user_id, created_at DESC)
    WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ops_async_tasks_status_updated
    ON ops.async_tasks (status, updated_at DESC);

-- 2. 唯一事务型消息 Outbox（仅由 outbox-relay 进程 SKIP LOCKED 抢占投递 NATS）
CREATE TABLE IF NOT EXISTS ops.msg_outbox (
    event_id             UUID PRIMARY KEY,             -- 异步任务场景直接使用 task_id 作为 event_id（Nats-Msg-Id）
    stream_name          TEXT NOT NULL CHECK (stream_name IN (
                           'CMD_WORK', 'EXEC_FAST', 'EVT_DOMAIN', 'AUDIT_LOG', 'DLQ_EVENTS'
                         )),
    subject              TEXT NOT NULL,                -- 如 'cmd.radar.rescore' / 'fast.copy.urgent'
    contract_digest      CHAR(16) NOT NULL,            -- 消费者/中继按支持摘要隔离排水
    schema_fingerprint   CHAR(16) NOT NULL,            -- 规范化 proto 指纹
    content_type         TEXT NOT NULL DEFAULT 'application/x-protobuf',
    headers_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_pb           BYTEA NOT NULL,               -- 序列化 MessageEnvelope
    status               TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'dead')) DEFAULT 'pending',
    attempts             INTEGER NOT NULL DEFAULT 0,
    next_retry_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_by            TEXT,
    locked_at            TIMESTAMPTZ,
    sent_at              TIMESTAMPTZ,
    last_error           TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ops_msg_outbox_poll
    ON ops.msg_outbox (next_retry_at ASC, created_at ASC)
    WHERE status IN ('pending', 'sending');
CREATE INDEX IF NOT EXISTS idx_ops_msg_outbox_digest_status
    ON ops.msg_outbox (contract_digest, status);

-- 3. ClickHouse 冷归档 Outbox（支撑 duckdb CLI ZSTD-9 Hive Parquet 异步归档与校验）
CREATE TABLE IF NOT EXISTS ops.ch_archive_outbox (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ch_database        TEXT NOT NULL,
    ch_table           TEXT NOT NULL,
    partition_key      TEXT NOT NULL,                  -- 如 '202611'
    target_uri         TEXT NOT NULL,                  -- 归档 Hive Parquet 目标路径
    compression        TEXT NOT NULL DEFAULT 'zstd_9',
    status             TEXT NOT NULL CHECK (status IN (
                         'pending', 'exporting', 'verifying', 'manifest_committed', 'partition_dropped', 'failed'
                       )) DEFAULT 'pending',
    expected_rows      BIGINT,
    archived_rows      BIGINT,
    file_bytes         BIGINT,
    checksum_sha256    CHAR(64),
    attempts           INTEGER NOT NULL DEFAULT 0,
    next_retry_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error         TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (ch_database, ch_table, partition_key)
);

-- 4. 死信事件落盘表（MaxDeliver 超限、排水超时、人工 Term() 禁静默丢失）
CREATE TABLE IF NOT EXISTS ops.dead_letter_events (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id           UUID NOT NULL,
    original_stream    TEXT NOT NULL,
    original_subject   TEXT NOT NULL,
    consumer_name      TEXT NOT NULL,
    contract_digest    CHAR(16) NOT NULL,
    schema_fingerprint CHAR(16) NOT NULL,
    failure_reason     TEXT NOT NULL,
    deliver_count      INTEGER NOT NULL DEFAULT 0,
    headers_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_pb         BYTEA NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('open', 'replayed', 'ignored')) DEFAULT 'open',
    replayed_by        TEXT,
    replayed_at        TIMESTAMPTZ,
    resolution_note    TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (event_id, consumer_name)
);
CREATE INDEX IF NOT EXISTS idx_ops_dlq_status_created
    ON ops.dead_letter_events (status, created_at DESC);

-- 5. 动态运行时配置表（config_digest 不可变命名空间）
CREATE TABLE IF NOT EXISTS ops.runtime_configs (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    namespace             TEXT NOT NULL,               -- 如 'intel_scraper' / 'radar_worker' / 'decision_worker' / 'gateway_limits'
    config_digest         CHAR(64) NOT NULL,           -- value_json 规范化 JCS 的 SHA-256 hex
    apply_mode            TEXT NOT NULL CHECK (apply_mode IN ('config_hot_reload', 'code_release')),
    value_json            JSONB NOT NULL,
    is_active             BOOLEAN NOT NULL DEFAULT FALSE,
    status                TEXT NOT NULL CHECK (status IN ('staged', 'active', 'retired')) DEFAULT 'staged',
    description           TEXT NOT NULL DEFAULT '',
    approved_proposal_id  UUID,
    updated_by            TEXT NOT NULL,
    reason                TEXT NOT NULL DEFAULT '',
    activated_at          TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (namespace, config_digest)
);
-- 同一 namespace 下同一 apply_mode='config_hot_reload' 同时仅 1 条 active
CREATE UNIQUE INDEX IF NOT EXISTS uq_ops_runtime_configs_one_active_hot
    ON ops.runtime_configs (namespace)
    WHERE apply_mode = 'config_hot_reload' AND is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_ops_runtime_configs_ns_status
    ON ops.runtime_configs (namespace, status, created_at DESC);

-- 6. 运维告警账本（用于去重抑制、升级追踪与 Admin 后台审阅）
CREATE TABLE IF NOT EXISTS ops.alert_events (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    dedup_key        TEXT NOT NULL,                    -- 如 'disk_low:clickhouse:/var/lib/clickhouse'
    severity         TEXT NOT NULL CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
    source_service   TEXT NOT NULL,
    category         TEXT NOT NULL,                    -- 如 'trading' / 'vault' / 'storage' / 'dlq' / 'quota'
    title            TEXT NOT NULL,
    summary          TEXT NOT NULL,                    -- 严禁包含私钥/JWT/敏感载荷
    labels_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    status           TEXT NOT NULL CHECK (status IN ('firing', 'acknowledged', 'resolved')) DEFAULT 'firing',
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    suppressed_count INTEGER NOT NULL DEFAULT 0,
    last_notified_at TIMESTAMPTZ,
    acknowledged_by  TEXT,
    acknowledged_at  TIMESTAMPTZ,
    resolved_at      TIMESTAMPTZ,
    first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ops_alert_events_active_dedup
    ON ops.alert_events (dedup_key, status)
    WHERE status IN ('firing', 'acknowledged');
```

> **提示（系统任务幂等唯一性）**：Postgres `UNIQUE (scope, user_id, idempotency_key)` 默认对 `NULL != NULL`；若需保证系统级任务（`user_id IS NULL`）同样严格去重，建议在迁移中追加部分唯一索引：`CREATE UNIQUE INDEX IF NOT EXISTS uq_ops_async_tasks_sys_idem ON ops.async_tasks (scope, idempotency_key) WHERE user_id IS NULL;`。

### 3.2 单 PG 事务同写与 `<15ms` 异步提交契约

所有耗时操作（提交回测、触发雷达重算、停止跟单、触发情报重抓）一律禁止在 `gateway` HTTP 请求内同步等待业务完成，必须遵循：

1. **单事务原子写入**（经 L5 `UnitOfWork.RunInTx`，不暴露裸 `pgx.Tx`）：
```go
err := uow.RunInTx(ctx, func(tx model.TxRepo) error {
    task, dedup, err := tx.InsertAsyncTaskOrGet(ctx, model.AsyncTaskInsert{
        Scope:          scope,
        UserID:         userID,
        IdempotencyKey: idemKey,
        PayloadSHA256:  payloadHash,
        ConfigDigest:   activeConfigDigest,
        ContractDigest: contractDigest,
        TraceID:        traceID,
    })
    if err != nil {
        return err // 同键不同 payload_sha256 返回 ErrConflict
    }
    if dedup {
        receipt = toReceipt(task, true)
        return nil // 幂等命中，不重复插入 Outbox
    }
    if err := tx.InsertOutbox(ctx, model.OutboxMessage{
        EventID:           task.TaskID, // 复用 task_id 作为 Nats-Msg-Id
        StreamName:        streamName,
        Subject:           subject,
        ContractDigest:    contractDigest,
        SchemaFingerprint: schemaFP,
        PayloadPB:         envelopeBytes,
    }); err != nil {
        return err
    }
    receipt = toReceipt(task, false)
    return nil
})
```
2. **延迟目标**：`gateway` 到 PG 单事务提交完毕立即返回 `AsyncTaskReceipt{task_id, status: "accepted", deduplicated}`，**目标 P99 `< 15ms`**。
3. **停跟单独立快轨**：`StopSubscription` 投递 `EXEC_FAST` 流的 `fast.copy.urgent`，严禁混入 `CMD_WORK` 队列以免被回测/雷达重算阻塞。
4. **`outbox-relay` 唯一中继器**：
   - 全系统严禁各业务服务自行轮询 `ops.msg_outbox`。
   - `outbox-relay`（生产 `2` 副本 HA，`MaxConns=2`）周期执行抢占：
     ```sql
     UPDATE ops.msg_outbox
     SET status = 'sending',
         locked_by = $1,
         locked_at = NOW(),
         attempts = attempts + 1,
         updated_at = NOW()
     WHERE event_id IN (
         SELECT event_id
         FROM ops.msg_outbox
         WHERE (
                 (status = 'pending' AND next_retry_at <= NOW())
              OR (status = 'sending' AND locked_at < NOW() - INTERVAL '30 seconds')
               )
           AND contract_digest = ANY($2::char(16)[])
         ORDER BY created_at ASC
         LIMIT 100
         FOR UPDATE SKIP LOCKED
     )
     RETURNING *;
     ```
   - 携带 `Nats-Msg-Id: <event_id>` 发布至 JetStream，收 `PubAck` 后回写 `status='sent', sent_at=NOW()`。
   - **NATS 闪断闭环**：`<2m` 内未收 `PubAck` 保留退避重投（由 JetStream `Duplicates:2m` 内存窗口去重零重零丢）；`>2m` 超越内存去重窗时靠 Outbox 留存绝不丢单，极罕见重复投递由消费者幂等主键（`cloid`/PG 唯一键/CH `LIMIT 1 BY`）终极收口。
   - **死信落盘**：超出最大投递次数或破坏性契约排水超时时，写入 `ops.dead_letter_events`（禁静默丢弃）并触发 P1 告警。

### 3.3 动态配置热更新 vs 代码发布隔离

**铁律：严禁“代码升级 + 热参数变更”双轨并发**。凡代码依赖新参数/新权重/新 Schema，一律走 `code_release`。

| 维度 | `config_hot_reload`（纯参数/Prompt 热更新） | `code_release`（代码级双容器热升级） |
| --- | --- | --- |
| **适用范围** | 采集源启停/轮询频率/线程数、情报别名权重、Gemini 模型名/温度/Prompt、告警阈值、限流阈值、Shadow 目标摘要 | 资金公式、下单/止损状态机、签名逻辑、新依赖字段、PG/CH DDL 变更、协议契约不兼容变动 |
| **数据隔离** | 同 `namespace` 原子切 `is_active=TRUE`；保留历史 `config_digest` 行便于秒级回滚 | **按 `config_digest` 不可变命名空间隔离**：Expand 写入新 digest，旧镜像固定读旧 digest |
| **生效机制** | 写 `ops.runtime_configs` + 同事务发 `evt.config.updated`（辅以 **`30s` 兜底轮询**）→ 进程内 `atomic.Pointer[RuntimeConfig].Store(newCfg)` 零重启切换 | 新镜像启动时按环境变量 `REQUIRED_CONFIG_DIGEST` 强校验 PG 存在且合法；**缺失或校验失败 `/readyz` 保持 `503` 阻断接流** → 双容器排水自毁旧镜像 → Contract 清理旧 digest |
| **在途安全性** | 在途请求持旧 `*RuntimeConfig` 指针运行至结束，**零撕裂、零锁竞争** | 旧容器处理旧 digest，新容器处理新 digest，彻底消除双轨撕裂 |
| **非法值防护** | 写入前 + 消费端均运行强类型 Schema 校验；消费端校验失败**保留旧指针**并触发 `P1` 告警 | 启动即 fail-closed（`503`），CI/滚动脚本自动回滚上一镜像 |

**L3 热更新代码范式**：
```go
var currentCfg atomic.Pointer[RuntimeConfig]

func (w *Worker) reloadConfig(ctx context.Context, ns string) error {
    raw, err := w.model.GetActiveRuntimeConfig(ctx, ns)
    if err != nil {
        return err
    }
    parsed, err := parseAndValidateConfig(raw.ValueJSON)
    if err != nil {
        w.alerter.FireP1(ctx, "config_reload_invalid:"+ns, err.Error())
        return err // 保留旧 pointer 不覆盖
    }
    parsed.Digest = raw.ConfigDigest
    currentCfg.Store(parsed)
    return nil
}
```

### 3.4 Webhook 异常告警（Telegram / 飞书）与防风暴去重

#### 3.4.1 事件分级矩阵
| 级别 | 响应 SLA | 推送渠道 | 典型事件与触发阈值 |
| :---: | :---: | --- | --- |
| **`P0`（Critical）** | 立即（`≤1m`） | Telegram + 飞书（`@all` 加急） | `account-vault` 启动发现 `AGENT_KEK == VAULT_MASTER_KEK`；实盘 `copy-engine` `SIGKILL` 对账出现未知仓位差；`agent_keys` 距过期 `<12h` 仍续签失败；CH 磁盘剩余 `<8%`；PG 连接池连续 `>90%` 达 `30s` |
| **`P1`（High）** | `≤5m` | Telegram + 飞书 | Agent `<3d` 续签连续失败 `5` 次；CH 磁盘剩余 `<15%`；`ops.dead_letter_events` 新增；`outbox-relay` 积压 `>500` 条或最老消息 `>60s`；双容器排水超时强杀；`trade-collector` 最后一次 `PrepareBatch` 重试 3 次失败；动态配置热更新校验失败 |
| **`P2`（Warning）** | `≤30m` | 飞书汇总（或静音 Telegram） | 情报源连续抓取失败 `≥5` 次；Gemini 上游 `429/5xx` 错误率 `>10%`；单用户触发日配额耗尽高频告警；`gateway` P99 延迟突破阈值 |
| **`P3`（Info）** | 工作时间汇总 | 飞书低优群 | 提案审批通过开始发布、`code_release` 双容器滚动完成/自动回滚摘要、CH 月分区冷归档完成 |

#### 3.4.2 统一脱敏告警信封与模板
- **强制脱敏**：告警文本拼接前必过 `logging` 脱敏规则；**严禁**出现私钥、JWT、密文、`privy_authorization_signature`、用户完整邮箱/原始敏感载荷。
- **Telegram Bot API**：`POST https://api.telegram.org/bot<TOKEN>/sendMessage`（`parse_mode: HTML`，限制长度 `≤4000` 字符）。
- **飞书 Webhook**：`POST <FEISHU_WEBHOOK_URL>`，使用 `interactive` 卡片按级别着色（`P0: red`、`P1: orange`、`P2: yellow`、`P3: blue`），可选 HMAC-SHA256 签名（`timestamp + "\n" + secret`）。
- 模板必含：`severity`、`service`、`title`、`summary`、`dedup_key`、`occurrence_count`、`suppressed_count`、`trace_id`（如有）、`timestamp (UTC)`。

#### 3.4.3 防风暴去重与抑制策略（Valkey + PG 双保险）
1. **确定性指纹**：`dedup_key = "<category>:<source_service>:<reason_or_resource>"`（例如 `dlq_new:copy-engine:fast.copy.urgent`、`disk_low:clickhouse:/var/lib/clickhouse`）。
2. **冷却抑制窗（Valkey `alert:cool:<dedup_key>`）**：
   - `P0`：冷却窗 **`2m`**（未恢复则每 **`10m`** 升级重推一次，附累计 `suppressed_count`）
   - `P1`：冷却窗 **`10m`**（未恢复则每 **`30m`** 提醒一次）
   - `P2`：冷却窗 **`30m`**
   - `P3`：冷却窗 **`60m`**
   - 抑制期间**不丢事件**：原子更新 PG `ops.alert_events` 的 `occurrence_count += 1`、`suppressed_count += 1`、`last_seen_at = NOW()`。
3. **全局发送限速**：令牌桶 `alert:global_rate` 上限 **`20` 条/分钟**（单渠道 `10` 条/分钟），防止雪崩时被 Telegram/飞书 `429` 封禁；超限告警按优先级排队，优先保障 `P0` 穿透。
4. **恢复合并**：故障恢复时触发 `resolved` 通知，将 `ops.alert_events` 置 `status='resolved', resolved_at=NOW()` 并清理冷却窗，附总持续时长与总触发次数。
5. **降级兜底**：Webhook 网络不可达时，仅记录脱敏错误日志并保留 `ops.alert_events` 状态（`Admin` 后台轮询/推送流仍可见），严禁告警失败反过来阻塞实盘跟单或金库主链路。

---

## 4. Phase 1~3 实施与验收清单

| 阶段 | 本规范对应交付项 | 关键自动化验收标准 |
| --- | --- | --- |
| **Phase 1：契约与迁移** | ① `proto/echelon/{common,public,app,admin,internal,stream}/` 完整定义<br>② `goose` 创建 `vault.*`（含 `vault.v_active_agent_keys` 视图）与 `ops.*`（6 表 + 系统任务部分唯一索引）<br>③ `sqlc` 生成强类型查询至 `internal/model/internal/sqlcdb` | `buf lint`、`buf breaking`、`goose up/validate`、`sqlc vet`、`scripts/check-no-version.sh` 全绿 |
| **Phase 2：底座与金库** | ① `pkg/privy`（RFC 8785 JCS + `ecdsa.SignASN1`）+ Golden Vector<br>② `internal/platform/logging`（`SecretBytes` + 全局脱敏）<br>③ `internal/services/vault`（`vaultcore` 隔离 + 双 `kid` JWKS + 暂存先落库续签 + `clear(buf)`）<br>④ `internal/model/{pg,valkey,mq}` | Golden Vector 字节级通过；模拟 `approving` 阶段强杀重启后不重复铸造私钥、原子替换成功；`vault` 启动若 `AGENT_KEK == VAULT_MASTER_KEK` 立即拒绝；`go test -race ./...` 全绿 |
| **Phase 3：网关与运维闭环** | ① `internal/controller/streamcore` + Connect Streaming + `/ws/stream`<br>② `gateway` 完整 8 层拦截器（RS256/RBAC/HMAC/`protovalidate`/Valkey 回测锁/UTC 日配额）<br>③ `outbox-relay`（`SKIP LOCKED` + `contract_digest` 过滤）<br>④ `ops.runtime_configs` `atomic.Pointer` 热更新 + `code_release` `config_digest` 启动阻断 + Telegram/飞书防风暴告警 | ① `app` 请求禁带 `user_id`、`web` Origin 调 `admin` 必 `403`、WS URL `?token=` 必 `400`；② `prompt_cache` 命中时 Gemini 配额计数零变化；③ `SubmitBacktestJob` 单事务落两表 P99 `<15ms` 且重复键幂等；④ 模拟 100 条同 `dedup_key` 告警风暴仅发首条 + 汇总计数；⑤ `gateway` `SIGTERM` 推送 `ReconnectSoon` 且 `/livez=200`、`/readyz=503` 平滑排水 `exit 0` |
