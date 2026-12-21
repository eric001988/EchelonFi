# EchelonFi（雁阵）· 0.0.2 架构诊断与重构方案

> **文档定位**：以 `0.0.1` 封存终版（分支 `0.0.1`，标签 `v0.0.1-final`）为唯一起点独立演进，此后与 `0.0.1` 永不合并；所有内部功能版本划分从 `0.0.2` 零起点重新统一定名。基于真实全栈代码与 [雁阵系统0.0.2.xmind](./%E9%9B%81%E9%98%B5%E7%B3%BB%E7%BB%9F0.0.2.xmind) 规划导图，完成**代码对齐完善、现状架构总结、8 大架构问题诊断（附源码证据）以及 0.0.2 目标架构与分阶段重构方案**。
>
> **评估基准日期**：2026-12-21 ｜ **基准提交**：`v0.0.1-final`（`8b6d1a2`）

---

## 核心结论速览

| 优先级 | 编号 | 问题摘要 | 核心风险 |
| :---: | :---: | --- | --- |
| **P0** | P0-1 | `ingest-service` 与 `data-center-service` 割裂 | 实盘漏单盲区（Top 30 / 10 地址上限）、重启失聪、双写切片表、主/测试网错位 |
| **P0** | P0-2 | 客户端与管理后台混排、无统一网关、鉴权缺口 | 越权调用高危管理端点、Gemini API 账单被刷爆、不具备生产部署形态 |
| **P0** | P0-3 | 跟单引擎串行消费与串行遍历订阅者 | 严重队头阻塞：平仓/减仓被慢开仓堵死、后续用户触发 30s 陈旧丢单 |
| **P1** | P1-1 | 模型动态价格风险区间未贯通至下单算法 | `maxOpenSlippageBps` 仍退化为静态映射，且实盘 `20%` 单笔上限与回测不一致 |
| **P1** | P1-2 | 账户托管与资金链路运维断点 | 30 天 Agent 到期无自动续期、子账户回收无重试、多锦鲤持仓归属仅存内存 |
| **P1** | P1-3 | ClickHouse `FINAL` 全表扫描与磁盘治理缺失 | 千万级数据下 `/v1/sync/status` 易打满 CPU/OOM，剩余磁盘 ~26G 无告警 |
| **P1** | P1-4 | 编排硬编码、任务易失与管理后台能力缺口 | `dev-all.ts` 写死本机路径、长任务重启即丢、缺少动态配置与统一队列/告警 |
| **P2** | P2-1 | AI 研究中心未自动闭环 + 历史技术债 | 雷达/决策规则迭代仍靠脚本触发、单机 JSONL 缓存（注：废弃代码与 3 处旧测试类型债已在 `0.0.1` 封存时清零） |

---

## 一、对 `雁阵系统0.0.2.xmind` 的代码对照、纠偏与补充

已同步更新 [雁阵系统0.0.2.xmind](./%E9%9B%81%E9%98%B5%E7%B3%BB%E7%BB%9F0.0.2.xmind)（含两张画布：`系统全景（代码完善版）` 与 `0.0.2 问题诊断与重构方案`，并标注 `已落地` / `部分落地` / `0.0.2规划` 标签）。主要差异对照如下：

