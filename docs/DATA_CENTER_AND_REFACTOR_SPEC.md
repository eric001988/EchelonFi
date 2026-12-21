# EchelonFi 本地数据中心与全面重构架构规范（Phase 1）

> **文档状态**：Phase 1 红队一审全量闭环修订稿（待 `@arch-reviewer` 复审定稿）  
> **版本**：v2.1-revised  
> **日期**：2026-12-19  
> **负责人**：`dc-architect`（数据中心与数据库架构师）  
> **协同文档**：`docs/KOI_RADAR_V2_DESIGN.md`、`docs/DECISION_BOT_V2_SKILLS_DESIGN.md`  
> **基础设施基线**：PostgreSQL `18.3`（`127.0.0.1:15432`）、ClickHouse `24.8.14.39`（`127.0.0.1:18123 / 19000`）、Redis `7-alpine`（`127.0.0.1:16379`）、Node `v24.6.0` + Yarn `1.22` + 纯 TypeScript

---

## 目录

1. [重构目标与最高红线](#一重构目标与最高红线)
2. [现有基座盘点与结构性缺口](#二现有基座盘点与结构性缺口)
3. [上游数据源实证调研结论（一手机器实测）](#三上游数据源实证调研结论一手机器实测)
4. [本地数据中心切片采集策略与限速预算](#四本地数据中心切片采集策略与限速预算)
5. [ClickHouse 幂等建表 DDL 草案（v2 宽表与安全视图）](#五clickhouse-幂等建表-ddl-草案v2-宽表与安全视图)
6. [PostgreSQL 幂等建表 DDL 草案（平滑增量迁移）](#六postgresql-幂等建表-ddl-草案平滑增量迁移)
7. [点时查询契约（Point-In-Time Query Contract）与防未来函数机制](#七点时查询契约point-in-time-query-contract与防未来函数机制)
8. [本地 LLM Wiki 架构与自动编译校验规范](#八本地-llm-wiki-架构与自动编译校验规范)
9. [Phase 2–5 服务边界、数据流图与演进路线](#九phase-25-服务边界数据流图与演进路线)
10. [跨团队接口与字段对齐清单](#十跨团队接口与字段对齐清单)

---

## 一、重构目标与最高红线

### 1.1 业务重构目标

1. **彻底摆脱对 Hyperliquid 官方排行榜的依赖**：建设本地数据中心，直接从 Hyperliquid 公开成交切片中持续自主发现真实活跃交易者，补全其 90 天成交、资金费收支、非资金费出入金账本及定时持仓浮亏快照，为锦鲤雷达 V2 的反作弊与样本外（OOS）筛选提供高信噪比底座。
2. **形成「交易切片 + 行业/媒体情报 + 用户操作日志 + 模型分析记录」统一本地数据集**：所有实时运行和离线研究均基于本地数据库同一套 Schema 与点时查询接口，消除「线上与回测两套口径」的偏差。
3. **支撑多套决策 Skill / Prompt Assembler 的多轮科学迭代与知识沉淀**：完整落盘每一次决策的特征快照、命中 Skill 版本、匿名化 Prompt、模型原始响应与事后 `1h / 4h / 24h / 平仓` 归因标签，自动编译沉淀为本地 LLM Wiki（`docs/llm-wiki/`），实现「数据 → 假设 → 调优 → 盲测 → 知识沉淀」闭环。

### 1.2 架构最高红线

1. **绝对零未来函数（Zero Look-Ahead Bias）**：在任意决策时刻 `asOfMs`，所有市场 K 线、资金费、交易者历史成交、持仓快照、行业/媒体新闻与宏观指数，均必须在数据库查询层和领域内核层**双重强制截断**，严禁泄露任何 `> asOfMs` 或尚未完成收盘/尚未到达本地的数据。
2. **严格匿名化防 LLM 历史记忆泄露**：行业/媒体新闻原文、标题、URL、真实币种名、真实地址、绝对日期、绝对价格均物理隔离在审计层，通过只读匿名化视图与确定性规则标签供决策层消费，杜绝大模型通过具体事件描述识别历史日期。
3. **现有核心业务表零破坏**：已运行并存有数据的 `account.*`、`engine.*` 物理表保持零破坏兼容；既有 `radar.whales`、`decision.decisions` 仅允许增量追加可选列与放宽枚举，不删除已有历史对照样本。
4. **工程简洁与真实可落地**：所有数据源选型与同步速率基于本机真实接口实测，拒绝未验证的纸上谈兵 API；外部数据只在采集入口校验一次，内部靠类型系统与数据库约束流转。

---

## 二、现有基座盘点与结构性缺口

通过对仓库 `infra/postgres/init/001_schemas_and_tables.sql`、`infra/clickhouse/init/001_tables.sql`、`services/ingest-service/src/`、`services/intel-service/src/` 及运行中容器（只读巡检）的全面盘点，现状如下：

### 2.1 PostgreSQL 现状（18.3，5 Schema / 17 表）

| Schema | 现有表清单 | 当前存量行数 | 重构策略 |
| :--- | :--- | ---: | :--- |
| `account` | `users` (10), `accounts` (32), `api_agents` (12), `transfers` (23), `siwe_nonces` (13) | 90 | **绝对冻结，零改动** |
| `engine` | `subscriptions` (8), `signals` (15), `orders` (21), `executions` (15) | 59 | **结构零改动**；仅异步旁路写 `user_operation_logs` |
| `radar` | `whales` (68), `whale_model_versions` (6) | 74 | 保留旧 68 条作对照基准；新增 `trader_candidates`、`filter_rulesets` |
| `decision` | `decisions` (122) | 122 | 保留旧表；新增 `prompt_skills` 注册表并追加可选关联列 |
| `research` | `backtest_runs` (5), `whale_backtest_metrics` (270), `research_proposals` (5), `research_experiments` (5), `testnet_replay_runs` (2) | 287 | 保留旧表；新增 `experiment_rounds` 管理多轮调优与 Holdout 锁 |
| `data_center` | *（不存在）* | 0 | **新建独立 Schema**：`sync_watermarks`、`slice_universe_coins` |

### 2.2 ClickHouse 现状（24.8.14.39，2 表 + 只读研究账号）

| 现有表 | 引擎 | 当前行数 | 占用空间 | 时间跨度 | 盘点发现与结构性缺口 |
| :--- | :--- | ---: | ---: | :--- | :--- |
| `echelonfi.market_fills` | `MergeTree` | `468,932` | `26.68 MiB`（约 `59 B/行`） | `20.5h`（58 币种，22,137 去重地址） | ① 使用普通 `MergeTree`，WS 重连首包快照会造成重复行；② 缺少预计算 `notional_usd` 与 `taker_address`/`maker_address`；③ 无 TTL 自动淘汰策略 |
| `echelonfi.market_snapshots` | `MergeTree` | `12,391` | `477.46 KiB`（39 币种） | `20.0h` | 仅存 60s 轮询的 `metaAndAssetCtxs`，无多周期 K 线、无历史资金费、无新闻/宏观情绪 |

> 现有权限设计 `echelon_research_ro`（`GRANT SELECT ON echelonfi.*`）良好，重构后继续保留并复用，同时为决策层增设脱敏只读视图 `v_intel_media_anonymized`。

### 2.3 `ingest-service` 与 `intel-service` 现状缺口

1. **`ingest-service`（端口 `4101`）**：
   - 已有：`HlOfficialWsProvider` 订阅 Top 50 永续 `trades` + 最多 10 个白名单 `userFills`，经 `ClickHouseMarketFillWriter`（1s/200 行批写）落盘 `market_fills`，白名单成交去重后推送至 `REDIS_STREAMS.WHALE_FILLS`。
   - 缺口：无切片币种锚定管理；未区分 WS 首包历史快照与实时成交；无多周期 K 线（`15m/1h/4h`）、历史资金费、交易者历史成交/账本/资金费/持仓快照的统一调度与限速同步器；无水位线表支撑断点续传。
2. **`intel-service`（端口 `4104`）**：
   - 已有：每 60s 调用 `metaAndAssetCtxs` 写入 `market_snapshots` 和 Redis 热键。
   - 缺口：**完全没有行业/媒体新闻源与宏观情绪采集**；`getGlobalRisk()` 中 `inMacroEventWindow` 硬编码 `false`；无双时间戳防前视机制，无匿名化事件分类标签。

---

## 三、上游数据源实证调研结论（一手机器实测）

为确保 Phase 2–4 架构零纸上谈兵，已在隔离目录通过低并发只读 TypeScript 探针（`probe_hl_ws_trades.ts`、`probe_hl_rest_apis.ts`、`probe_media_sources.ts`、`probe_media_extra.ts`、`probe_media_backfill.ts`）对全部上游接口进行实测验证。

### 3.1 Hyperliquid 市场集中度与公开 WS `trades` 实测

1. **全网永续合约分布（`metaAndAssetCtxs` 实测）**：
   - 全网 `universe` 共 `235` 个合约，其中在交易（未下架）**`178` 个**；24h 总名义成交额 **`$61.72 亿`**，总未平仓合约（OI）**`$61.48 亿`**。
   - **帕累托切片证据**：
     - **Top 25 币种**占全网成交额 **`98.26%`**；
     - **Top 30 币种**占全网成交额 **`98.66%`**、占全网 OI **`95.01%`**；
     - Top 50 币种占全网成交额 `99.37%`（边际仅增 `0.71%`，却增加大量低流动性长尾噪音）。
   - **结论**：默认数据切片定为 **Top 30 动态核心池**（固定核心 15 币 + 动态高成交/高 OI 补齐至 30 + 白名单锦鲤在持仓位动态置顶），以极小带宽和存储换取 98.7% 全网真实流动性。

2. **公开 WS `trades` 频道 30 秒实测（订阅 Top 30 币种）**：
   - 吞吐统计：`30.00s` 共收 `264` 条 WS 消息、`1,452` 笔成交（含订阅首包快照）、网络带宽仅 **`13.27 KB/s`**；结合本地 ClickHouse 现有 `20.5h` 全网实测（`468,932` 笔，均速 `6.35 trades/s`，峰值约 `20–50 trades/s`），稳态日增量约 `55 万–250 万行`，按 `~59 B/行` 压缩估算，**每天仅占 `35–150 MB` 磁盘**。
   - **双边地址完整率**：`users: [buyer, seller]` 字段非空且为合法 EVM 地址比例 **`1,452 / 1,452`（100.00%）**。
   - **零排行榜自主发现能力**：仅 **30 秒**即发现 **`499` 个去重地址**（349 buyer / 272 seller），其中单笔名义额 `>= $1,000` 为 `120` 个、`>= $10,000` 为 `13` 个；同时在 30 秒内即暴露 7 个高频做市/机器人（单地址最高 30 秒成交 `168` 笔）。
   - **Taker/Maker 零消耗推断**：实测样本确认 `trades` 中 `side: 'B'` 表示买方主动吃单（`users[0]` 为 Taker、`users[1]` 为 Maker），`side: 'A'` 表示卖方主动吃单（`users[1]` 为 Taker、`users[0]` 为 Maker）。无需调 REST 即可在流式入库时直接派生 `taker_address` 与 `maker_address`。
   - **关键坑点（实测发现）**：订阅 `trades` 瞬间 HL 会下发各币种最近一笔/若干笔历史成交快照（冷门币实测滞后达 `65 分钟`）。因此：① 落盘必须用 `ReplacingMergeTree` 幂等去重；② 必须标记 `is_ws_snapshot`；③ 实时跟单信号触发必须过滤 `fill_time_ms >= wsSubscribedAtMs - 10_000`。

3. **20.5 小时真实全网成交地址漏斗实证（基于本地 `market_fills` 468,932 笔）**：
   - 总去重地址：**`22,137` 个**（共 `937,864` 边次）。
   - **高频/做市商（20.5h 成交 `> 500` 边次）**：仅 **`303` 个地址（1.37%）**，却制造了 **`613,116` 边次（占全网 65.37%）**！
   - **尘埃散户（单笔最大名义额 `< $1,000`）**：**`14,844` 个地址（67.06%）**。
   - **宽口径候选（3–500 边次且最大单笔 `>= $1,000`）**：`5,113` 个；**黄金中低频大额候选（5–300 边次且最大单笔 `>= $2,000`）**：**`3,268` 个（14.76%）**。
   - **结论**：通过公开切片 SQL 漏斗即可一步剔除 `85%+` 噪音地址，零排行榜即可稳定产出数千级高质量候选池。

### 3.2 Hyperliquid REST 历史接口实测结论与硬边界

| 接口 (`POST /info`) | 实测耗时 | 单次返回上限 | 实测历史覆盖边界 | 关键原生字段 | 架构级发现与避坑对策 |
| :--- | :---: | :---: | :--- | :--- | :--- |
| `candleSnapshot` (`15m`) | `1272ms` | `5,000` 根 | **仅保留最近 `~52.07 天`**（实测 `T-90d~T-60d` 返回 `0` 条！） | `t, T, s, i, o, h, l, c, v, n` | **重大边界！** 历史冷启动超过 52 天的回测段无法从 HL 拉到 `15m`，需优雅降级 `15m=null`（持续本地归档后可突破 52 天）；另实测 `T = t + intervalMs - 1`，落库统一规范 `close_time_ms = t + intervalMs` |
| `candleSnapshot` (`1h`) | `302ms` | `5,000` 根 | **单次直出 `208.29 天`** | 同上 | 1 次请求即覆盖半年以上，冷启动开销极低 |
| `candleSnapshot` (`4h`) | `1009ms` | `5,000` 根 | **单次直出 `365 天`（2,191 根）** | 同上 | 1 次请求覆盖全年，极适合长期趋势结构分析 |
| `fundingHistory` | `266ms` | `500` 条（`~20.8d`） | 支持 `startTime = last.time + 1` 正向翻页至 `90d+` | `coin, fundingRate, premium, time` | 90 天仅需 5 次请求/币；保留 `premium` 溢价率字段作为拥挤度辅助信号 |
| `userFillsByTime` | `843ms` | `2,000` 条/页（官方总上限 `10,000` 条） | 近 `10,000` 笔成交 | `coin, px, sz, side, time, startPosition, dir, closedPnl, hash, oid, crossed, fee, tid, feeToken, twapId`（+ 可选 `builderFee`） | **两大重大发现**：① 同一账户 30 天内 `aggregateByTime=false` 打满 2000 条仅覆盖 13 天，而 **`aggregateByTime=true` 仅 1,143 条覆盖全月且完整保留全部 15 个字段**（含 `startPosition`/`crossed`/`dir`/`feeToken`），故回溯默认开启 `aggregateByTime=true`；② 成交中混有 Spot 现货（如 `@272`、`dir='Sell'`）与 HIP-3 永续（如 `xyz:AMD`），落库必须拆分 `market_type` 与 `dex` 字段防污染！ |
| `clearinghouseState` | `930ms` | 实时快照 | **无历史回溯能力** | `marginSummary`, `crossMarginSummary`, `withdrawable`, `assetPositions[]`（含 `szi, entryPx, unrealizedPnl, liquidationPx, marginUsed, leverage, cumFunding`）, `time` | 只能从数据中心启动后定时采样积累；回测中无历史快照时段强制返回 `null`，**严禁用最新状态回填历史** |
| `userNonFundingLedgerUpdates` | `623ms` | 按时间窗口分页 | 实测 180 天完整返回（71 条） | `time, hash, delta{type, token, amount, usdcValue, fee, ...}`（含 `deposit/withdraw/send/spotTransfer/liquidation/...`） | 精准剥离出入金计算真实净值（TWR）与识别强平事件 |
| `userFunding` | `543ms` | `500` 条/页 | 支持正向翻页 `90d+` | `time, hash, delta{type:'funding', coin, usdc, szi, fundingRate, nSamples}` | **高价值补充接口**：直接提供账户每小时每币种资金费收支，支撑反作弊精准计算「资金费收益 / 交易净利比」 |

### 3.3 行业与媒体新闻 / 宏观情绪免费免 Key 源实测矩阵

本机网络实测 14 个候选源，**如实区分可用与不可用，剔除所有需 Key 或超时的源**：

#### A. 实测稳定可用（100% 免 Key、HTTP 200）

| 数据源 | 接入类型 | 实测耗时 | 时间戳格式与精度 | 历史回溯能力 | 数据定位与用途 |
| :--- | :---: | :---: | :--- | :--- | :--- |
| **Alternative.me Fear & Greed** | JSON API | `1374ms` | Unix 秒级（`00:00:00 UTC` 日度定点） | **支持 `limit=0` 拉全量历史**（实测 120 天完整） | 宏观市场恐慌/贪婪情绪（历史回测与实盘全覆盖） |
| **Binance CMS Public Announcements**（`catalogId=48/49/161`） | JSON API | `1032ms` | **Unix 毫秒级 `releaseDate`** | **支持翻页回溯数千条历史**（上新 2323 / 重要新闻 4570 / 下架 456） | 交易所上下架、监管制裁、平台风控重大公告（历史回测与实盘全覆盖） |
| **CoinDesk RSS** | RSS XML | `836ms` | RFC2822 UTC（精确到秒） | 滚动窗口（15 条） | 英文主流权威加密与政策新闻（实时积累） |
| **Cointelegraph RSS** | RSS XML | `882ms` | RFC2822 UTC（精确到秒） | 滚动窗口（30 条） | 英文突发加密/监管/交易所动态（实时积累） |
| **The Block RSS** | RSS XML | `1197ms` | RFC2822 UTC（精确到秒） | 滚动窗口（20 条） | 英文机构/链上/黑客事件深度快讯（实时积累） |
| **Decrypt RSS** | RSS XML | `926ms` | RFC2822 UTC（精确到秒） | 滚动窗口（37 条） | 英文加密安全事件与宏观动态（实时积累） |
| **Blockworks RSS** | RSS XML | `<1.5s` | RFC2822 UTC（精确到秒） | 滚动窗口（50 条） | 英文宏观/ETF/机构资金流向新闻（实时积累） |
| **DL News RSS** | RSS XML | `<1.5s` | RFC2822 UTC（精确到秒） | 滚动窗口（40 条） | 英文 DeFi/安全漏洞/监管深度报道（实时积累） |
| **Odaily RSS** | RSS XML | `377ms` | RFC2822 GMT（精确到秒） | 滚动窗口（10 条高频快讯） | 中文极速行业快讯（需 3 分钟高频轮询防漏） |
| **PANews RSS** | RSS XML | `1588ms` | RFC2822 GMT（精确到秒） | 滚动窗口（100 条） | 中文行业快讯与深度事件（实时积累） |
| **WuBlockchain Substack RSS** | RSS XML | `<1.5s` | RFC2822 GMT（精确到秒） | 滚动窗口（20 条） | 中文/亚洲监管与大额交易所异动（实时积累） |
| **DefiLlama Chain TVL / CoinGecko Global** | JSON API | `860–2543ms` | 日度/实时 Unix 秒级 | DefiLlama 支持全量历史 | 辅助宏观流动性指标（低频每日同步） |

#### B. 实测不可免 Key / 不可达（剔除出默认配置）

- **CryptoCompare News API v2 & CoinDesk Data API**：实测均返回 **`HTTP 401 ("API key required")`**，不再作为免 Key 主源；保留 Adapter 扩展口，用户若自行配置免费 Key 可按需开启。
- **BlockBeats Open API / RSS & Odaily JSON API**：本机网络返回 `fetch failed` / `terminated` / `404`，不纳入默认主源（中文快讯由实测 `377ms 200 OK` 的 Odaily RSS + PANews RSS + WuBlockchain RSS 稳定承担）。
- **GDELT 2.0 Doc API**：本机直连 `12s` 超时，不纳入默认主源。

> **历史回测覆盖边界诚实声明**：部署前的历史冷启动回测窗口（如 `T-90d ~ T-0d`）天然只拥有可回溯源的数据（**Alternative.me F&G 完整 90 天 + Binance 重大公告/上下架完整 90 天**），RSS 滚动新闻为 0 条；特征层显式输出 `mediaCoverageMode: 'macro_and_exchange_only' | 'full_rss_and_macro'`，**严禁事后爬取或补填历史新闻以防引入隐蔽未来函数**。自 Phase 2 部署上线 `T+0` 起，9 个 RSS 源按双时间戳实时积累，持续扩充全量新闻本地数据集。

---

## 四、本地数据中心切片采集策略与限速预算

### 4.1 币种切片策略（动态 Top 30 核心池）

1. **四层币种纳管机制**（存储于 PG `data_center.slice_universe_coins`）：
   - **`core_anchor`（15 个永久锚定核心币）**：`BTC`（**强制永久基准，用于计算相对强弱 RS**）、`ETH`、`SOL`、`HYPE`、`XRP`、`DOGE`、`BNB`、`SUI`、`ADA`、`LTC`、`AVAX`、`LINK`、`AAVE`、`UNI`、`ARB`。
   - **`dynamic_top30`（动态补齐至 30 个）**：每日 UTC `00:05` 调一次 `metaAndAssetCtxs`，剔除已下架币，按 `dayNtlVlm` 与 `openInterest * markPx` 排名补足至 30 个活跃永续币种。
   - **`whale_position_pinned`（白名单持仓置顶）**：若白名单锦鲤当前持仓或近 7 天活跃交易某非 Top 30 币种，自动动态加入 K 线/资金费/WS 订阅池，确保白名单信号零漏采。
   - **`candidate_backfill_pinned`（冷启动候选池活跃非 Top 30 币种补采，预算上限 `+30 币`）**：解决候选交易者 90 天历史成交中含非 Top 30 / HIP-3 币种导致的 K 线缺口（见第 4.6 节 Stage 4C）。总在线订阅池软上限 `60` 币（核心 30 + 置顶 <= 30）。
2. **禁止全量 178 币全采**：后 148 个冷门币仅占全网 `1.34%` 成交额；超预算极冷门或已下架币种在评估/回测中执行显式覆盖率硬门槛（见 4.6 节），严禁回测中临场撞 HL REST 触发 429。

### 4.2 多周期 K 线与资金费同步策略

| 数据类 | 覆盖范围 | 冷启动回溯深度 | 稳态增量频率 | 防前视入库约束 |
| :--- | :--- | :--- | :--- | :--- |
| **`hl_candles` (`15m`)** | Top 30 + Pinned（含 `BTC`） | 最近 `50 天`（匹配 HL `5000` 根上限） | 每 `5 分钟` 追平 | **仅写入 `close_time_ms <= nowMs - 2000` 的已收盘完结 K 线**（`is_closed = 1`），绝不落盘跳动中的未收盘 K 线 |
| **`hl_candles` (`1h`)** | Top 30 + Pinned（含 `BTC`） | 最近 `180 天`（1 次请求/币） | 每 `15 分钟` 追平 | 同上，`close_time_ms = open_time_ms + 3_600_000` |
| **`hl_candles` (`4h`)** | Top 30 + Pinned（含 `BTC`） | 最近 `365 天`（1 次请求/币） | 每 `30 分钟` 追平 | 同上，`close_time_ms = open_time_ms + 14_400_000` |
| **`hl_funding_rates`** | Top 30 + Pinned | 最近 `90 天`（5 页/币） | 每小时 `:02` 分增量拉取 | 记录真实结算 `funding_time_ms` 与 `premium` |

### 4.3 零排行榜三级交易者发现漏斗、逆向分段回溯与唯一写入口径

为彻底解决正向拉取打满 10k 丢近端、低频限价大户被误杀以及 REST/WS 口径混写问题，三方统一采用**三级漏斗（L1 → L2 → L3）+ 逆向分段回溯 + 唯一聚合写入口径**：

1. **L0 实时切片落盘**：WS 订阅 Top 30 `trades` 持续批量写入 `hl_market_trades_slice`（每 `1s` 或 `500` 行刷盘）。
2. **L1 零 REST SQL 漏斗（与 `KOI_RADAR_V2_DESIGN.md` 第 3.2 节逐项 100% 统一，每 `15 分钟` 运行一次）**：
   - 在 ClickHouse 中扫描近 `24h`（`is_ws_snapshot = 0`）`hl_market_trades_slice`，双边展开聚合 6 项流式特征：`fill_count_24h`（$N_{\text{fill}}$）、`active_minutes_24h`（$M_{\text{act}} = \text{uniqExact}(\text{intDiv}(\text{fill\_time\_ms}, 60000))$）、`distinct_coins_24h`（$C_{\text{24h}}$）、`total_notional_usd_24h`（$V_{\text{24h}}$）、`max_single_notional_usd`（$V_{\max}$）、`taker_ratio_24h`（$R_{\text{taker}}$）。
   - **明确取消 `taker_ratio_24h >= 0.20` 硬卡**，采用三方统一 L1 硬过滤规则（任一命中即标 `excluded_pre_filter`，冷却 14 天，零 REST 消耗）：
     - **尘埃散户过滤**：`max_single_notional_usd < 1000 AND total_notional_usd_24h < 5000`；
     - **明显做市/高频过滤（防误杀大单扫簿与低频限价大户）**：
       - `active_minutes_24h >= 90`；**OR**
       - `active_minutes_24h >= 35 AND fill_count_24h >= 400`；**OR**
       - `active_minutes_24h >= 20 AND distinct_coins_24h >= 8 AND (1 - taker_ratio_24h) >= 0.85`（多币种持续挂单矩阵）。
     - *防误杀保障*：瞬间扫簿大单（3 分钟拆 85 笔但 $M_{\text{act}}=3$）与低频限价建仓大户（$M_{\text{act}} \le 10$ 即使 $R_{\text{taker}}=0$）均 **100% 放行**。
   - 按 `KOI_RADAR_V2` 第 3.2 节公式计算 `priority_score`（0–100）写入 PG `radar.trader_candidates`（初始状态 `discovered`）。
3. **L2 轻检剪枝（与 `KOI_RADAR_V2` 第 3.3 节 100% 统一，仅 `2–3` 次 REST / 地址，过滤 ~80% 劣质候选节省深度配额）**：
   - 按 `priority_score DESC` 消费队列，仅发起轻量体检：
     1. `userFills({ user, aggregateByTime: true })`（最新 1 页至多 2,000 笔，检查跨度、返佣率、日均操作与完结轮次）；
     2. `clearinghouseState({ user })`（检查永续净值、保证金占用、浮亏、持仓数与多空净 Delta）；
     3. **按需补查 `userAbstraction`（结果 24h 缓存）+ `spotClearinghouseState`**：仅当 `perpAccountValue < 10,000`（排查 Unified Account 现货 USDC）或持有永续空头名义 `>= $10,000`（排查站内期现套利）时调用。
   - **Unified Account 有效净值防洗白铁律（已通过一手实测确认）**：
     - 实测确认 `unifiedAccount` 有持仓时 **`spotUSDC.hold === clearinghouseState.marginSummary.accountValue`**（`0xcf90cfec`/`0x2cc122c2`/`0x89c3f959` 均精确一致），而普通账户（`account_abstraction !== 'unifiedAccount'`）Spot USDC 与永续物理隔离，**绝对不可**混入永续净值；
     - **零双算精确公式**：
       - 普通独立账户（`account_abstraction NOT IN ('unifiedAccount', 'portfolioMargin')`）：**`effective_account_value = account_value`**（严禁将闲置 Spot USDC 加入分母稀释永续浮亏率！）；
       - 统一/组合保证金账户（`account_abstraction IN ('unifiedAccount', 'portfolioMargin')`）：`spot_usdc_available_usd = greatest(spot_usdc_usd - spot_usdc_hold_usd, 0)`，**`effective_account_value = account_value + spot_usdc_available_usd`**（空仓且无挂单时自然退化为 `spot_usdc_usd`）；
       - **双层防稀释浮亏率**：同时落盘账户级 `unrealized_pnl_ratio = total_unrealized_pnl / greatest(effective_account_value, 1)` 与永续保证金级 **`perp_unrealized_pnl_ratio = total_unrealized_pnl / greatest(account_value, total_margin_used, 1)`**，即使统一账户 Spot 躺千万闲置 USDC 也无法洗白永续爆仓级浮亏！
   - L2 快速淘汰（命中 2k 跨度 `<10d`、`rebateRatio >= 0.25`、`opsPerDay > 40`、$E_{\text{eff}} < \$10{,}000$、双层浮亏护栏、`spotPerpHedgeRatio >= 0.35` 或近 7d 无成交）直接标 `backfill_status = 'l2_pruned'`，不消耗 L3 配额；通过则推进至 `l2_passed`。
4. **L3 90 天逆向分段深度回溯（杜绝 10k 截断丢失近端！）**：
   - 仅对 `l2_passed` 候选执行深度回溯，强制按**由近及远三段逆向窗口**拉取 `userFillsByTime(aggregateByTime: true)`：
     - **段 1**：`[T-30d, T]`（优先 100% 保障近 30 天完整，供验证集与盲测集零缺失）；
     - **段 2**：`[T-60d, T-30d)`；
     - **段 3**：`[T-90d, T-60d)`；
     - 任意段内若累计条数触及 HL 账户级 `10,000` 条硬上限，立即停止向更远窗口拉取，精确记录实际最早覆盖时间 `fills_earliest_ms` 并置 `fills_truncated = true`——彻底保证**近端永不丢失**！
   - 同步补齐 `userNonFundingLedgerUpdates`（180 天，通常 1 次）与 `userFunding`（90 天，1–2 次），完成后置 `backfill_status = 'backfilled'`。
5. **`hl_trader_fills` 唯一写入源与聚合口径铁律（防重复翻倍！）**：
   - **严禁将 `aggregateByTime=true`（REST 聚合单）与未聚合的 WS `userFills` 拆单混写进 `hl_trader_fills`**（两者 `tid` 不同，混写将导致 `ReplacingMergeTree` 无法去重、统计翻倍！）。
   - **`hl_trader_fills` 唯一写入源**：全部由 `REST userFillsByTime(aggregateByTime: true)` 写入（包括 L2/L3 历史回溯与白名单每 `15 分钟` 增量追平，`is_aggregated` 恒为 `1`）。
   - **实盘近 15 分钟热窗对齐**：WS `userFills` / `trades` 仅用于向 `REDIS_STREAMS.WHALE_FILLS` 与 `engine.signals` 推送实时跟单信号；当 `decision-service` 对白名单锦鲤新信号决策时刻 `asOfMs` 计算特征时，若 `asOfMs > watermark(hl_trader_fills).last_synced_time_ms`，即时对单一白名单地址调用 1 次同口径 `userFillsByTime(startTime: lastSyncedMs, endTime: asOfMs - 1, aggregateByTime: true)` 补平热窗并幂等落盘 `hl_trader_fills`，保证实盘与离线回测 100% 同源同口径！

### 4.4 定时持仓快照频率

| 地址分层 | 预估规模 | `clearinghouseState` 采样频率 | 折合 REST 配额消耗 |
| :--- | :---: | :---: | :---: |
| 白名单锦鲤（`whitelisted` Tier S/A/B） | `20–50` 人 | 每 **`5 分钟`** 一次 | `4–10 req/min` |
| 候选观察池（`candidate` 高优 Top 100） | `100` 人 | 每 **`30 分钟`** 一次 | `3.3 req/min` |
| 实时开/加仓信号触发补采（可选） | 按信号触发 | 仅对白名单信号瞬时补采 | `< 1 req/min` |

> **历史回测防前视声明**：持仓快照不可历史回溯，仅从部署时刻起按 `snapshot_time_ms` 持续累积。历史无快照窗口一律输出 `null`，反作弊引擎与决策特征层在 Phase 1 同步设计「有快照强校验 + 无快照成交重构降级」双模式。

### 4.5 行业/媒体新闻采集频率与去重、脱敏策略

| 采集组 | 数据源 | 轮询频率 | 去重与防改稿机制 |
| :--- | :--- | :---: | :--- |
| **极速快讯与公告组** | Odaily RSS、Binance CMS（`48/49/161`） | 每 **`3 分钟`** | 规范化 URL（剥离 `utm_*`/`ref` 参数）+ `source_item_id` → `item_id = sha256(source + ':' + dedup_key)`；Redis 维护 30 天已见 `item_id` 集合 + ClickHouse 首次写入锁定（**Immutable First-Seen**，已见条目绝不覆写历史 `published_at_ms`/`ingested_at_ms` 防止事后改稿前视！） |
| **主流权威媒体组** | CoinDesk、Cointelegraph、The Block、Decrypt、Blockworks、DL News、PANews、WuBlockchain RSS | 每 **`5 分钟`** | 同上；同时计算 `title_hash` 用于跨源聚合去重（避免 6 家媒体转发同一条新闻被重复计数放大 `severity`） |
| **宏观情绪与流动性组** | Alternative.me F&G、DefiLlama TVL、CoinGecko Global | 每 **`60 分钟`** | 按 `(index_name, published_at_ms)` 幂等去重写入 `intel_macro_indices` |

**入库确定性双语匿名化预分类（`classifier_version = 'rule-v1'`，零 LLM 依赖、可 100% 复现）**：
- **防改稿铁律（特别针对历史回溯源）**：对历史回溯源（如 Binance CMS `catalogId=48/49/161`），**严禁拉取可能被运营事后追更的公告正文**，只基于不可变标题 `title` 与 `catalogId` 执行分类；实时 RSS 源同样在首次捕获时基于 `title + summary` 一次性完成分类并锁定（Immutable First-Seen）。
- **中英文双语触发词典与严重度阶梯（`rule-v1` 核心映射）**：

| `event_category` | 英文关键词示例（小写正则） | 中文关键词示例（Odaily/PANews/WuBlock） | 默认 `impact_scope` | `severity_level` 阶梯 |
| :--- | :--- | :--- | :--- | :--- |
| `macro_rate_cpi` | `fomc\|fed rate\|cpi\|powell\|nonfarm\|tariff\|recession` | `美联储\|降息\|加息\|通胀\|非农\|关税\|利率决议` | `market_wide` | 常规 `2`，超预期/紧急声明 `3–4` |
| `regulatory_enforcement` | `sec sues\|cftc\|sanction\|ban\|indict\|wells notice\|restricts` | `起诉\|制裁\|禁止\|监管执法\|冻结\|限制交易\|查封` | 大所/国家级 `market_wide`，单项目 `single_asset_isolated` | `2–4`（如 EU 制裁/大所禁令 `3`） |
| `exchange_or_protocol_hack` | `hack\|exploit\|drained\|stolen\|breach\|halt withdraw\|insolvent` | `被黑\|黑客\|漏洞攻击\|盗取\|暂停提现\|资不抵债\|安全事件` | 大所 `market_wide`，单协议 `altcoin_sector`/`single_asset_isolated` | 单协议 `2–3`，主流交易所/十亿级 `4` |
| `stablecoin_depeg` | `depeg\|usdt\|usdc\|peg lost\|reserve audit`（须与脱锚词共现） | `脱锚\|锚定偏离\|稳定币危机\|储备不足` | `market_wide` | 轻度偏离 `3`，实质脱锚 `4` |
| `liquidation_cascade` | `liquidated\|liquidation cascade\|flash crash\|wipeout` | `爆仓\|连环清算\|插针暴跌\|全网清算` | `market_wide` | `2–3` |
| `etf_or_institutional_flow` | `spot etf\|inflow\|outflow\|blackrock\|microstrategy\|treasury buy` | `现货ETF\|净流入\|净流出\|机构增持\|贝莱德` | `major_only` | `1–2` |
| `market_structure_other` | `delist\|new listing\|perpetual\|mainnet upgrade\|unlock`（含 Binance `48/161`） | `下架\|上线永续\|大额解锁\|主网升级\|暂停充提` | `single_asset_isolated` / `altcoin_sector` | 上新 `1`，大所下架/大额解锁 `2` |
| `none` | 未命中以上规则的常规资讯/专栏 | 未命中以上规则的常规快讯 | `market_wide` | `0` |

- **跨语种同事件去重桶（`event_dedup_bucket`）**：
  - 仅靠 `title_hash` 无法合并 CoinDesk 英文稿与 Odaily 中文快讯报道的同一事件，会导致多源重复计数放大突发量。
  - 入库时确定性计算 **`event_dedup_bucket = concat(event_category, ':', impact_scope, ':', arrayStringConcat(arraySort(asset_tags), ','), ':', toString(intDiv(published_at_ms, 1800000)))`**（30 分钟时间桶 × 事件类别 × 影响范围 × 规范化币种集合）。
  - PIT 聚合统一采用 **`uniqExact(event_dedup_bucket)`** 统计真实独立事件数，中英文 8 家媒体同时报道同一监管或黑客事件只计为 **1 次独立冲击**！
- **匿名输出字段**：`event_category`、`impact_scope`、`severity_level (0..4)`、`sentiment_score (-1..1)`、`asset_tags`（**仅用于 SQL `has(asset_tags, coin)` 过滤，严禁透传进 Prompt**）、`event_dedup_bucket`。

### 4.6 HL 公共 API 限速预算与冷启动可行性精算（含 Stage 4C 非 Top 30 补采）

Hyperliquid 官方公共 IP REST `info` 配额为 **`1,200 weight / min`**（上述查询接口常规权重 `20 weight / req`，即理论上限 `60 req/min`）。为杜绝 `HTTP 429`，数据中心在 `ingest-service` 内实施**全局单实例令牌桶限速**：

- **安全速率上限**：**`32 req/min`（令牌补充 `0.53 req/s`，最大并发 `2`，突发桶深 `4`）**，仅占官方上限 `53%`，留出 `47%` 缓冲应对突发与实盘查询；触发 429 时全局令牌桶自动指数退避（`5s → 15s → 45s`）并写水位线状态 `rate_limited`。
- **冷启动构建 90 天本地研究数据集耗时精算（30 核心币 + 候选池 + Stage 4C 补采）**：

| 冷启动阶段 | 任务内容 | REST 请求数 | 按 `32 req/min` 实耗时间 |
| :--- | :--- | ---: | :---: |
| **Stage 1：核心 30 币多周期 K 线** | 30 币种 `15m/1h/4h` K 线（3 次/币） | `90` | `2.8 分钟` |
| **Stage 2：核心 30 币 90d 资金费率** | 30 币种 90d `fundingHistory`（5 页/币） | `150` | `4.7 分钟` |
| **Stage 3：宏观情绪与交易所公告回溯** | Alternative.me F&G + Binance CMS 15 页 + 9 RSS 首次拉取 | `0`（不占 HL 配额） | `< 15 秒`（并行） |
| **Stage 4A：L2 轻检剪枝（250 候选 → ~80 通过）** | 250 人 × (`chs` 1 + `userAbstraction` 1 + 7d `fills` 1 + 按需 `spotChs` 0.3) ≈ `3.3` 次/人 | `825`（或首批 120 人仅 `396` 次） | `12.4 分钟`（120 抽样） |
| **Stage 4B：L3 深度逆向回溯（~40–60 名 L2 通过者）** | 每人补拉 `[T-60d,T-30d)`/`[T-90d,T-60d)` `fills`(均 2) + `ledger`(1) + `userFunding`(1.5) = `4.5` 次/人（50 人计） | `225` | `7.0 分钟` |
| **Stage 4C：非 Top 30 币种补采（预算上限 +30 币）** | 统计 L3 入选者 90d 活跃交易的非 Top 30 / HIP-3 永续币种 Top 30，补采 `15m/1h/4h` K 线(3) + 90d 资金费(5) = `8` 次/币 | `<= 240` | `<= 7.5 分钟` |
| **冷启动总计（完整可直接跑 Phase 4 研究）** | **核心 30 币 + 补采 30 币 + 120 轻检 / 50 深度逆向回溯** | `~1,101` | **`~34 分钟`**（首批 30 深度候选 **`~26 分钟`**） |

- **非 Top 30 超预算极冷门/已下架币种的覆盖率硬边界**：
  - Stage 4C 补采后，预计覆盖候选池 `>= 96%` 永续成交额；对于仍缺失本地 K 线的极冷门/已下架币种，**严禁回测中临场调用 HL REST**！
  - 评估与回测准入硬约束：① 单个交易者 90 天永续成交中具备本地 K 线定价的覆盖率 `< 85%` 时标记 `price_coverage_insufficient` 剔除；② 组合级回测中因 `missing_market_price` 跳过的信号必须显式记账且总跳过率红线 `< 5%`（超限则提示扩容 Stage 4C 币种池并重同步，绝不静默丢单造假）。
- **稳态日常运行配额占用**：K 线增量（`~9 req/min`）+ 资金费（`0.8 req/min`）+ 白名单/候选持仓快照（`~10 req/min`）+ 白名单增量成交补采（`~4 req/min`）= **`~23.8 req/min`**（仍在 `32 req/min` 安全红线内，全天零 429 稳定运行）。

---

## 五、ClickHouse 幂等建表 DDL 草案（v2 宽表与安全视图）

> **迁移路径**：Phase 2 新增 `/Users/qwusr/Documents/EchelonFi/infra/clickhouse/init/002_data_center_v2.sql`，全部采用 `CREATE TABLE IF NOT EXISTS` 与 `CREATE OR REPLACE VIEW`，幂等可重放；**保留旧表 `market_fills` 与 `market_snapshots` 零改动**。  
> **语法兼容**：已按本机实测版本 `ClickHouse 24.8.14.39` 校核；TTL 统一使用 `toDateTime(intDiv(<ts_ms>, 1000))` 保证 `DateTime` 类型严格合法；毫秒时间戳统一用 `Int64` 避免时区转换歧义并与 TypeScript `number`（epoch ms）零误差映射。

```sql
-- ============================================================================
-- EchelonFi v2.0 ClickHouse 本地数据中心幂等迁移脚本 (002_data_center_v2.sql)
-- 兼容 ClickHouse 24.8+（已实测 24.8.14.39 原生支持 SQL SECURITY DEFINER）
-- 保留既有 market_fills / market_snapshots 零破坏；原始媒体表物理隔离至 echelonfi_raw
-- ============================================================================

CREATE DATABASE IF NOT EXISTS echelonfi;
CREATE DATABASE IF NOT EXISTS echelonfi_raw; -- 仅采集与人工审计账号可读写，严格禁止研究/决策账号访问！

-- ----------------------------------------------------------------------------
-- 1. 全网交易切片宽表（Top 30 + Pinned 实时双边成交流，零排行榜自主发现底座）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_market_trades_slice
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    coin            LowCardinality(String),
    tid             UInt64,
    side            LowCardinality(String),          -- 'B' (买方吃单) | 'A' (卖方吃单)
    px              Decimal(28, 10),
    sz              Decimal(28, 10),
    notional_usd    Decimal(28, 6),                  -- 入口预计算 px * sz
    buyer           String,                          -- 小写 EVM 地址
    seller          String,                          -- 小写 EVM 地址
    taker_address   String,                          -- side='B' ? buyer : seller
    maker_address   String,                          -- side='B' ? seller : buyer
    hash            String DEFAULT '',
    fill_time_ms    Int64,                           -- HL 撮合毫秒时间戳
    ingested_at_ms  Int64,                           -- 本地落盘毫秒时间戳
    is_ws_snapshot  UInt8 DEFAULT 0,                 -- 1=订阅首包历史快照, 0=实时增量
    source          LowCardinality(String) DEFAULT 'hl_official_ws',

    INDEX idx_buyer_bf buyer TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_seller_bf seller TYPE bloom_filter(0.01) GRANULARITY 4,
    INDEX idx_taker_bf taker_address TYPE bloom_filter(0.01) GRANULARITY 4
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMMDD(toDateTime(intDiv(fill_time_ms, 1000), 'UTC'))
ORDER BY (network, coin, fill_time_ms, tid)
TTL toDateTime(intDiv(fill_time_ms, 1000), 'UTC') + INTERVAL 90 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 2. 多周期已收盘 K 线（15m / 1h / 4h；强制仅落盘完结 K 线，close_time_ms 排序优先）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_candles
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    coin            LowCardinality(String),
    interval        LowCardinality(String),          -- '15m' | '1h' | '4h'
    open_time_ms    Int64,                           -- HL 原生 t
    close_time_ms   Int64,                           -- 严格等于 open_time_ms + interval_ms（右闭边界）
    open            Decimal(28, 10),
    high            Decimal(28, 10),
    low             Decimal(28, 10),
    close           Decimal(28, 10),
    volume          Decimal(28, 10),                 -- HL 原生 v (base)
    quote_volume    Decimal(28, 6),                  -- 估算成交额 close * volume
    trade_count     UInt32 DEFAULT 0,                -- HL 原生 n
    is_closed       UInt8 DEFAULT 1,                 -- 写入端强约束只写已收盘 K 线 (1)
    ingested_at_ms  Int64,
    source          LowCardinality(String) DEFAULT 'hl_candle_snapshot'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY (interval, toYYYYMM(toDateTime(intDiv(open_time_ms, 1000), 'UTC')))
ORDER BY (network, coin, interval, close_time_ms, open_time_ms)
TTL toDateTime(intDiv(open_time_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 3. 全网币种资金费率与溢价率历史（每小时一条，支撑 7d 分位数与 8h 斜率）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_funding_rates
(
    network          LowCardinality(String) DEFAULT 'mainnet',
    coin             LowCardinality(String),
    funding_time_ms  Int64,                          -- HL 原生结算时间戳
    funding_rate     Decimal(18, 10),
    premium          Decimal(18, 10),                -- HL 原生 premium 溢价率
    ingested_at_ms   Int64,
    source           LowCardinality(String) DEFAULT 'hl_funding_history'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(funding_time_ms, 1000), 'UTC'))
ORDER BY (network, coin, funding_time_ms)
TTL toDateTime(intDiv(funding_time_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 4. 交易者完整历史成交明细（支持 Round-Trip 重构、反作弊与决策行为语义）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_fills
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    trader_address  String,                          -- 小写 EVM 地址
    tid             UInt64,
    oid             UInt64 DEFAULT 0,
    coin            LowCardinality(String),          -- 原始币种名（如 BTC / @272 / xyz:AMD）
    market_type     LowCardinality(String),          -- 'perp' | 'spot' | 'hip3_perp'
    dex             LowCardinality(String) DEFAULT '', -- HIP-3 前缀如 'xyz'，主永续为空
    side            LowCardinality(String),          -- 'B' | 'A'
    dir             LowCardinality(String),          -- 'Open Long'|'Close Long'|'Open Short'|'Close Short'|'Long > Short'|'Short > Long'|'Buy'|'Sell'
    px              Decimal(28, 10),
    sz              Decimal(28, 10),
    notional_usd    Decimal(28, 6),
    start_position      Decimal(28, 10),             -- HL 原生 startPosition（成交前持仓量）
    closed_pnl          Decimal(24, 8),              -- HL 原生 closedPnl
    fee                 Decimal(24, 8),              -- HL 原生 fee（必须保留负值！Maker 返佣 fee < 0 为做市商高精度指纹）
    fee_token           LowCardinality(String) DEFAULT 'USDC',
    builder_fee         Nullable(Decimal(24, 8)),
    crossed             UInt8,                       -- 1=Taker吃单, 0=Maker挂单
    is_self_liquidation UInt8 DEFAULT 0,             -- 严格按 lower(liquidation.liquidatedUser)==trader_address 判定，严禁用 liquidation!=null 误判接爆仓对手方！
    liquidated_user     String DEFAULT '',           -- 原始 liquidation.liquidatedUser（小写），无则空串
    twap_id             Nullable(UInt64),
    hash            String DEFAULT '',
    is_aggregated   UInt8 DEFAULT 1,                 -- 1=来自 aggregateByTime=true
    fill_time_ms    Int64,
    ingested_at_ms  Int64,
    source          LowCardinality(String) DEFAULT 'hl_user_fills_by_time'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(fill_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, fill_time_ms, tid, coin)
TTL toDateTime(intDiv(fill_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 4b. 交易者非资金费账本事件（出入金/划转/强平，用于净值 TWR 还原与防造假）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_ledger_updates
(
    network         LowCardinality(String) DEFAULT 'mainnet',
    trader_address  String,
    event_time_ms   Int64,
    hash            String,
    delta_type      LowCardinality(String),          -- deposit|withdraw|send|spotTransfer|liquidation|vaultDeposit|...
    token           LowCardinality(String) DEFAULT 'USDC',
    amount          Decimal(28, 10) DEFAULT 0,
    usdc_value      Decimal(24, 6) DEFAULT 0,
    fee             Decimal(24, 8) DEFAULT 0,
    raw_delta_json  String,
    ingested_at_ms  Int64,
    source          LowCardinality(String) DEFAULT 'hl_non_funding_ledger'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(event_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, event_time_ms, hash, delta_type)
TTL toDateTime(intDiv(event_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 4c. 交易者个人资金费收支明细（精准识别资金费套利/对冲号）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_funding_payments
(
    network          LowCardinality(String) DEFAULT 'mainnet',
    trader_address   String,
    coin             LowCardinality(String),
    funding_time_ms  Int64,
    usdc_amount      Decimal(24, 8),                 -- 正=收资金费，负=付资金费
    szi              Decimal(28, 10),                -- 结算时刻带符号持仓
    funding_rate     Decimal(18, 10),
    n_samples        UInt16 DEFAULT 0,
    ingested_at_ms   Int64,
    source           LowCardinality(String) DEFAULT 'hl_user_funding'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(funding_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, funding_time_ms, coin)
TTL toDateTime(intDiv(funding_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 5. 交易者定时持仓与浮亏快照（含 account_abstraction 防 Unified Account 洗白/双算）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.hl_trader_position_snapshots
(
    network                       LowCardinality(String) DEFAULT 'mainnet',
    trader_address                String,
    snapshot_time_ms              Int64,             -- 取自 HL clearinghouseState.time
    ingested_at_ms                Int64,
    account_abstraction           LowCardinality(String) DEFAULT 'unknown', -- HL userAbstraction: 'disabled'|'unifiedAccount'|'portfolioMargin'|'dexAbstraction'|'unknown'
    account_value                 Decimal(24, 6),    -- HL clearinghouseState.marginSummary.accountValue
    spot_usdc_usd                 Decimal(24, 6) DEFAULT 0, -- HL spotClearinghouseState USDC total（审计留痕）
    spot_usdc_hold_usd            Decimal(24, 6) DEFAULT 0, -- HL spotClearinghouseState USDC hold（防与 perp 抵押双算）
    spot_usdc_available_usd       Decimal(24, 6) DEFAULT 0, -- greatest(spot_usdc_usd - spot_usdc_hold_usd, 0)
    effective_account_value       Decimal(24, 6),    -- unifiedAccount/portfolioMargin: account_value + spot_usdc_available_usd；普通账户恒等于 account_value（绝不用闲置 Spot 稀释浮亏！）
    total_ntl_pos                 Decimal(24, 6),
    total_raw_usd                 Decimal(24, 6),
    total_margin_used             Decimal(24, 6),
    cross_maintenance_margin_used Decimal(24, 6),
    withdrawable                  Decimal(24, 6),
    total_unrealized_pnl          Decimal(24, 6),    -- 全部活跃仓位 unrealizedPnl 合计
    unrealized_pnl_ratio          Float64,           -- 账户级: total_unrealized_pnl / greatest(effective_account_value, 1)
    perp_unrealized_pnl_ratio     Float64,           -- 永续保证金级防稀释: total_unrealized_pnl / greatest(account_value, total_margin_used, 1)
    perp_net_delta_ratio          Nullable(Float64), -- |sum(signed_pos_val)| / sum(|pos_val|)，接近 0 为多空镜像对冲（无持仓时 NULL）
    spot_non_usdc_ntl_usd         Decimal(24, 6) DEFAULT 0, -- 非稳定币现货持仓名义估值（仅按需补采 spotClearinghouseState）
    spot_perp_hedge_ratio         Nullable(Float64), -- 现货多头与永续空头同标的名义重合率（未补采 spot 状态时 NULL）
    open_positions_count          UInt16,
    max_position_leverage         UInt16,
    positions_json                String,            -- JSON 数组：每仓 coin/szi/entryPx/positionValue/unrealizedPnl/liquidationPx/leverage/cumFunding
    source                        LowCardinality(String) DEFAULT 'hl_clearinghouse_state'
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(snapshot_time_ms, 1000), 'UTC'))
ORDER BY (network, trader_address, snapshot_time_ms)
TTL toDateTime(intDiv(snapshot_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 6. 行业/媒体新闻与交易所公告（物理隔离于 echelonfi_raw 库 + DEFINER 安全脱敏视图）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi_raw.intel_media_items
(
    item_id                   String,                 -- sha256(source + ':' + canonical_dedup_key)
    source                    LowCardinality(String), -- coindesk_rss|cointelegraph_rss|theblock_rss|decrypt_rss|blockworks_rss|dlnews_rss|odaily_rss|panews_rss|wublock_rss|binance_cms
    source_item_id            String,                 -- 原始 guid / catalogId:articleId
    lang                      LowCardinality(String), -- 'en' | 'zh'
    published_at_ms           Int64,                  -- 上游声明发布时间（精确到秒/毫秒）
    ingested_at_ms            Int64,                  -- 本地首次抓取入库墙钟时间（不可覆写）
    effective_available_at_ms Int64,                  -- PIT 硬门控时间：实时=greatest(published,ingested)，回溯=published+pub_lag_ms
    pub_lag_ms                Int64 DEFAULT 0,        -- 显式记录保守发布滞后缓冲（历史源统一 300_000）
    is_backfilled             UInt8 DEFAULT 0,        -- 0=实时捕获, 1=历史回溯（如 Binance CMS 仅用 title 分类）
    canonical_url             String,                 -- 物理隔离于 echelonfi_raw，研究/决策账号无权读取！
    raw_title                 String,                 -- 物理隔离于 echelonfi_raw，研究/决策账号无权读取！
    raw_summary               String,                 -- 物理隔离于 echelonfi_raw，研究/决策账号无权读取！
    title_hash                String,                 -- 单源标题规范化指纹
    event_dedup_bucket        String,                 -- 跨语种同事件去重桶: category:scope:sorted_assets:30m_bucket
    -- 以下为确定性规则预处理的 100% 匿名化特征列（无实体/无日期/无原文）
    event_category            LowCardinality(String), -- none|macro_rate_cpi|regulatory_enforcement|exchange_or_protocol_hack|stablecoin_depeg|liquidation_cascade|etf_or_institutional_flow|market_structure_other
    impact_scope              LowCardinality(String), -- market_wide|major_only|altcoin_sector|single_asset_isolated
    severity_level            UInt8,                  -- 0..4
    sentiment_score           Float32,                -- -1.0..+1.0
    asset_tags                Array(LowCardinality(String)), -- 仅用于 SQL has(asset_tags, coin) 过滤，严禁入 Prompt
    classifier_version        LowCardinality(String) DEFAULT 'rule-v1'
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (published_at_ms, effective_available_at_ms, source, item_id)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- 真正物理隔离的脱敏视图（ClickHouse 24.8 原生 DEFINER 权限穿越）：
-- 仅投影匿名结构化列，彻底剥离 raw_title / raw_summary / canonical_url；
-- echelon_research_ro 与决策只读账号仅有权查询此视图，直接查 echelonfi_raw.* 将被内核 ACCESS_DENIED 拦截！
CREATE OR REPLACE VIEW echelonfi.v_intel_media_anonymized
DEFINER = default SQL SECURITY DEFINER AS
SELECT
    item_id,
    source,
    published_at_ms,
    ingested_at_ms,
    effective_available_at_ms,
    is_backfilled,
    title_hash,
    event_dedup_bucket,
    event_category,
    impact_scope,
    severity_level,
    sentiment_score,
    asset_tags,
    classifier_version
FROM echelonfi_raw.intel_media_items;

-- ----------------------------------------------------------------------------
-- 6b. 宏观与市场情绪定点指数表（Alternative.me Fear & Greed 等）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.intel_macro_indices
(
    index_name                LowCardinality(String), -- 'fear_greed_index' | 'hl_chain_tvl_usd' | 'btc_dominance_pct'
    value_num                 Float64,
    classification            LowCardinality(String), -- 'extreme_fear'|'fear'|'neutral'|'greed'|'extreme_greed'|'numeric'
    published_at_ms           Int64,                  -- 指数基准时间（如 F&G 当日 00:00:00 UTC）
    ingested_at_ms            Int64,
    effective_available_at_ms Int64,                  -- F&G 强制 published_at_ms + 3_600_000 (UTC 01:00 后可见)
    is_backfilled             UInt8 DEFAULT 0,
    source                    LowCardinality(String)
)
ENGINE = ReplacingMergeTree(ingested_at_ms)
PARTITION BY toYYYYMM(toDateTime(intDiv(published_at_ms, 1000), 'UTC'))
ORDER BY (index_name, published_at_ms)
TTL toDateTime(intDiv(published_at_ms, 1000), 'UTC') + INTERVAL 1095 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 7. 用户操作与人工干预审计日志（分析人工行为与策略偏差）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.user_operation_logs
(
    event_id              UUID,
    user_id               String,
    copy_account_address  String DEFAULT '',
    subscription_id       String DEFAULT '',
    network               LowCardinality(String) DEFAULT 'mainnet',
    operation_type        LowCardinality(String),    -- subscribe_koi|unsubscribe_koi|pause_sub|resume_sub|update_risk_params|manual_close|manual_reduce|decouple_coin|approve_proposal|reject_proposal|switch_skill_version
    target_entity_type    LowCardinality(String),    -- subscription|position|skill|ruleset|proposal
    target_entity_id      String,
    before_state_json     String DEFAULT '{}',
    after_state_json      String DEFAULT '{}',
    context_json          String DEFAULT '{}',
    actor_source          LowCardinality(String) DEFAULT 'web_panel', -- web_panel|api|system_circuit_breaker
    event_time_ms         Int64,
    ingested_at_ms        Int64
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(toDateTime(intDiv(event_time_ms, 1000), 'UTC'))
ORDER BY (user_id, event_time_ms, event_id)
TTL toDateTime(intDiv(event_time_ms, 1000), 'UTC') + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 8a. 不可变模型决策主表（MergeTree：每笔决策只写 1 次，零写放大、零 FINAL 脏读）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.model_decisions
(
    decision_id               String,                -- 唯一主键（UUID）
    signal_id                 String,
    network                   LowCardinality(String) DEFAULT 'mainnet',
    mode                      LowCardinality(String), -- 'live'|'shadow'|'backtest_train'|'backtest_val'|'backtest_holdout'
    experiment_round_id       String DEFAULT '',     -- 关联 PG research.experiment_rounds.id，实盘为空
    as_of_ms                  Int64,                 -- 严格决策时刻 t
    trader_address            String,
    coin                      LowCardinality(String),
    asset_class               LowCardinality(String), -- 'major'|'altcoin'|'HIP-3'
    side                      LowCardinality(String), -- 'buy'|'sell'
    signal_action             LowCardinality(String), -- 'open'|'add'
    risk_preference           LowCardinality(String), -- 'conservative'|'balanced'|'aggressive'

    -- Prompt Assembler 与 Skill 血缘
    model_name                LowCardinality(String) DEFAULT 'gemini-decision-2',
    assembler_version         LowCardinality(String),
    questions_schema_version  LowCardinality(String),
    matched_skill_ids         Array(LowCardinality(String)),
    skill_versions            Array(LowCardinality(String)),
    prompt_hash               String,                -- sha256(assembled_prompt_input)，兼作 Phase 4 幂等缓存键
    features_v2_json          String,                -- 完整 DecisionFeaturesV2 匿名快照
    assembled_prompt_input    String,                -- 100% 匿名化的实际输入文本

    -- 模型原始输出与最终裁决（三方拍板方案 A：action 恒保持 follow|reduce|skip，零破坏 PG 001 与 copy-engine）
    model_status              LowCardinality(String), -- 'ok'|'no_api_key'|'error'|'parse_error'|'hang_guard'
    latency_ms                Float64,
    raw_answers_json          String,                -- 完整 raw feedback（含 probabilities/noul/score/choice）
    follow_probability        Nullable(Float64),
    risk_score_1_to_5         Nullable(UInt8),
    raw_expected_multiplier   Nullable(Float64),
    final_action              LowCardinality(String), -- 严格锁定 'follow'|'reduce'|'skip'
    final_size_multiplier     Float64,               -- 高确信放大为 1.25（此时 final_action='follow', is_boosted=1）
    is_boosted                UInt8 DEFAULT 0,       -- 1 表示 final_size_multiplier > 1.0
    decision_basis            LowCardinality(String), -- 'hard_veto'|'model_unavailable'|'model_below_threshold'|'model'|'model_conviction_boost'
    hard_veto_reasons         Array(String),
    created_at_ms             Int64
)
ENGINE = MergeTree
PARTITION BY (mode, toYYYYMM(toDateTime(intDiv(as_of_ms, 1000), 'UTC')))
ORDER BY (mode, experiment_round_id, as_of_ms, decision_id)
TTL toDateTime(intDiv(as_of_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 8b. 轻量事后归因标签表（ReplacingMergeTree：离线单队列串行合并回填，决策链路严禁读取！）
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS echelonfi.model_decision_outcomes
(
    decision_id                     String,
    mode                            LowCardinality(String),
    experiment_round_id             String DEFAULT '',
    as_of_ms                        Int64,
    attribution_status              LowCardinality(String) DEFAULT 'pending', -- pending|partial_1h|partial_4h|complete_24h|closed
    entry_ref_px                    Decimal(28, 10) DEFAULT 0,                -- 含延迟模拟/实际成交基准价
    fwd_ret_1h                      Nullable(Float64),                        -- 同方向 1h 净收益率
    fwd_ret_4h                      Nullable(Float64),                        -- 同方向 4h 净收益率
    fwd_ret_24h                     Nullable(Float64),                        -- 同方向 24h 净收益率
    mfe_24h                         Nullable(Float64),                        -- 24h 最大有利偏移
    mae_24h                         Nullable(Float64),                        -- 24h 最大不利偏移
    roundtrip_id                    String DEFAULT '',
    roundtrip_hold_sec              Nullable(Int64),
    realized_roundtrip_net_pnl_usdc Nullable(Float64),
    realized_roundtrip_r_multiple   Nullable(Float64),
    blind_pnl_usdc                  Nullable(Float64),                        -- 盲跟 (1.0x) 同成本净盈亏
    model_pnl_usdc                  Nullable(Float64),                        -- 模型介入后按 final_size_multiplier 净盈亏
    alpha_pnl_usdc                  Nullable(Float64),                        -- model_pnl_usdc - blind_pnl_usdc
    attribution_label               LowCardinality(String) DEFAULT 'pending', -- pending|true_positive_follow|size_boost_win|size_boost_loss|true_negative_block|size_cut_saved|false_negative_missed_winner|size_cut_missed|false_positive_bad_follow|neutral
    attributed_at_ms                Nullable(Int64),
    updated_at_ms                   Int64                                     -- ReplacingMergeTree 版本列（单队列全列合并写入防 Lost Update）
)
ENGINE = ReplacingMergeTree(updated_at_ms)
PARTITION BY (mode, toYYYYMM(toDateTime(intDiv(as_of_ms, 1000), 'UTC')))
ORDER BY (mode, experiment_round_id, as_of_ms, decision_id)
TTL toDateTime(intDiv(as_of_ms, 1000), 'UTC') + INTERVAL 730 DAY DELETE
SETTINGS index_granularity = 8192;

-- ----------------------------------------------------------------------------
-- 8c. 自动去重合并分析视图（下游无需手写 FINAL，彻底消除漏写 FINAL 导致统计翻倍！）
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW echelonfi.v_model_decision_dataset AS
SELECT
    d.*,
    coalesce(o.attribution_status, 'pending') AS attribution_status,
    coalesce(o.entry_ref_px, toDecimal128(0, 10)) AS entry_ref_px,
    o.fwd_ret_1h,
    o.fwd_ret_4h,
    o.fwd_ret_24h,
    o.mfe_24h,
    o.mae_24h,
    coalesce(o.roundtrip_id, '') AS roundtrip_id,
    o.roundtrip_hold_sec,
    o.realized_roundtrip_net_pnl_usdc,
    o.realized_roundtrip_r_multiple,
    o.blind_pnl_usdc,
    o.model_pnl_usdc,
    o.alpha_pnl_usdc,
    coalesce(o.attribution_label, 'pending') AS attribution_label,
    o.attributed_at_ms,
    coalesce(o.updated_at_ms, d.created_at_ms) AS updated_at_ms
FROM echelonfi.model_decisions AS d
LEFT JOIN (
    SELECT
        decision_id,
        argMax(attribution_status, updated_at_ms) AS attribution_status,
        argMax(entry_ref_px, updated_at_ms) AS entry_ref_px,
        argMax(fwd_ret_1h, updated_at_ms) AS fwd_ret_1h,
        argMax(fwd_ret_4h, updated_at_ms) AS fwd_ret_4h,
        argMax(fwd_ret_24h, updated_at_ms) AS fwd_ret_24h,
        argMax(mfe_24h, updated_at_ms) AS mfe_24h,
        argMax(mae_24h, updated_at_ms) AS mae_24h,
        argMax(roundtrip_id, updated_at_ms) AS roundtrip_id,
        argMax(roundtrip_hold_sec, updated_at_ms) AS roundtrip_hold_sec,
        argMax(realized_roundtrip_net_pnl_usdc, updated_at_ms) AS realized_roundtrip_net_pnl_usdc,
        argMax(realized_roundtrip_r_multiple, updated_at_ms) AS realized_roundtrip_r_multiple,
        argMax(blind_pnl_usdc, updated_at_ms) AS blind_pnl_usdc,
        argMax(model_pnl_usdc, updated_at_ms) AS model_pnl_usdc,
        argMax(alpha_pnl_usdc, updated_at_ms) AS alpha_pnl_usdc,
        argMax(attribution_label, updated_at_ms) AS attribution_label,
        argMax(attributed_at_ms, updated_at_ms) AS attributed_at_ms,
        max(updated_at_ms) AS updated_at_ms
    FROM echelonfi.model_decision_outcomes
    GROUP BY decision_id
) AS o ON d.decision_id = o.decision_id;

-- 严格权限最小化：只读研究账号仅可查询 echelonfi.*（含 DEFINER 脱敏视图），绝对禁止访问 echelonfi_raw.*！
GRANT SELECT ON echelonfi.* TO echelon_research_ro;
REVOKE ALL ON echelonfi_raw.* FROM echelon_research_ro;
```

> **架构设计说明**：
> 1. **`echelonfi_raw.intel_media_items` 物理分库 + `SQL SECURITY DEFINER` 视图**：确保 `echelon_research_ro` 与决策只读连接从内核权限层被彻底阻断接触 `raw_title`/`raw_summary`/`canonical_url`；且底表采用 `MergeTree` 配合 Immutable First-Seen 写入原则防止事后改稿覆盖。
> 2. **冷热分离 `model_decisions` + `model_decision_outcomes`**：避免 4 阶段回填反复重写数 KB 的 `features_v2_json`/`assembled_prompt_input`/`raw_answers_json` 造成写放大；异步归因任务以 `(mode, decision_id)` 维度串行读-合并-写全量归因列，彻底杜绝并发回填 Lost Update；`v_model_decision_dataset` 自动按 `argMax(..., updated_at_ms)` 合并去重，下游查询永不因漏写 `FINAL` 导致统计翻倍。

---

## 六、PostgreSQL 幂等建表 DDL 草案（平滑增量迁移）

> **迁移路径**：Phase 2 新增 `/Users/qwusr/Documents/EchelonFi/infra/postgres/init/002_data_center_and_research_v2.sql`（通过迁移脚本幂等施加到运行中的 PG 18.3 实例，同时供全新环境初始化）。  
> **零破坏保证**：**完全不触碰** `account.*` 与 `engine.*` 全部 9 张表；对既有 `radar.whales` 和 `decision.decisions` 仅做向后兼容的可选列追加。

```sql
-- ============================================================================
-- EchelonFi v2.0 PostgreSQL 增量幂等迁移脚本 (002_data_center_and_research_v2.sql)
-- 兼容 PostgreSQL 18.3；严格零破坏已有 account.* / engine.* 表与历史数据
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. data_center schema（数据中心同步编排与切片配置）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS data_center;

CREATE TABLE IF NOT EXISTS data_center.sync_watermarks (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_type                 TEXT NOT NULL CHECK (task_type IN (
                                'hl_candles',
                                'hl_funding',
                                'hl_trader_fills',
                                'hl_trader_ledger',
                                'hl_trader_funding',
                                'hl_position_snapshots',
                                'hl_trades_discovery',
                                'intel_rss',
                                'intel_binance_cms',
                                'intel_macro_indices'
                              )),
    network                   TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    scope_key                 TEXT NOT NULL,            -- 例如 'BTC:15m' | '0xabc...' | 'coindesk_rss'
    last_synced_time_ms       BIGINT,                   -- 已同步到的最新事件时间戳
    earliest_covered_time_ms  BIGINT,                   -- 已知最早覆盖起点（直接供 PIT 计算 whaleDataStartMs）
    last_cursor               TEXT,                     -- 可选分页游标
    status                    TEXT NOT NULL CHECK (status IN ('idle', 'running', 'ok', 'degraded', 'rate_limited', 'failed')) DEFAULT 'idle',
    consecutive_failures      INTEGER NOT NULL DEFAULT 0,
    records_synced_total      BIGINT NOT NULL DEFAULT 0,
    last_run_started_at       TIMESTAMPTZ,
    last_run_finished_at      TIMESTAMPTZ,
    last_error                TEXT,
    meta_json                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (task_type, network, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_sync_watermarks_task_status
    ON data_center.sync_watermarks (task_type, network, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS data_center.slice_universe_coins (
    network            TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    coin               TEXT NOT NULL,
    tier               TEXT NOT NULL CHECK (tier IN ('core_anchor', 'dynamic_top30', 'whale_position_pinned', 'candidate_backfill_pinned')),
    asset_class        TEXT NOT NULL CHECK (asset_class IN ('major', 'altcoin', 'HIP-3')),
    is_active          BOOLEAN NOT NULL DEFAULT TRUE,
    day_ntl_vlm_usd    NUMERIC(24, 2) NOT NULL DEFAULT 0,
    open_interest_usd  NUMERIC(24, 2) NOT NULL DEFAULT 0,
    max_leverage       INTEGER NOT NULL DEFAULT 10,
    added_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, coin)
);
CREATE INDEX IF NOT EXISTS idx_slice_universe_active
    ON data_center.slice_universe_coins (network, is_active, tier);

-- ============================================================================
-- 2. radar schema 增量扩展（零排行榜候选发现池 + 版本化筛选规则集）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS radar;

CREATE TABLE IF NOT EXISTS radar.filter_rulesets (
    ruleset_version        TEXT PRIMARY KEY,            -- 如 'koi-v2.0.0'
    name                   TEXT NOT NULL,
    description            TEXT NOT NULL,
    status                 TEXT NOT NULL CHECK (status IN ('draft', 'validation', 'active', 'archived', 'rolled_back')) DEFAULT 'draft',
    pre_filter_config      JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 公开流漏斗阈值（笔数/名义额/taker占比）
    anti_cheat_thresholds  JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 对冲/做市/浮亏/稀疏阈值
    copyability_weights    JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 净期望/留存/回撤/一致性权重
    style_classifier_config JSONB NOT NULL DEFAULT '{}'::jsonb,  -- 风格聚类规则
    oos_validation_summary JSONB,                                -- Walk-Forward 样本外验证摘要
    parent_version         TEXT REFERENCES radar.filter_rulesets(ruleset_version) ON DELETE SET NULL,
    created_by_round_id    UUID,
    activated_at           TIMESTAMPTZ,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS radar.trader_candidates (
    network                   TEXT NOT NULL CHECK (network IN ('mainnet', 'testnet')) DEFAULT 'mainnet',
    address                   TEXT NOT NULL,            -- 小写 EVM 地址
    discovery_source          TEXT NOT NULL CHECK (discovery_source IN ('trades_slice_funnel', 'manual', 'legacy_migration')) DEFAULT 'trades_slice_funnel',
    first_seen_ms             BIGINT NOT NULL,
    last_seen_ms              BIGINT NOT NULL,
    stream_fill_count_24h     INTEGER NOT NULL DEFAULT 0,
    stream_active_minutes_24h INTEGER NOT NULL DEFAULT 0, -- 24h 去重分钟桶数（防单笔扫簿拆单误杀大户）
    stream_distinct_coins_24h INTEGER NOT NULL DEFAULT 0, -- 24h 涉及去重币种数（区分多币做市商与单币大户）
    stream_notional_usd_24h   NUMERIC(24, 2) NOT NULL DEFAULT 0,
    stream_max_single_ntl_usd NUMERIC(24, 2) NOT NULL DEFAULT 0,
    stream_taker_ratio        DOUBLE PRECISION,
    priority_score            DOUBLE PRECISION NOT NULL DEFAULT 0,
    backfill_status           TEXT NOT NULL CHECK (backfill_status IN (
                                'discovered', 'queued', 'l2_checking', 'l2_pruned', 'l2_passed',
                                'backfilling', 'backfilled', 'excluded_pre_filter', 'failed'
                              )) DEFAULT 'discovered',
    backfill_attempts         INTEGER NOT NULL DEFAULT 0,
    fills_earliest_ms         BIGINT,
    fills_latest_ms           BIGINT,
    fills_count_90d           INTEGER NOT NULL DEFAULT 0,
    fills_truncated           BOOLEAN NOT NULL DEFAULT FALSE,
    anti_cheat_status         TEXT NOT NULL CHECK (anti_cheat_status IN (
                                'pending', 'passed',
                                'rejected_mm', 'rejected_arb_hedge',
                                'rejected_floating_loss', 'rejected_lucky_sparse',
                                'rejected_inactive', 'rejected_price_coverage'
                              )) DEFAULT 'pending',
    anti_cheat_reasons        JSONB NOT NULL DEFAULT '[]'::jsonb,
    copyability_score         DOUBLE PRECISION,
    net_copy_expectancy_15s_raw_bps    DOUBLE PRECISION, -- 不含 Builder Fee 的 15s 净可跟单期望 (bps)
    net_copy_expectancy_15s_all_in_bps DOUBLE PRECISION, -- 含 Builder Fee (5bps/边) 的 15s 净期望（A/S 准入与回测统一硬口径）
    net_copy_expectancy_30s_raw_bps    DOUBLE PRECISION, -- 不含 Builder Fee 的 30s 净可跟单期望 (bps)
    net_copy_expectancy_30s_all_in_bps DOUBLE PRECISION, -- 含 Builder Fee (5bps/边) 的 30s 净期望 (bps)
    style_tag                 TEXT CHECK (style_tag IS NULL OR style_tag IN (
                                'trend_swing', 'breakout_momentum', 'mean_reversion_swing',
                                'multi_asset_rotator', 'single_asset_specialist', 'unknown'
                              )),
    ruleset_version           TEXT REFERENCES radar.filter_rulesets(ruleset_version) ON DELETE SET NULL,
    metrics_snapshot          JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_evaluated_at         TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (network, address)
);
CREATE INDEX IF NOT EXISTS idx_trader_candidates_queue
    ON radar.trader_candidates (network, backfill_status, priority_score DESC);
CREATE INDEX IF NOT EXISTS idx_trader_candidates_eval
    ON radar.trader_candidates (network, anti_cheat_status, copyability_score DESC NULLS LAST);

-- 对现有 radar.whales 做向后兼容可选扩展（保留原有 68 条记录不删）
ALTER TABLE radar.whales
    ADD COLUMN IF NOT EXISTS ruleset_version TEXT,
    ADD COLUMN IF NOT EXISTS copyability_score DOUBLE PRECISION,
    ADD COLUMN IF NOT EXISTS anti_cheat_status TEXT DEFAULT 'legacy_unchecked';

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'whales_source_check'
          AND conrelid = 'radar.whales'::regclass
    ) THEN
        ALTER TABLE radar.whales DROP CONSTRAINT whales_source_check;
        ALTER TABLE radar.whales ADD CONSTRAINT whales_source_check
            CHECK (source IN ('leaderboard', 'realtime_stream', 'trades_slice_funnel', 'manual'));
    END IF;
END $$;

-- ============================================================================
-- 3. decision schema 增量扩展（多套决策 Skill / Prompt 模板版本化注册表）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS decision;

CREATE TABLE IF NOT EXISTS decision.prompt_skills (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    skill_id             TEXT NOT NULL,                 -- 如 'trend-resonance' | 'martingale-knife-guard'
    version              TEXT NOT NULL,                 -- 语义版本如 'v1.0.0'
    name                 TEXT NOT NULL,
    category             TEXT NOT NULL CHECK (category IN (
                           'trend', 'regime_filter', 'anti_martingale',
                           'crowding', 'macro_news', 'koi_state', 'portfolio_risk', 'sizing'
                         )),
    status               TEXT NOT NULL CHECK (status IN ('draft', 'validation', 'active', 'archived', 'deprecated')) DEFAULT 'draft',
    priority             INTEGER NOT NULL DEFAULT 100,  -- 路由命中超过 3 个时按 priority ASC 择优截断
    trigger_dsl          JSONB NOT NULL,                -- 纯基于无前视 DecisionFeaturesV2 的确定性触发条件 DSL
    prompt_block_en      TEXT NOT NULL,                 -- 注入给 gemini-decision-2 的高信噪比匿名指令块
    counter_examples_en  TEXT NOT NULL DEFAULT '',      -- 反例警戒线（均匿名化）
    incompatible_skills  TEXT[] NOT NULL DEFAULT '{}',  -- 互斥 skill_id 列表，避免冲突稀释注意力
    max_tokens           INTEGER NOT NULL DEFAULT 180 CHECK (max_tokens BETWEEN 20 AND 500),
    parent_version       TEXT,
    created_by_round_id  UUID,
    change_notes         TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (skill_id, version)
);
CREATE INDEX IF NOT EXISTS idx_prompt_skills_status_priority
    ON decision.prompt_skills (status, priority ASC, skill_id);

-- 同一 skill_id 在任意时刻最多只能有 1 个 active 版本
CREATE UNIQUE INDEX IF NOT EXISTS uq_prompt_skills_one_active
    ON decision.prompt_skills (skill_id)
    WHERE status = 'active';

-- 对现有 decision.decisions 追加可选血缘关联列（兼容已有 122 条记录；保持原 action CHECK ('follow','reduce','skip') 零改动！）
ALTER TABLE decision.decisions
    ADD COLUMN IF NOT EXISTS dataset_decision_id TEXT,
    ADD COLUMN IF NOT EXISTS assembler_version TEXT,
    ADD COLUMN IF NOT EXISTS matched_skill_ids TEXT[] DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS decision_basis TEXT DEFAULT 'model';

-- ============================================================================
-- 4. research schema 增量扩展（多轮实验治理 + Holdout 盲测防重复消耗锁）
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS research;

CREATE TABLE IF NOT EXISTS research.experiment_rounds (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_code                TEXT NOT NULL UNIQUE,     -- 如 'R001-koi-v2-oos', 'R002-skills-v1-val'
    experiment_type           TEXT NOT NULL CHECK (experiment_type IN (
                                'koi_ruleset_oos',
                                'decision_skills_tuning',
                                'decision_holdout_eval',
                                'end_to_end_replay'
                              )),
    dataset_split             TEXT NOT NULL CHECK (dataset_split IN ('train', 'validation', 'sealed_holdout')),
    holdout_consumed          BOOLEAN NOT NULL DEFAULT FALSE, -- 标记该盲测窗是否已被消耗
    window_start_ms           BIGINT NOT NULL,
    window_end_ms             BIGINT NOT NULL CHECK (window_end_ms > window_start_ms),
    koi_ruleset_version       TEXT REFERENCES radar.filter_rulesets(ruleset_version) ON DELETE SET NULL,
    assembler_version         TEXT,
    questions_schema_version  TEXT,
    active_skill_versions     JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{skill_id, version}, ...]
    sizing_formula_params     JSONB NOT NULL DEFAULT '{}'::jsonb, -- 仓位融合权重与阈值快照（可完全复现）
    hypothesis                TEXT NOT NULL,
    status                    TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed', 'invalidated')) DEFAULT 'pending',
    blind_baseline_metrics    JSONB,                    -- 同期盲跟基线指标
    candidate_metrics         JSONB,                    -- 本轮实验指标
    delta_vs_blind            JSONB,                    -- 相对盲跟 Alpha / 回撤降幅 / Calmar 增益
    error_attribution_summary JSONB,                    -- FN 错杀率 / FP 漏拦率 / 归因分布
    leakage_audit_passed      BOOLEAN NOT NULL DEFAULT FALSE,
    leakage_audit_report      JSONB,                    -- 未来数据扰动不变性审计结果
    wiki_page_path            TEXT,                     -- 对应自动编译的 docs/llm-wiki/experiments/<round_code>.md
    conclusion                TEXT,
    started_at                TIMESTAMPTZ,
    completed_at              TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (dataset_split <> 'sealed_holdout' OR experiment_type IN ('decision_holdout_eval', 'koi_ruleset_oos'))
);
CREATE INDEX IF NOT EXISTS idx_experiment_rounds_type_split
    ON research.experiment_rounds (experiment_type, dataset_split, created_at DESC);

-- 数据库级物理防反复偷看盲测集锁：
-- 同一 (experiment_type, window_start_ms, window_end_ms) 的 sealed_holdout 一旦 holdout_consumed=TRUE，
-- 禁止再次插入已消耗记录（如需再次盲测必须启用全新更晚的时间窗口！）
CREATE UNIQUE INDEX IF NOT EXISTS uq_experiment_rounds_sealed_holdout_once
    ON research.experiment_rounds (experiment_type, window_start_ms, window_end_ms)
    WHERE dataset_split = 'sealed_holdout' AND holdout_consumed = TRUE;
```

---

## 七、点时查询契约（Point-In-Time Query Contract）与防未来函数机制

为贯彻**绝对零未来函数**最高红线，所有线上决策、历史回放与离线回测必须通过共享的数据访问契约 `ClickHousePitSource`（配合 `packages/decision-core` 中的 `enforcePointInTime` 二次内存校验）取数，**严禁业务代码直接拼接裸 SQL 绕过点时约束**。

### 7.1 六类数据的强制点时 SQL 契约

#### 1) 多周期已收盘 K 线（`hl_candles`）

- **规则**：严格按 `close_time_ms <= asOfMs` 与 `is_closed = 1` 截断；**严禁使用 `open_time_ms <= asOfMs`**（否则会泄露正在跳动中的未收盘 K 线之最高/最低/收盘价）。
- **陈旧度守卫**：取回最近一根 `lastBar.close_time_ms` 若距 `asOfMs` 超过 `2 * intervalMs`（如 `15m > 30m`、`1h > 2h`、`4h > 8h`），该周期特征必须置 `null`（尤其覆盖 `T-90d ~ T-52d` 的 `15m` 缺失区间）。

```sql
SELECT open_time_ms, close_time_ms, toFloat64(open) AS open, toFloat64(high) AS high,
       toFloat64(low) AS low, toFloat64(close) AS close, toFloat64(volume) AS volume
FROM (
    SELECT *
    FROM echelonfi.hl_candles FINAL
    WHERE network = {network:String}
      AND coin = {coin:String}
      AND interval = {interval:String}
      AND is_closed = 1
      AND close_time_ms <= {asOfMs:Int64}
    ORDER BY close_time_ms DESC
    LIMIT {count:UInt32}
)
ORDER BY open_time_ms ASC;
```

#### 2) 币种资金费率历史（`hl_funding_rates`）

- **规则**：严格 `funding_time_ms <= asOfMs`，拉取 `[asOfMs - 7d, asOfMs]` 用于算 7d 分位数与 8h 斜率；最新一条若距 `asOfMs > 3h` 视为陈旧置 `null`。

```sql
SELECT funding_time_ms, toFloat64(funding_rate) AS funding_rate, toFloat64(premium) AS premium
FROM echelonfi.hl_funding_rates FINAL
WHERE network = {network:String}
  AND coin = {coin:String}
  AND funding_time_ms >= {asOfMs:Int64} - 604800000
  AND funding_time_ms <= {asOfMs:Int64}
ORDER BY funding_time_ms ASC;
```

#### 3) 交易者历史成交（`hl_trader_fills`）

- **规则**：**严格小于** `fill_time_ms < asOfMs`（排除触发本次决策的信号成交本身及同毫秒之后成交，防止用同一笔成交的未来平仓信息污染特征）；按需过滤 `market_type IN ('perp', 'hip3_perp')` 剔除 `@xxx` 现货交易。

```sql
SELECT tid, oid, coin, market_type, dex, side, dir,
       toFloat64(px) AS px, toFloat64(sz) AS sz, toFloat64(notional_usd) AS notional_usd,
       toFloat64(start_position) AS start_position, toFloat64(closed_pnl) AS closed_pnl,
       toFloat64(fee) AS fee, fee_token, crossed, is_self_liquidation, fill_time_ms
FROM echelonfi.hl_trader_fills FINAL
WHERE network = {network:String}
  AND trader_address = {traderAddress:String}
  AND market_type IN ('perp', 'hip3_perp')
  AND fill_time_ms >= {fromMs:Int64}
  AND fill_time_ms < {asOfMs:Int64}
ORDER BY fill_time_ms ASC, tid ASC;
```

#### 4) 交易者定时持仓与浮亏快照（`hl_trader_position_snapshots`）

- **规则**：严格 `snapshot_time_ms <= asOfMs` 且不超过最大陈旧度（如 `15 分钟 = 900_000ms`）；无记录时强制返回 `null`，**严禁反查 `snapshot_time_ms > asOfMs` 或读取 PG 最新状态**。

```sql
SELECT snapshot_time_ms, account_abstraction,
       toFloat64(account_value) AS account_value,
       toFloat64(spot_usdc_usd) AS spot_usdc_usd,
       toFloat64(spot_usdc_hold_usd) AS spot_usdc_hold_usd,
       toFloat64(spot_usdc_available_usd) AS spot_usdc_available_usd,
       toFloat64(effective_account_value) AS effective_account_value,
       toFloat64(total_unrealized_pnl) AS total_unrealized_pnl,
       unrealized_pnl_ratio, perp_unrealized_pnl_ratio, perp_net_delta_ratio,
       toFloat64(spot_non_usdc_ntl_usd) AS spot_non_usdc_ntl_usd, spot_perp_hedge_ratio,
       open_positions_count, max_position_leverage, positions_json
FROM echelonfi.hl_trader_position_snapshots FINAL
WHERE network = {network:String}
  AND trader_address = {traderAddress:String}
  AND snapshot_time_ms <= {asOfMs:Int64}
  AND snapshot_time_ms >= {asOfMs:Int64} - {maxStalenessMs:Int64}
ORDER BY snapshot_time_ms DESC
LIMIT 1;
```

#### 5) 行业/媒体新闻与宏观情绪（双时间戳 + 物理隔离 DEFINER 匿名视图 + 先去重后过滤）

- **双时间戳铁律**：
  - **实时积累的新闻（`is_backfilled = 0`）**：`effective_available_at_ms = greatest(published_at_ms, ingested_at_ms)`。若一条新闻发布于 `10:00` 但 RSS 轮询于 `10:04` 才抓到，则在 `10:02` 时刻的决策/回放中**绝对不可见**！
  - **历史回溯的新闻/公告（`is_backfilled = 1`）**：无法获取历史真实抓到时间，统一施加保守发布滞后缓冲 `effective_available_at_ms = published_at_ms + source_pub_lag_ms`（Binance CMS 仅用不可变标题分类，统一 `pub_lag_ms = 300_000` 即 **5 分钟**；Alternative.me F&G 日度 `00:00 UTC` 强制 `pub_lag_ms = 3_600_000` 即 UTC `01:00` 后可见，且送入 Prompt 时由特征层做 5 分宽桶化去精确数值指纹）。
- **物理权限隔离与防改稿查询序**：
  - 决策与回测账号仅有权查询 `echelonfi.v_intel_media_anonymized`（`SQL SECURITY DEFINER`），**内核级禁止访问 `echelonfi_raw.intel_media_items`**；
  - **必须先在内层子查询完成 `ORDER BY ingested_at_ms ASC LIMIT 1 BY item_id` 锁定首次落盘版本，再在外层施加 `published_at_ms`、`effective_available_at_ms` 与完整 4 分支 `impact_scope`（含 `altcoin_sector`）过滤**，杜绝改稿版穿透首次版本！
  - 独立事件计数采用跨语种桶 **`uniqExact(event_dedup_bucket)`**，避免中英文多源报道同一事件被重复放大。

```sql
-- 查询 [asOfMs - windowMs, asOfMs] 匿名化行业/媒体风险聚合（完整支持 major / altcoin / HIP-3）
SELECT
    event_category,
    impact_scope,
    max(severity_level) AS max_severity,
    round(avg(sentiment_score), 4) AS avg_sentiment,
    uniqExact(event_dedup_bucket) AS distinct_event_count,
    max(published_at_ms) AS latest_published_at_ms
FROM (
    -- 第一步：先锁定每条 item_id 的首次落盘版本（仅做宽分区裁剪，不带业务筛选条件防改版穿透！）
    SELECT *
    FROM echelonfi.v_intel_media_anonymized
    WHERE published_at_ms >= {asOfMs:Int64} - {windowMs:Int64} - 86400000
      AND published_at_ms <= {asOfMs:Int64} + 86400000
    ORDER BY ingested_at_ms ASC
    LIMIT 1 BY item_id
)
-- 第二步：对不可变首版施加严格 PIT 门控与完整 impact_scope / assetClass / coin 路由
WHERE published_at_ms >= {asOfMs:Int64} - {windowMs:Int64}
  AND published_at_ms <= {asOfMs:Int64}
  AND effective_available_at_ms <= {asOfMs:Int64}
  AND (
    impact_scope = 'market_wide'
    OR (impact_scope = 'major_only' AND {assetClass:String} = 'major')
    OR (impact_scope = 'altcoin_sector' AND {assetClass:String} = 'altcoin')
    OR has(asset_tags, {coin:String})
  )
GROUP BY event_category, impact_scope;

-- 查询 asOfMs 时刻可见的最新宏观情绪指数（如 Fear & Greed）
SELECT index_name, value_num, classification, published_at_ms, effective_available_at_ms
FROM echelonfi.intel_macro_indices FINAL
WHERE index_name = 'fear_greed_index'
  AND published_at_ms <= {asOfMs:Int64}
  AND effective_available_at_ms <= {asOfMs:Int64}
  AND published_at_ms >= {asOfMs:Int64} - 172800000 -- 超过 48h 视为陈旧置空
ORDER BY published_at_ms DESC
LIMIT 1;
```

#### 6) 禁止读取「当前态静态标签」铁律

- 历史回测或 Walk-Forward 评估在时刻 `asOfMs` 时，**严禁**读取 PostgreSQL `radar.whales` 或 `radar.trader_candidates` 中的当前 `tier`、`style_tag`、`copyability_score`、`anti_cheat_status`！
- 锦鲤的候选入选资格必须严格在「选择窗口 `[T0, T1)`（仅使用 `< T1` 数据）」冻结，再于样本外验证窗口 `[T1, T2)` 中逐笔回放；决策侧的锦鲤画像（胜率、盈亏比、连胜/连亏、风格标签、持仓均价）必须仅由 `fill_time_ms < asOfMs` 现场确定性重算。

### 7.2 自动化零前视审计门禁（Perturbation Invariance Gate）

每一轮 `research.experiment_rounds` 运行前，研究引擎自动执行「未来数据扰动不变性审计」，并将结果写入 `leakage_audit_passed` / `leakage_audit_report`：

1. 随机抽取本轮评估窗内 `20` 个决策时刻 `asOfMs`；
2. 构造对照数据源：将内存中所有 `timestamp > asOfMs`（以及 `close_time_ms > asOfMs`、`effective_available_at_ms > asOfMs`）的行**全部随机篡改价格/盈亏/新闻严重度并追加极端假事件**；
3. 分别用原始源与篡改源运行特征构造与 Prompt Assembler，逐字节比对 `sha256(features_v2_json)`、`matched_skill_ids` 与 `prompt_hash`；
4. **任何 1 处哈希不一致立即判定审计失败（`leakage_audit_passed = false`），直接阻断该轮实验运行并告警**。
5. 同时运行**共享匿名化扫描器 `scanAnonymizationLeaks`**（由 `@echelonfi/decision-core` 单源导出）：动态加载完整 HL 合约 Ticker 集，扫描所有 `assembled_prompt_input`，若命中真实 EVM 地址（`0x[0-9a-f]{40}`）、4 位年份（`199x`/`20xx`）、英文月份、真实币种 Ticker 或新闻媒体实体名，立即阻断！

---

## 八、本地 LLM Wiki 架构与自动编译校验规范

为避免知识沉淀流于空洞文档，本地 LLM Wiki（目录：`/Users/qwusr/Documents/EchelonFi/docs/llm-wiki/`）采用**「唯一 Zod Frontmatter 规范 + 数据驱动自动编译 + 单源匿名校验 Gate」**设计，成为 AI 研究中心和研发人员共同读写的活知识库。

### 8.1 目录结构规范

```text
/Users/qwusr/Documents/EchelonFi/docs/llm-wiki/
├── INDEX.md                              # [自动编译] 全站知识索引、当前 Active 规则集/Skill 版本与 OOS 指标总览
├── schema/                               # 数据字典与契约页（随 DDL 变更自动同步）
│   ├── clickhouse-tables.md              # ClickHouse 11 表 + 2 安全/分析视图字段字典
│   ├── postgres-tables.md                # PostgreSQL 增量表与状态机字典
│   └── pit-query-contract.md             # 点时查询与匿名化审计红线速查
├── anti-cheat/                           # 反作弊图谱（真实链上统计 + 数学阈值依据）
│   ├── 01-hedge-and-funding-arb.md       # 对冲套利与资金费率农夫图谱
│   ├── 02-market-maker-and-hft.md        # 高频做市与微利刷量图谱
│   ├── 03-floating-loss-martingale.md    # 藏浮亏伪高胜率与马丁摊平炸弹图谱
│   └── 04-lucky-whale-and-sparse.md      # 单笔暴击运气号与样本稀疏图谱
├── koi-profiles/                         # 锦鲤画像谱系与规则集演进史
│   ├── style-taxonomy.md                 # 6 类风格标签谱系定义与跟单衰减曲线
│   └── ruleset-koi-v2.0.0.md             # [自动编译+人工批注] 各版 filter_rulesets OOS 表现
├── skills/                               # 决策 Skill 档案（每个 skill_id 独占一页）
│   ├── trend-resonance.md                # [自动编译+复盘] 触发 DSL、版本史、A/B Alpha 贡献、已知失效边界
│   ├── martingale-knife-guard.md
│   ├── chop-whipsaw-filter.md
│   └── ...                               # 其余 5+ 个正交 Skill 档案
├── experiments/                          # 每轮实验复盘（1:1 映射 PG research.experiment_rounds）
│   ├── round-001-koi-v2-oos.md           # [自动编译] 指标对比、盲跟 Alpha、泄漏审计状态、结论
│   └── round-002-skills-v1-val.md
└── cases/                                # 错杀（FN）与漏拦（FP）匿名化案例库
    ├── missed-winners.md                 # [自动编译 Top-K] false_negative_missed_winner 高盈利错杀匿名卡片
    └── missed-traps.md                   # [自动编译 Top-K] false_positive_bad_follow / size_boost_loss 漏拦卡片
```

### 8.2 全仓库唯一 YAML Frontmatter 规范（Zod 强校验）

为消除跨文档重复 Schema，全仓（数据中心、锦鲤雷达、决策研究中心）**统一使用以下唯一 Zod Frontmatter Schema**（可选字段 `metrics_summary` 专供 `experiment` / `koi_profile` / `skill` 页面承接结构化量化指标并汇总至 `INDEX.md`）：

```yaml
---
doc_id: "exp-round-002-skills-v1-val"
doc_type: "experiment"           # 枚举: index|schema|anti_cheat|koi_profile|skill|experiment|case_study
title: "R002 决策 Skill V1 验证集多轮对比复盘"
version: "1.0.0"
status: "active"                 # 枚举: draft|active|superseded|archived
updated_at: "2026-12-20T08:00:00Z"
generated_by: "wiki-compiler"    # 'wiki-compiler' | 'human_and_ai'
source_refs:                     # 强追溯至 PG / ClickHouse 事实源
  pg_round_code: "round-002-skills-v1-val"
  dataset_split: "validation"    # 可选: 'train'|'validation'|'sealed_holdout'
  koi_ruleset_version: "koi-v2.0.0"
  assembler_version: "asm-v2.0.0"
  ch_dataset_rows: 1842
metrics_summary:                 # 可选（experiment / koi_profile / skill 页必填）
  alpha_vs_blind_pp: 6.42
  mdd_reduction_pct: 28.5
  vw_fnr_pct: 18.2
  vw_tnr_pct: 44.1
  oos_retention_rate: 0.74
tags: ["decision-v2", "validation", "alpha-positive"]
anonymized_verified: true        # cases/experiments/skills 页必须为 true 且通过单源扫描器
---
```

### 8.3 自动编译与双区保护更新机制（`wiki-compiler`）

为防止自动编译覆盖研究员/AI 写下的深度洞见，采用**「机器区 + 人工/AI 复盘区」**模板协议：

1. **自动生成区**（用 `<!-- AUTO-GEN:START --> ... <!-- AUTO-GEN:END -->` 标记包裹）：
   - 由 `ai-research-service` 在以下三个事件触发后自动增量重编：
     - 事件 A：`research.experiment_rounds` 状态变为 `completed` → 自动生成/更新 `experiments/<round_code>.md`，并从 `echelonfi.v_model_decision_dataset` 自动抽取 Top 10 `false_negative_missed_winner` 与 Top 10 `false_positive_bad_follow` / `size_boost_loss` 匿名卡片写入 `cases/missed-winners.md` 与 `cases/missed-traps.md`；
     - 事件 B：`decision.prompt_skills` 发布新版本或切换 `active` → 自动更新 `skills/<skill_id>.md` 的触发 DSL、版本履历与分 Skill 归因 Alpha 表；
     - 事件 C：`radar.filter_rulesets` 发版或完成 Walk-Forward OOS → 自动更新 `koi-profiles/ruleset-<version>.md` 与 `INDEX.md`。
2. **人工与 AI 洞见区**（位于 `AUTO-GEN` 区块之外）：
   - 编译器严格保留该区块原样不动，由研究员或 AI 研究 Agent 追加「为什么错杀」「下一轮 Skill 触发阈值拟如何调整」「已知失效市场环境」等结论。
3. **机器校验命令（`yarn wiki:verify`）**：
   - 校验所有 `.md` 文件的 YAML Frontmatter 是否符合上述唯一 Zod Schema；
   - 校验 `source_refs` 引用的 `round_code` / `skill_id` / `ruleset_version` 在本地 PostgreSQL 中真实存在；
   - 校验所有内部相对 Markdown 链接无死链；
   - **单源安全脱敏扫描**：**直接导入并调用 `@echelonfi/decision-core` 导出的共享函数 `scanAnonymizationLeaks(text, activeTickers)`**（动态注入全量 HL 合约 Ticker 集 + `0x` 地址 + 4 位年份 + 英文月份 + 媒体名检测），对 `cases/`、`experiments/`、`skills/` 目录逐页校验，杜绝维护两套脱敏正则！

---

## 九、Phase 2–5 服务边界、数据流图与演进路线

### 9.1 端到端架构与数据流图

```mermaid
flowchart LR
    subgraph Upstream["外部公开数据源（全部实测可用）"]
        HLWS["Hyperliquid 公开 WS (Top 30 trades / userFills)"]
        HLREST["Hyperliquid REST /info (令牌桶 32 req/min)"]
        MEDIA["9 免Key RSS + Binance CMS + Alternative.me F&G"]
    end

    subgraph DataCenter["本地数据中心采集层"]
        ING["ingest-service (4101)\n实时流 + K线/资金费/交易者历史/快照同步"]
        INT["intel-service (4104)\n媒体新闻/公告/宏观采集 + 规则匿名分类器"]
    end

    subgraph Storage["持久化与脱敏存储层"]
        CH["ClickHouse 24.8 (echelonfi + echelonfi_raw)\n交易切片 / K线 / 资金费 / 交易者成交与账本 / 持仓快照\n原始媒体隔离库 + DEFINER 脱敏视图 / 操作日志 / 决策主表+归因表"]
        PG["PostgreSQL 18.3 (echelonfi)\ndata_center.* / radar.* / decision.* / research.*\n(account.* & engine.* 零破坏)"]
        RD["Redis 7\nStream + 热点快照 + 新闻去重集"]
    end

    subgraph Intelligence["研究与决策闭环层"]
        RADAR["whale-radar-service (4103)\n零排行榜 SQL 漏斗 + 反作弊 + 可跟单评分"]
        DEC["decision-service (4105) + decision-core\nPIT 取数 + Prompt Assembler + Skill Registry + gemini-decision-2"]
        RES["ai-research-service (4107)\nWalk-Forward OOS + Skill 迭代 + 异步归因 + wiki-compiler"]
        WIKI["docs/llm-wiki/\n可校验本地知识库"]
    end

    subgraph Execution["既有账户与执行层（零破坏）"]
        ACC["account-service (4102)"]
        ENG["copy-engine-service (4106)"]
        UI["panel (5180)"]
    end

    HLWS --> ING
    HLREST --> ING
    MEDIA --> INT

    ING --> CH
    ING --> PG
    ING --> RD
    INT --> CH
    INT --> PG
    INT --> RD

    CH --> RADAR
    PG <--> RADAR
    RADAR --> PG

    CH -->|"仅走 PIT 契约 + 匿名视图"| DEC
    PG --> DEC
    RD --> DEC
    DEC -->|"全量落盘决策记录"| CH
    DEC --> ENG

    CH -->|"只读账号 echelon_research_ro"| RES
    PG <--> RES
    RES -->|"异步回填 1h/4h/24h/平仓归因"| CH
    RES -->|"自动编译 + 校验"| WIKI

    ACC -->|"旁路操作日志"| CH
    ENG -->|"旁路操作日志"| CH
    UI <--> ACC
    UI <--> ENG
    UI <--> RADAR
    UI <--> DEC
    UI <--> RES
```

### 9.2 各微服务重构边界清单（保持既有端口不变）

| 服务名 | 端口 | 数据库读写边界 | 重构定位与核心变更 |
| :--- | :---: | :--- | :--- |
| **`ingest-service`** | `4101` | 写 CH 交易/K线/资金费/交易者/快照表；读写 PG `data_center.*`；读 PG `radar.trader_candidates` 队列 | 升级为**数据中心交易与行情同步底座**：① 升级 Top 30 动态切片 WS 入 `hl_market_trades_slice`；② 新增统一令牌桶（`32 req/min`）调度器，执行 K 线/资金费/候选回溯/定时持仓快照，全状态落 `data_center.sync_watermarks` |
| **`intel-service`** | `4104` | 写 CH `echelonfi_raw.intel_media_items`、`echelonfi.intel_macro_indices`、`market_snapshots`；读写 PG `data_center.sync_watermarks`；读写 Redis | 升级为**行业/媒体情报与宏观情绪中心**：接入 9 个免 Key RSS + Binance CMS（仅用标题防改稿）+ Alternative.me F&G，内置 `rule-v1` 双语匿名分类器与跨语种去重桶，对外只暴露脱敏视图 |
| **`whale-radar-service`** | `4103` | 读 CH 切片/成交/账本/资金费/快照；读写 PG `radar.*` | 升级为**锦鲤雷达 V2**：彻底废弃 HL 排行榜主发现路径，每 15m 跑 L1 SQL 漏斗 + L2 轻检 + L3 逆向分段回溯，驱动反作弊检测与 Round-Trip 可跟单评分，输出版本化白名单与风格谱系 |
| **`decision-service` + `packages/decision-core`** | `4105` | 读 CH（**强制走 PIT 契约与 `v_intel_media_anonymized`**，无权访问 `echelonfi_raw`）；读 PG `decision.prompt_skills`；写 PG `decision.decisions` + CH `model_decisions` | 升级为**决策 V2 + Prompt Assembler**：加载 Active Skills → 按无前视特征命中 1–3 个 Skill → 组装 100% 匿名 Prompt → 调用 `gemini-decision-2`（无超时降级）→ 不可变落盘 `model_decisions` |
| **`ai-research-service`** | `4107` | CH 读用 `echelon_research_ro`（无权读 `echelonfi_raw`）、回测与归因单队列写 `model_decisions` / `model_decision_outcomes`；读写 PG `research.*` | 升级为**AI 研究中心闭环引擎**：Walk-Forward OOS 检验锦鲤规则、Validation/Holdout 严格隔离打磨决策 Skill、自动运行防泄露审计门禁、单队列异步回填 `model_decision_outcomes`、驱动 `wiki-compiler` 自动更新本地 LLM Wiki |
| **`account-service` / `copy-engine-service`** | `4102` / `4106` | `account.*` / `engine.*` 零改动；旁路写 CH `user_operation_logs` | 核心账户、钱包签名、止损、跟单执行链路**保持零破坏**，仅增加非阻塞操作审计埋点 |

### 9.3 Phase 2–5 分阶段实施路线

- **Phase 2（本地数据中心落地与首套数据集灌库）**：
  - 执行 `002_data_center_v2.sql`（ClickHouse）与 `002_data_center_and_research_v2.sql`（PostgreSQL）幂等迁移；
  - 升级 `ingest-service` 与 `intel-service` 上线切片采集、令牌桶调度、9 RSS + Binance CMS + F&G 采集与匿名规则分类器；
  - 执行约 `26–34 分钟` 冷启动灌库（含 Stage 4C 非 Top 30 补采），产出首批 `30+30 币种 × 90 天` + L2 轻检 / L3 逆向深度回溯完整本地研究数据集；
  - 落地 `ClickHousePitSource` + 自动化 Perturbation Invariance 防泄露单测。
- **Phase 3（锦鲤雷达 V2 与决策 Skill V2 工程实现）**：
  - 共享内核下沉 `reconstructRoundTrips` 纯函数、反作弊检测引擎与 `DecisionFeaturesV2`；
  - 落地 `Prompt Assembler`、`decision.prompt_skills` 种子 Skill 库及 `model_decisions` / `model_decision_outcomes` 落盘与单队列异步事后归因任务；
  - 落地 `wiki-compiler` 与 `yarn wiki:verify`（单源复用 `scanAnonymizationLeaks`）。
- **Phase 4（AI 研究中心多轮推敲打磨与 OOS 盲测验收）**：
  - 统一采用 **`Discovery 42d [T-90d, T-48d) / Validation 28d [T-48d, T-20d) / Sealed Holdout 20d [T-20d, T-0d]`** 三段铁板隔离（后两段合计 `48d < 52.07d`，确保 Validation 与 Holdout 100% 享有完整 `15m/1h/4h` 三周期已收盘 K 线，Discovery 段优雅降级至 `1h/4h`）；
  - 执行锦鲤规则 Walk-Forward 验证，对比证明 V2 锦鲤显著跑赢原排行榜锦鲤；
  - 在 `Validation` 集上围绕 `v_model_decision_dataset` 事后归因与错杀/漏拦案例库，多轮打磨决策 Skill 与 Prompt Assembler，每轮自动生成 LLM Wiki 复盘页；
  - 最终在锁定的 `sealed_holdout` 盲测集（`holdout_consumed = TRUE` 一次性消耗）验收决策模型是否真正净战胜盲跟。
- **Phase 5（面板可视化升级与全链路联调）**：
  - 面板展示数据中心同步健康度、锦鲤雷达 V2 反作弊剖析与可跟单评分、决策 Skill 命中溯源、以及 LLM Wiki 研究复盘浏览。

---

## 十、跨团队接口与字段对齐清单

本规范已主动对齐 `@decision-researcher`（#147）与 `@koi-researcher`（#143）的底层数据需求：

| 消费方 | 提出的字段 / 能力需求 | 本规范落位表与字段 | 状态 |
| :--- | :--- | :--- | :---: |
| `@decision-researcher` | `15m`/`1h`/`4h` 三周期已收盘 K 线（必含 `BTC` + `volume`） | CH `hl_candles`（含 `open_time_ms`, `close_time_ms`, `volume`, `is_closed=1`）；`BTC` 为 `core_anchor` 永久锚定 | 已对齐 |
| `@decision-researcher` | 每币至少 7 天每小时资金费（含 `funding_time_ms <= asOfMs`） | CH `hl_funding_rates`（保留 90d+，含 `funding_rate`, `premium`, `funding_time_ms`） | 已对齐 |
| `@decision-researcher` & `@koi-researcher` | 交易者成交原生 `startPosition`, `dir`, `closedPnl`, `crossed`, `fee`（含负返佣）, `feeToken`, `hash`, `oid`, `twapId`, `tid`, `is_self_liquidation` | CH `hl_trader_fills` 全部 15 原生字段 + 拆分 `market_type`/`dex` + 严格区分自身强平 `is_self_liquidation` 与 `liquidated_user` + 保留负 `fee`（`trader_address` 等价下游 `whale_address`） | 已对齐 |
| `@koi-researcher` | 出入金账本与个人资金费结算（算真实净值 TWR 与资金费套利比） | CH `hl_trader_ledger_updates` + `hl_trader_funding_payments` | 已对齐 |
| `@decision-researcher` & `@koi-researcher` | 定时持仓快照防 Unified Account 双算与防洗白（`account_abstraction` / `spot_usdc_usd` / `spot_usdc_hold_usd` / `effective_account_value` / `perp_unrealized_pnl_ratio` / 多空净 Delta / 期现对冲率） | CH `hl_trader_position_snapshots` 全量落位；普通账户严禁计入 Spot USDC，Unified 账户扣除 `hold` 防双算；历史无快照 PIT 严格返回 `null` | 已对齐 |
| `@decision-researcher` | 物理隔离匿名新闻标签（8 类 `event_category`、完整 4 分支 `impact_scope`、`event_dedup_bucket` 跨语种去重）+ `fear_greed_index` | 裸表隔离至 `echelonfi_raw.intel_media_items` + `SQL SECURITY DEFINER` 视图 `echelonfi.v_intel_media_anonymized`（`echelon_research_ro` 无权读裸库）+ `intel_macro_indices` | 已对齐 |
| `@decision-researcher` | 不可变决策记录 + 轻量异步归因 + 方案 A 零破坏放大（`action` 锁定 `follow\|reduce\|skip`） | CH 拆分为 `model_decisions`（`MergeTree`）+ `model_decision_outcomes`（`ReplacingMergeTree`）+ `v_model_decision_dataset` 合并视图；PG `decision.decisions` CHECK 零改动 | 已对齐 |
| `@decision-researcher` | PG `decision.prompt_skills` 复合唯一/DSL/互斥/token 上限，以及 `research.experiment_rounds` Holdout 物理锁与 `sizing_formula_params` | PG `decision.prompt_skills` + `research.experiment_rounds`（含 `sizing_formula_params` 与 `uq_experiment_rounds_sealed_holdout_once` 局部唯一索引） | 已对齐 |
| `@koi-researcher` | 零排行榜 L1(15m 无硬 taker 误杀)→L2(轻检)→L3(逆向 90d 防 10k 丢近端) + Stage 4C 非 Top 30 补采 + 不含/含 Builder Fee 双口径净期望 | PG `radar.trader_candidates`（补齐三级漏斗状态、活跃分钟桶、跨币数、`raw`/`all_in` 15s/30s 四列净期望）+ `slice_universe_coins` `candidate_backfill_pinned` | 已对齐 |
| `@arch-reviewer` & `@decision-researcher` | LLM Wiki 全仓唯一 Frontmatter Zod Schema + 单源匿名扫描器 | 唯一 Frontmatter Schema（含可选 `metrics_summary`），`yarn wiki:verify` 直接复用 `@echelonfi/decision-core` 的 `scanAnonymizationLeaks` | 已对齐 |