| 导图模块 | 0.0.1 真实代码状态 | 对照结论与完善说明 |
| --- | --- | --- |
| **客户端 · WebPC** | 已落地，但与后台混排在 `apps/panel`（`:5180`）的 7 个 Tab | 补充：**主资金账户直连 + 冲突按需隔离**、**回测独立风控参数与实盘一键互同步**、**真模型实时盲跟对比/暂停/逐笔提示词详情**、**实时资金总览条**；待建：**多链（BSC/ETH）USDC 跨链入金** |
| **管理后台 · Admin** | 半成品（仅有规则集列表、提案审批、状态/日志只读视图） | 需与客户端拆分为独立入口并补 RBAC；待建：**统一任务队列**、**采集器参数热更新**、**模型管理（切换/成本/报错监控）**、**异常与磁盘告警** |
| **数据中心 vs 交易中心** | `data-center-service (:4108)` 同时承担了全量采集与数据补齐；另存在 `ingest-service (:4101)` | **导图遗漏了 `ingest-service (:4101)`**；需将「交易采集插件（4108）」「实时信号网关（4101）」「统一数据与知识中心（PG/CH/Redis/22 份 LLM Wiki）」明确分层 |
| **情报中心** | 已在 `intel-service (:4104)` 落地 | 补充：**4 线程 `worker_threads` 抓 11 大免 Key 源**、**8 分类 × 656 别名映射**、**宏观风险指标（F&G 等）**、**原文库与匿名脱敏视图物理隔离** |
| **锦鲤雷达** | 已在 `whale-radar-service (:4103)` 落地 | 补充：**四大反作弊检测器**、**近 7 天 ≥20 笔活跃硬门槛**、**保守/均衡/激进风格打标**、**内置常驻增量结算调度器（`RadarRescoreScheduler`）** |
| **决策助手 & 决策模型** | 合并在 `decision-service (:4105)` + `@echelonfi/decision-core` | 补充：**零前视点时数据源（CH + 20m 热窗）**、**版本化 Skill 路由**、**371 币种匿名化静态安检门**、**37 列对话落盘与前向 Shadow**；差距：**尚未输出动态价格风险区间** |
| **跟单引擎 vs 账户服务** | **职责归属错位** | 原导图把「开仓/平仓/跟单/停单」挂在账户服务下，实际全部由 `copy-engine-service (:4106)` 执行；`account-service (:4102)` 专职 **SIWE/JWKS 鉴权、Privy 托管钱包、30 天无提币 Agent、划转与显式签名提现** |
| **研究中心** | `ai-research-service (:4107)` 已落地基础能力 | 已有：**组合模拟回测、三分区防泄漏验证 + Sealed Holdout 物理唯一锁、事后归因、Wiki API**；差距：**创建研究 Agent 自动迭代雷达/决策助手尚未闭环** |

---

## 二、当前 0.0.1 系统架构全景总结

### 2.1 现状全栈架构图

```mermaid
flowchart TB
  subgraph Client["终端交互层"]
    PANEL["apps/panel (:5180)\n客户端与管理后台 7 Tab 混排\n(Vite 开发反代转发)"]
  end

  subgraph Services["8 大独立微服务 (TypeScript / Fastify)"]
    ING["ingest-service (:4101)\nHL WS 信号接入\n(仅 Top30 / 10 地址)"]
    ACC["account-service (:4102)\nSIWE / JWKS / Privy 钱包\n30d 无提币 Agent / 提现"]
    RAD["whale-radar-service (:4103)\n反作弊 + 风格标签\n内置常驻结算调度器"]
    INT["intel-service (:4104 · 常驻)\n4 线程 11 源情报采集\n8 分类 × 656 别名"]
    DEC["decision-service (:4105)\nSkill 路由 / 匿名安检门\n37 列落盘 / 前向 Shadow"]
    ENG["copy-engine-service (:4106)\n串行信号消费 / 下单 / 止损\n按需冲突隔离 / 对账"]
    RES["ai-research-service (:4107)\n回测(内存任务) / Holdout 锁\nShadow 汇总 / Wiki API"]
    DC["data-center-service (:4108 · 常驻)\n4 分片 WS 全量 371 永续\nK线 / 资金费 / 按需补齐"]
  end

  subgraph Shared["4 大共享包 (packages/*)"]
    CORE["@echelonfi/decision-core"]
    CON["@echelonfi/contracts"]
    SDK["@echelonfi/hl-sdk"]
    KIT["@echelonfi/service-kit"]
  end

  subgraph Storage["存储与知识基座"]
    PG[("PostgreSQL 18 (:15432)\n6 Schemas")]
    CH[("ClickHouse 24.8 (:18123)\nechelonfi + echelonfi_raw")]
    RD[("Redis 7 (:16379)\nStreams 总线 + 缓存")]
    WIKI["docs/llm-wiki/\n22 份匿名 Markdown"]
  end

  subgraph Ext["外部生态依赖"]
    HL["Hyperliquid 主/测网"]
    PRV["Privy 嵌入式钱包"]
    GEM["Gemini API"]
    SRC["11 大免 Key 情报源"]
  end

  PANEL --> ING & ACC & RAD & INT & DEC & ENG & RES & DC
  HL --> DC & ING
  SRC --> INT
  PRV --> ACC
  GEM --> DEC & RES
  ING -->|"重复写切片"| CH
  ING --> RD
  DC --> CH & PG
  INT --> CH & PG
  RAD --> CH & PG & RD
  DEC --> CORE & INT & CH & PG
  ENG --> RD & ACC & DEC & HL & PG & CH
  RES --> CORE & CH & PG & WIKI
  RES -->|"ensure-coverage"| DC
  ACC --> PG & HL
  ING & ACC & RAD & INT & DEC & ENG & RES & DC -.-> CON & KIT
  DC & ING & ACC & ENG & RAD -.-> SDK
```

### 2.2 实盘信号处理现状与阻塞点

```mermaid
sequenceDiagram
  participant HL as "Hyperliquid WS"
  participant ING as "ingest-service (:4101)"
  participant RD as "Redis Streams"
  participant ENG as "copy-engine (:4106)"
  participant DEC as "decision-service (:4105)"
  participant GEM as "Gemini API"

  HL->>ING: "成交事件 (Top30 / 最多10地址)"
  ING->>RD: "XADD whale-fills"
  RD->>ENG: "单循环串行 XREADGROUP"
  loop "串行遍历订阅者 (队头阻塞点)"
    ENG->>DEC: "open/add 同步等待裁决"
    DEC->>GEM: "真实调用 1.5~5s (上限90s)"
    GEM-->>DEC: "概率与风险分"
    DEC-->>ENG: "decisionOutcome"
    ENG->>HL: "IOC 下单 + 挂原生止损"
  end
  Note over RD,ENG: "紧随其后的平仓/减仓与后续用户开仓均被堵死"
```

### 2.3 当前 0.0.1 的核心优势
1. **严格零前视（Point-in-Time）与匿名化防泄密**：实盘与回测共用 `@echelonfi/decision-core`，配备 371 币种动态匿名安检门和 `sealed_holdout` 物理唯一锁。
2. **非托管资金安全边界清晰**：0 Privy MAU 按需开户、默认主资金账户直连 + 同币冲突按需隔离子账户、30 天无提币 API Agent、提现强制主钱包显式签名。
3. **数据自给与常驻采集**：`data-center-service (:4108)` 与 `intel-service (:4104)` 独立常驻，`whale-radar-service (:4103)` 内置常驻结算调度器，历史回测实现本地优先与按需补齐入库。

---

## 三、8 大架构问题深度诊断与解决方案

### 【P0-1】实时信号接入层割裂：漏单盲区、重启失聪、重复写库与网络错位

- **现象与风险**：跟单组合总数超过 10 位锦鲤或交易冷门/HIP-3 币种时直接漏单；重启 `ingest-service` 后实盘彻底收不到信号；双服务同时向 ClickHouse 写入同一切片表增加合并压力；测试网实盘跟主网锦鲤时无法匹配。
- **源码证据**：
  - [ingest-service/src/config.ts](file:///Users/qwusr/Documents/EchelonFi/services/ingest-service/src/config.ts#L37-L64)：默认监听 `mainnet`，`topCoinsLimit` 仅 `30`，`maxUserFillsWhales` 硬编码为 `10`。
  - [hl-official-ws-provider.ts](file:///Users/qwusr/Documents/EchelonFi/services/ingest-service/src/providers/hl-official-ws-provider.ts#L191)：`this.userFillsWhales = [...this.whitelistedWhales].slice(0, this.maxUserFillsWhales)` 直接截断超额地址。
  - [ingest-service/src/index.ts](file:///Users/qwusr/Documents/EchelonFi/services/ingest-service/src/index.ts#L87-L92)：启动仅读环境变量 `INGEST_WHITELIST_WHALES`，未从 PG `engine.subscriptions` 自动恢复活跃锦鲤。
  - [ingest-pipeline.ts](file:///Users/qwusr/Documents/EchelonFi/services/ingest-service/src/pipeline/ingest-pipeline.ts#L91-L95)：重复向 `echelonfi.hl_market_trades_slice` 入队写库。
  - [copy-engine.ts](file:///Users/qwusr/Documents/EchelonFi/services/copy-engine-service/src/engine/copy-engine.ts#L1085)：按 `fill.network` 匹配订阅，无法区分「主网信号网」与「测试网执行网」。
- **解决方案**：
  1. **收口切片落库**：关闭 `ingest-service` 对 `hl_market_trades_slice` 的写入，统一由 `data-center-service (:4108)` 4 分片负责全量 371+ 永续切片。
  2. **自动恢复活跃监听**：`ingest-service` 启动时从 PG `engine.subscriptions` 查询全部 `status = 'active'` 的去重锦鲤地址，并每 30s 增量对账热更新。
  3. **多连接池突破上限**：按每连接 ≤ 10 个 `userFills` 分片建立 WS 连接池（或直接消费 `data-center-service` 全量 371 币切片流按订阅集合过滤作为兜底）。
  4. **分离网络维度**：订阅表与事件契约显式拆分 `signalNetwork`（默认 `mainnet`）与 `executionNetwork`（`mainnet` / `testnet`），打通测试网跟主网锦鲤演练链路。

---

### 【P0-2】安全与权限边界缺失：前后台混排、无统一网关、高危接口裸奔

- **现象与风险**：普通用户与管理员共用前端入口，依赖 Vite 开发代理无法直接上生产；多微服务写接口与 Gemini 计费接口缺少鉴权、归属校验与限流，存在越权操控和账单风险。
- **源码证据**：
  - [App.tsx](file:///Users/qwusr/Documents/EchelonFi/apps/panel/src/App.tsx#L12-L30) 与 [vite.config.ts](file:///Users/qwusr/Documents/EchelonFi/apps/panel/vite.config.ts#L28-L37)：7 个 Tab 混排，Vite 代理直通 8 个微服务端口。
  - [copy-engine-service/src/config.ts](file:///Users/qwusr/Documents/EchelonFi/services/copy-engine-service/src/config.ts#L72-L74)：开发模式默认 `requireAuth = false`。
  - [apps/panel/src/api/services.ts](file:///Users/qwusr/Documents/EchelonFi/apps/panel/src/api/services.ts#L504-L528)：`engineApi` 调用未透传 Bearer JWT。
  - [decision-service/src/routes.ts](file:///Users/qwusr/Documents/EchelonFi/services/decision-service/src/routes.ts#L706-L726) 与 [data-center-service/src/routes.ts](file:///Users/qwusr/Documents/EchelonFi/services/data-center-service/src/routes.ts)：Skill 创建/激活、同步触发等接口缺少管理员鉴权；回测任务接口缺少并发锁与配额控制。
- **解决方案**：
  1. **双端分离**：拆分为面向用户的 **WebPC 客户端**（开户/资金/锦鲤/回测/跟单）与仅限内部/管理员访问的 **Admin 管理后台**（治理/模型/采集/运维）。
  2. **引入统一 API Gateway / BFF**（Caddy/Nginx 或轻量化 Fastify 网关）：统一暴露单一入口、集中校验 `account-service` JWKS JWT、区分 `role: user | admin`，消除生产对 Vite 代理的依赖。
  3. **全链路默认开启鉴权与限流**：前端 `engineApi` / `researchApi` 统一注入 Bearer Token；对触发 Gemini 调用的异步回测接口增加单用户并发锁（同时最多 1 个活跃任务）与每日调用配额上限。

---

### 【P0-3】跟单引擎存在严重的「队头阻塞（Head-of-Line Blocking）」

- **现象与风险**：多人同时跟随同一活跃锦鲤时，串行等待 Gemini 响应（1.5~5s，防挂死上限 90s）会令排在后面的用户超过 `maxSignalAgeMs`（30s）被跳过，**更危险的是紧随其后的其他用户「平仓/减仓」高优指令也被阻塞**，放大亏损。
- **源码证据**：
  - [stream-consumer.ts](file:///Users/qwusr/Documents/EchelonFi/services/copy-engine-service/src/engine/stream-consumer.ts#L159-L190)：消息循环内逐条 `await this.engine.processWhaleFill(event)`。
  - [copy-engine.ts](file:///Users/qwusr/Documents/EchelonFi/services/copy-engine-service/src/engine/copy-engine.ts#L1145-L1157)：`for (const sub of shuffledSubs) { await this.executeSignalForSubscription(...); }` 串行执行所有订阅者。
- **解决方案**：
  1. **快慢双通道隔离**：拆分 `reduce / close / flip-close` 进入独立高优先级免决策执行队列，永远抢占优先执行，绝不被任何开仓或模型调用阻塞。
  2. **按账户分组并发扇出**：同一账户串行（防同币仓位竞态），跨用户并发派发执行，将吞吐从线性叠加改为并发受控。
  3. **信号级客观评估复用**：同一锦鲤同笔信号的客观市场/锦鲤/情报特征构造只执行一次，再按各用户不同的组合敞口与风险偏好并行完成裁决。

---

### 【P1-1】决策模型「动态价格风险区间」与下单算法尚未真正贯通

- **现象与风险**：虽然执行层已具备单边滑点护栏与防飞刀下限，但模型尚未真正输出动态价格容忍区间 `maxOpenSlippageBps`，仍按 `riskLevel` 静态映射；同时实盘硬编码 `maxSingleMarginRatio: 0.2` 与回测口径存在隐性差异。
- **源码证据**：
  - [copy-engine.ts](file:///Users/qwusr/Documents/EchelonFi/services/copy-engine-service/src/engine/copy-engine.ts#L98-L121)：`resolveEffectiveOpenSlippageBps` 已预留 `maxOpenSlippageBps`，缺失时退化为 `30 / 50 / 80 bps`。
  - [decision-service/src/routes.ts](file:///Users/qwusr/Documents/EchelonFi/services/decision-service/src/routes.ts#L636-L663)：返回响应尚未包含由模型直接产出的 `maxOpenSlippageBps`。
  - [CopyPage.tsx](file:///Users/qwusr/Documents/EchelonFi/apps/panel/src/pages/CopyPage.tsx#L318)：实盘创建订阅硬编码 `maxSingleMarginRatio: 0.2`。
- **解决方案**：
  1. 在 `@echelonfi/decision-core` 新版问题集中增加结构化的「相对追价容忍档位（如 `0.3% / 0.5% / 1.0% / 1.5% / 拒绝`）」，直接输出 `maxOpenSlippageBps` 透传给跟单引擎。
  2. 积攒足够前向 Shadow 样本后，通过管理后台完成精修策略集（`0.0.2-refined`）灰度切流。
  3. 将 `maxSingleMarginRatio` 暴露为统一风控配置或常量，确保实盘与回测口径完全一致。

---

### 【P1-2】账户托管与资金链路存在运维断点

- **现象与风险**：API Agent 30 天到期后没有自动续签机制，实盘下单将突然全拒；冲突子账户平仓后回收资金是“发后即忘”，网络抖动会导致资金滞留；主账户共享多锦鲤持仓归属仅存内存，重启后难精准恢复。
- **源码证据**：
  - [copy-engine.ts](file:///Users/qwusr/Documents/EchelonFi/services/copy-engine-service/src/engine/copy-engine.ts#L1430-L1438)：`void this.accountSignerProvider.reclaimIsolatedAccount(...).catch(...)` 仅记录告警无持久化重试。
  - [copy-engine.ts](file:///Users/qwusr/Documents/EchelonFi/services/copy-engine-service/src/engine/copy-engine.ts#L589-L631)：`followerPositions` 依赖内存 Map，重启后只能按单账户整仓快照重建。
- **解决方案**：
  1. 在 `account-service` 增加每日巡检调度器：对剩余有效期 `< 3 天` 的活跃跟单账户自动静默续签 API Agent。
  2. 在 PG 新增 `engine.reclaim_tasks` 待回收状态表，由定时 `reconciler` 自动重试直至确认资金划回主资金账户。
  3. 在 PG 新增 `engine.position_allocations` 持仓归属表，持久化每个订阅认领的币种、方向与数量，重启后精确还原。

---

### 【P1-3】ClickHouse 大表 `FINAL` 查询性能隐患与磁盘治理压力

- **现象与风险**：状态接口对 5 张千万级潜力大表并发执行 `SELECT count() ... FINAL`，随着数据积累会严重拖垮 ClickHouse CPU/内存甚至触发 OOM；当前本机磁盘剩余约 `26 GB`，缺乏容量预警与自动清理。
- **源码证据**：
  - [data-center-service/src/routes.ts](file:///Users/qwusr/Documents/EchelonFi/services/data-center-service/src/routes.ts#L152-L183)：`hl_market_trades_slice FINAL`、`hl_candles FINAL`、`hl_funding_rates FINAL`、`hl_trader_fills FINAL`、`hl_trader_position_snapshots FINAL` 并发全表归并统计。
- **解决方案**：
  1. 去除 `/v1/sync/status` 中的 `FINAL` 全表扫描，改为读取 ClickHouse `system.parts` 元数据行数（或轻量增量汇总表/水位线），降至毫秒级响应、零全表 IO。
  2. 增加基于 `system.disks` 的磁盘水位监控（空闲 `< 15%` 告警并支持按优先级收紧低价值切片 TTL）。
  3. 在逻辑与接口上把「采集器插件（HL / 未来其他交易所）」与「统一只读数据查询与按需补齐层」进一步解耦。

---

### 【P1-4】运维编排、任务易失与管理后台能力缺口

- **现象与风险**：编排脚本写死本机绝对路径不利于多人协作与部署；回测/回溯/复算等长任务状态散落各服务内存，重启即丢；采集参数与模型切换依赖改 env 重启，缺少后台运维手段与告警。
- **源码证据**：
  - [scripts/dev-all.ts](file:///Users/qwusr/Documents/EchelonFi/scripts/dev-all.ts#L11)：`const REPO_ROOT = '/Users/qwusr/Documents/EchelonFi';` 硬编码路径。
  - [copy-backtest-jobs.ts](file:///Users/qwusr/Documents/EchelonFi/services/ai-research-service/src/copy-backtest-jobs.ts#L95)：仅存内存 `Map<string, JobRecord>`（最多 20 条、30 分钟过期）。
- **解决方案**：
  1. 将 `dev-all.ts` 改为通过 `import.meta.url` 动态推导仓库根目录；服务器部署采用 PM2 / systemd / Docker Compose 统一托管与日志轮转。
  2. 在 PG 建立 `ops.async_jobs` 统一持久化任务表（或基于 Redis 引入 BullMQ），把回测、深度回溯、雷达复算、研究实验统一接入管理后台「任务队列」，支持进度持久化与历史回查。
  3. 在 PG 建立 `ops.runtime_configs` 动态配置表，支撑管理后台「采集器管理」（数据源启停/抓取频率/线程数）与「模型管理」（切换模型/Shadow 目标版本/阈值）热更新，并补齐 Webhook（Telegram/飞书）异常告警。

---

### 【P2-1】AI 研究中心尚未自动化闭环 + 历史技术债

- **现象与风险**：当前雷达与决策 Skill 迭代（评估、调优、Wiki 更新）仍依赖人工跑脚本；离线缓存使用本地单机 JSONL 文件，不利于并发或长期扩容（注：`0.0.1` 封存前已剔除废弃代码并修复 3 处旧测试类型债）。
- **源码证据**：
  - [research-agents.ts](file:///Users/qwusr/Documents/EchelonFi/services/ai-research-service/src/research-agents.ts)：仍面向早期排行榜模型。
  - `.cache/gemini-decision-cache.jsonl`：本地文件已达 ~5.7MB，多进程并发写风险高。
- **解决方案**：
  1. 0.0.2 重构研究编排器：当新采集数据达到阈值时，自动拉起「研究 Agent + 独立评审 Agent + Sealed Holdout 门禁」，自动更新 LLM Wiki 并在管理后台生成一键审批切流单。
  2. 将离线模型缓存迁入 PG 或 ClickHouse 表，替代单机 `.jsonl` 文件。
  3. 持续收敛历史排行榜评分兼容路径，保持全仓 `typecheck` 零错误。

---

## 四、0.0.2 目标架构蓝图

```mermaid
flowchart TB
  subgraph Clients["双端独立前端"]
    WEB["WebPC 客户端\n(普通用户 · 极简跟单/回测)"]
    ADM["Admin 管理后台\n(RBAC · 治理/模型/采集/任务/告警)"]
  end

  subgraph GW["统一接入层"]
    APIGW["API Gateway / BFF\n(JWKS JWT · RBAC · 限流 · 并发锁)"]
  end

  subgraph Core["业务与策略微服务层"]
    SIG["信号路由网关 (ingest:4101)\nPG 自动恢复订阅 + 多 WS 分片\nsignalNetwork/executionNetwork 解耦"]
    ACC["账户与资金 (account:4102)\nSIWE / Privy / 30d Agent 自动续期"]
    RAD["锦鲤雷达 (radar:4103)\n反作弊 + 常驻增量结算"]
    DEC["决策服务 (decision:4105)\n动态价格风险区间 + Shadow 切流"]
    ENG["跟单引擎 (engine:4106)\n快车道(平仓豁免) + 并发扇出\n持仓归属表 + 回收重试队列"]
    RES["AI 研究中心 (research:4107)\n研究 Agent 自动闭环 + 持久化回测"]
  end

  subgraph Collectors["独立常驻采集插件层"]
    DC["交易采集中心 (data-center:4108)\nHL 4 分片 + 未来多渠道插件"]
    INT["情报采集中心 (intel:4104)\n4 线程 + 动态源配置热更新"]
  end

  subgraph Data["统一数据与运维基座"]
    PG[("PostgreSQL 18\n业务 + ops.async_jobs\nops.runtime_configs + position_allocations")]
    CH[("ClickHouse 24.8\n元数据统计 + 磁盘监控告警\n脱敏视图 + 决策缓存")]
    RD[("Redis 7\n快慢双轨 Streams + 分布式锁")]
    WIKI["LLM Wiki 知识库"]
  end

  WEB & ADM --> APIGW
  APIGW --> SIG & ACC & RAD & DEC & ENG & RES & DC & INT
  SIG --> RD
  RD -->|"高优快车道 + 并发开仓池"| ENG
  ENG --> DEC & ACC & PG & CH
  RES --> DC & DEC & RAD & PG & CH & WIKI
  DC & INT --> CH & PG
  RAD --> CH & PG & RD
  ACC --> PG
```

---

## 五、0.0.2 分阶段实施路线图与验收标准

| 阶段 | 核心交付范围 | 关键验收标准 |
| --- | --- | --- |
| **0.0.2-a<br>安全与实盘可靠性加固** | 修复 `P0-1`、`P0-2`、`P0-3`；修复 `dev-all.ts` 硬编码路径；修复 ClickHouse `FINAL` 查询 | ① 重启 `ingest` 后自动恢复全部活跃锦鲤且支持 >10 位无漏单；② 测试网可稳定跟主网锦鲤；③ 生产/默认强制 JWT + RBAC，客户端与后台入口分离；④ 模拟 20 人并发订阅时平仓指令 `< 1s` 优先执行不被开仓阻塞；⑤ `/v1/sync/status` 响应 `< 50ms` |
| **0.0.2-b<br>产品化后台与资金/算法闭环** | 完成 `P1-1`、`P1-2`、`P1-3`、`P1-4` | ① 模型输出真实 `maxOpenSlippageBps` 并被跟单算法执行；② 精修策略集（`0.0.2-refined`）完成后台灰度切流评估；③ 模拟 Agent `<3d` 到期自动续签、隔离子账户回收断网重试成功、重启后持仓归属完整还原；④ 上线 `ops.async_jobs` 统一任务队列、`ops.runtime_configs` 动态配置与 Admin 后台（采集器/模型/队列/磁盘告警） |
| **0.0.2-c<br>研究自动化与多渠道扩展** | 完成 `P2-1` 与扩展能力 | ① 一键/增量定时触发研究 Agent → 独立评审 → Sealed Holdout 门禁 → 更新 Wiki → 生成审批切流单；② 模型离线缓存入库 PG/CH；③ `tsc --noEmit -p tsconfig.test.json` 0 错误；④ 按需接入多链 USDC 入金与其他交易所采集插件 |
