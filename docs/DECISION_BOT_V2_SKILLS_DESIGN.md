# EchelonFi 决策机器人 V2：Skill 体系、特征矩阵与 Prompt Assembler 架构设计

> **文档状态**：Phase 1 架构设计（待 `@arch-reviewer` 红队评审定稿）  
> **所属模块**：`packages/decision-core`、`services/decision-service`、`services/ai-research-service`  
> **基准日期**：2026-12-19｜**上游依赖**：`docs/DATA_CENTER_AND_REFACTOR_SPEC.md`、`docs/KOI_RADAR_V2_DESIGN.md`  
> **红线声明**：① 彻底无毫秒级决策延迟预算与超时降级（决策仅依赖 `gemini-decision-2` 真实输出 + 用户硬风控限制，不可用一律保守 `skip`）；② **绝对零未来函数**（所有特征、历史画像、多周期 K 线、持仓均价、媒体/宏观情报严格 `<= asOfMs` 或 `< asOfMs`）；③ **绝对匿名化防 LLM 记忆泄露**（Prompt 严禁出现真实币种名、真实钱包地址、绝对日期、绝对价格、新闻标题/正文/实体名）。

---

## 目录

1. [根因诊断：为什么 V1 决策模型跑不赢盲跟？](#1-根因诊断为什么-v1-决策模型跑不赢盲跟)
2. [高信息量且零前视的特征矩阵设计（`DecisionFeaturesV2`）](#2-高信息量且零前视的特征矩阵设计decisionfeaturesv2)
3. [多套正交可组合的决策 Skill 模板库（首批 8 套）](#3-多套正交可组合的决策-skill-模板库首批-8-套)
4. [实时提示词组装器（Prompt Assembler）架构](#4-实时提示词组装器prompt-assembler架构)
5. [`gemini-decision-2` 问题集精化与仓位映射公式](#5-gemini-decision-2-问题集精化与仓位映射公式)
6. [AI 研究中心多轮推敲打磨协议（Phase 4 闭环）](#6-ai-研究中心多轮推敲打磨协议phase-4-闭环)
7. [跨模块接口对齐与工程演进清单](#7-跨模块接口对齐与工程演进清单)

---

## 1. 根因诊断：为什么 V1 决策模型跑不赢盲跟？

此前线上与回测系统已完成第一阶段「去未来函数」与「去延迟预算」重构（`@echelonfi/decision-core`）。当所有前视泄露被彻底清零后，结合仓库现行实现（`packages/decision-core/src/{features,prompt,model,combine}.ts`）与实证审计数据（`audit-leak.md`、`audit-quant.md`、`audit-live.md`、实盘决策采样及 Spike 4 50 次 `gemini-decision-2` 压测报告 `spikes/v0.0.0/04-gemini-decision-2/results-50.json`），V1 单模板决策模型跑不赢盲跟的根因可以精确归结为以下 **5 个结构性硬伤**：

### 1.1 V1 架构的 5 大实证败因

| # | 败因类别 | 现行代码证据与实证数据 | 对收益/回撤的直接破坏 |
|---|---|---|---|
| **1** | **纯减法动作空间与肥尾收益分布错配** | `combine.ts:28` 硬截断 `mult = Math.min(1, Math.max(0, mult))`；`prompt.ts:13-19` 最高仅 `100%`。`audit-quant.md` 实证显示，波段跟单的利润高度右偏肥尾（如 `0x3dc9` 单笔 SOL 趋势空单贡献全月绝大部分净利，而 `0x5732`/`0xdf60` 因浮亏扛单/频繁打止损亏掉 `-59% ~ -87%`）。 | 动作空间被锁死在 `[0, 1]` 时，对赢单的相对增益恒 $\le 0$。模型只要错杀或腰斩 **1 笔** `+5R` 主浪大单，就必须精准拦掉 **3–5 笔** `-1R` 亏单才能扯平，数学上极难跑出稳定正 Alpha。 |
| **2** | **输入特征极度贫瘠（仅 4 行粗粒度数字），对「锦鲤行为」完全失明** | `prompt.ts:115-124` 只喂了：总胜率/总 PF（不分币类、不分多空、不分行情）、单周期 1h `ret6h`/`vol24h`、单点 `fundingRate`、`relSize`。**完全没有**：① 锦鲤是浮盈顺势加仓还是浮亏逆势摊平（马丁信号）；② 15m/1h/4h 三周期共振还是逆大势抄底；③ 锦鲤近期是否连亏上头；④ 外部新闻/黑天鹅冲击；⑤ 用户组合是否已同向满仓撞车。 | 模型看到 `ADD LONG` 分不清「突破浮盈金字塔加仓」和「浮亏 -6% 马丁摊平」；导致该拦的毒单（扛单爆仓型锦鲤加仓）拦不住，该放的顺势好单又缺乏置信依据。 |
| **3** | **单一通用 Rubric 引发严重「逆向选择」：错杀高波趋势主浪、放行低波震荡磨损** | **Spike 4 实测铁证**（`results-50.json`）：<br>- `S04_ARB_TREND_BREAKDOWN_SHORT`（顺势破位做空）：`avgBalancedNoul = 0.3751`（低于 `0.45` 门槛被 `skip`！）、`position_ratio = 25%`、`risk = 3.73/5`；<br>- `S05_BTC_LOW_VOL_CHOP`（窄幅震荡试探）：`avgBalancedNoul = 0.6887`（放行！）、`position_ratio = 50%`、`risk = 1.75/5`。 | V1 准则把 `calm volatility` 当作正面信号、把 `elevated volatility` 当作负面信号。但在永续合约中，**暴利大单几乎都发生在中~高波动趋势扩张期**，而**低波动震荡市恰恰是来回吃双边吃单费（9+ bps）+ Builder Fee（10 bps）+ 滑点 + 假突破止损的负期望绞肉机**——V1 恰好做反了！ |
| **4** | **问题集冗余且丢弃了 `gemini-decision-2` 原生连续概率分布，导致输出扎堆中间档** | `prompt.ts:25-89` 设了 6 题，其中 `allow_conservative/balanced/aggressive` 占 3 席但单次仅读 1 席（`S01` 三题输出 `0.938/0.929/0.937` 高度冗余），`market_regime` 让模型复读已算好的输入特征；同时 `model.ts:37-46` 丢弃了 `@google/genai` 原生返回的 `ChoiceAnswer.probabilities` 和 `ScoreAnswer.score` 连续期望值，只取粗暴 `argmax` 与整数 `Math.round(score+1)`。实盘 `live-decisions.json` 3/3 有效调用全部输出 `prob ∈ [0.53, 0.58]`、`risk=3`、`mult=0.5`。 | 浪费 3 个宝贵的问题位，未专门询问「陷阱/马丁风险」与「预期盈亏比」；粗暴 `argmax` 导致中等信号全部扎堆 `0.5x`，丧失对信号质量的连续分辨率，直接砍掉正常趋势单的一半收益。 |
| **5** | **去前视后真实能力裸露** | `audit-leak.md` 实证：去掉全窗口 `koiStats` 与未收盘 K 线前视后，单锦鲤 `0xe657c2` 的「模型 − 盲跟」从虚假的 `+91.9pp` 骤降至 **`-16.5pp`**；`audit-live.md` 实证旧实盘 119/122 次因客户端 400ms 超时退化为盲跟。 | 旧版所谓「跑赢盲跟」是前视幻觉。在公平无前视的真实战场上，不重塑特征、Skill 路由与仓位映射，决策模型毫无胜算。 |

### 1.2 决策模型在数学上战胜盲跟的 3 个必要条件

设一批信号中每笔交易在盲跟（恒定 `1.0x`）下的净盈亏（扣除吃单费、Builder Fee、滑点、延迟漂移与真实资金费后）为 $R_i$，将其划分为盈利集合 $W = \{i : R_i > 0\}$ 与亏损集合 $L = \{j : R_j < 0\}$，决策模型分配的仓位系数为 $m_i \ge 0$。模型相对盲跟的超额净收益（Alpha）为：

$$\Delta \Pi = \Pi_{\text{model}} - \Pi_{\text{blind}} = \underbrace{\sum_{i \in W} (m_i - 1) R_i}_{\text{赢单仓位效率项}} \;+\; \underbrace{\sum_{j \in L} (1 - m_j) |R_j|}_{\text{亏单拦截避险项}}$$

进一步考虑复利账户的几何增长率近似 $g \approx \mu - \frac{1}{2}\sigma^2$（波动率与尾部回撤会显著吞噬复利净值），决策模型要**在样本外稳定战胜盲跟**（不仅总收益更高，而且最大回撤更低、Calmar/Sharpe 显著占优），必须在数学上同时做到以下 **3 件事**：

1. **精准截毒（最大化第二项 $\sum_{j \in L} (1 - m_j)|R_j|$）**：
   识别并强力拦截（$m_j = 0$ 或 $0.25$）四类已被实证验证为稳定负期望的交易——**① 浮亏逆势摊平（马丁接飞刀加仓）**、**② 低 ADX 多周期打架的震荡磨损单**、**③ 同向极端拥挤资金费 + 严重追高的挤仓单**、**④ 突发黑天鹅/监管/黑客逆风冲击单与连亏失控锦鲤单**。
2. **保护主浪并敢于高确信加码（将第一项 $\sum_{i \in W} (m_i - 1) R_i$ 由负转正）**：
   彻底纠正 V1 错杀高波顺势单的毛病；对**多周期顺势共振（或大周期顺势 + 15m 回踩）、浮盈金字塔加仓、锦鲤历史同维（同资产类/同方向/同 regime）高胜率且无逆风新闻**的高期望信号，不仅绝不误杀缩仓，还支持在用户风控硬上限内给予 **`0.25x / 0.5x / 0.75x / 1.0x / 1.25x`** 分档仓位（高确信单适度放大至 `1.25x`，保守档封顶 `1.0x`，所有仓位硬受限于用户 `maxSingleMarginRatio`、`maxLeverage` 与可用现金）。
3. **组合级防撞车与回撤保护（压降 $\frac{1}{2}\sigma^2$ 复利损耗）**：
   从单笔信号视角跃升至用户组合视角。当多锦鲤在短时间内同向开仓高相关资产、账户同向敞口过高或当日含浮亏盈亏逼近单日熔断线时，主动降档（`0.25x ~ 0.5x`）或拦截，避免相关性风暴一次性击穿账户本金。

---

## 2. 高信息量且零前视的特征矩阵设计（`DecisionFeaturesV2`）

### 2.1 零未来函数与绝对匿名化总纲

1. **Point-In-Time 铁律**：所有特征必须通过 `@echelonfi/decision-core` 的 `enforcePointInTime` / `enforcePointInTimeSync` 包装层取数，特征构造函数内**严禁出现 `Date.now()` / `new Date()`**；
   - 锦鲤历史成交：严格 `fill.timeMs < asOfMs`；
   - 多周期 K 线（`15m`、`1h`、`4h`）：严格 `bar.openMs + intervalMs <= asOfMs && bar.closeMs <= asOfMs`（未收盘 K 线一律物理丢弃）；
   - 资金费率历史：严格 `funding.timeMs <= asOfMs`；
   - 持仓快照：严格 `snapshot.snapshotTimeMs <= asOfMs`（历史无快照时返回 `null`，绝不用当前快照补填）；
   - 媒体与宏观情报：统一经 ClickHouse 脱敏视图 `echelonfi.v_intel_media_anonymized` 与 `echelonfi.intel_macro_indices` 查询，强制硬门控 `effective_available_at_ms <= asOfMs`（实时积累记录取 `greatest(published_at_ms, ingested_at_ms)`；历史回溯记录加发布滞后缓冲：新闻/交易所公告 `+5min`，Alternative.me F&G 日度 UTC 00:00 强制 `+1h` 即 UTC 01:00 后可见），并采用 Immutable First-Seen 拒绝事后改稿覆盖。
2. **零记忆泄露匿名化铁律**：Prompt 文本中**绝对禁止**出现：
   - 任何钱包地址（`0x...`）或地址截断指纹；
   - 任何真实币种代码（`BTC`/`ETH`/`SOL`/`HYPE`/`xyz:NVDA` 等，仅保留 `major` / `altcoin` / `HIP-3` 资产类与「是否基准资产」标记）；
   - 任何绝对日期、年份、星期、时间戳（所有时间一律表达为相对 `asOfMs` 的分钟/小时数）；
   - 任何绝对价格、绝对成交额（美元金额一律转为相对比率、ATR 倍数、百分点或分位数）；
   - **任何新闻标题、摘要正文、媒体源名称、人物/机构/项目实体名**（防止 LLM 通过「某交易所被黑」「某国降息 50bp」定位具体历史日期并触发预训练语料记忆泄露！）。
3. **诚实缺失原则**：任何特征因热身不足、数据源缺失或超过陈旧上限无法计算时，必须保持 `null` 并在 Prompt 中显式渲染为 `N/A`，**禁止用 0、默认值或启发式猜测静默填充**。

---

### 2.2 完整特征矩阵规范（5 大特征域）

#### 域 A：锦鲤专项画像（`koiV2`）

> **数据源**：`hl_trader_fills`（回看 `[asOfMs - 30d, asOfMs)`，严格 `< asOfMs` 且**过滤 `market_type != 'spot'` 排除现货成交 `@...` 污染**）+ 可选 `hl_trader_position_snapshots`（`snapshot_time_ms <= asOfMs`）。  
> **核心升级**：与 `@koi-researcher` 共用同一套纯函数 `reconstructRoundTrips(fills)`（基于 HL 原生 `startPosition` / `dir` 聚合完整持仓轮次），彻底修复旧版把 1 笔持仓的 16 次碎单减仓拆成 16 笔交易扭曲胜率与连胜连亏的统计缺陷（见 `audit-quant.md` P2-9）。**仅已完结轮次（`closeTimeMs < asOfMs`）计入历史胜率/盈亏比。**

| 字段路径 | 类型 | 数学定义 / 计算规则 | 零前视证明 | Prompt 匿名渲染示例 |
|---|---|---|---|---|
| `koiV2.lookbackDays` | `number` | 固定 `30`（截断时附加 `fillsTruncated: true`） | 仅扫描 `[asOfMs - 30d, asOfMs)` | `Lookback: 30d` |
| `koiV2.tierPit` | `'S'\|'A'\|'B'\|'unknown'` | 由按时点 30d 已完结轮次确定性推导（`rtCount>=5`） | 不读取当前 `radar.whales.tier` | `Tier(PIT): A` |
| `koiV2.styleTagPit` | `StyleTag` | 按 `asOfMs` 之前已完结轮次的顺/逆势占比、中位持仓时长、币种 HHI 确定性推导：`trend_swing \| breakout_momentum \| mean_reversion_swing \| multi_asset_rotator \| single_asset_specialist \| unknown` | **严禁回测读当前最新 `radar.whales.style_tag`**，按时点重算 | `Style(PIT): trend_swing` |
| `koiV2.overall` | `SliceStats` | `{ rtCount, tradesPerDay, medianHoldMin, winRate, netProfitFactor, payoffRatio }`（扣估算 4.5bps 吃单费后的净口径） | 仅统计 `closeTimeMs < asOfMs` 的完整轮次 | `30d All: 24 RTs, 1.1/d, HoldMed 6.4h, WR 58.3%, NetPF 1.92, Payoff 1.38` |
| `koiV2.byAssetClass` | `SliceStats` | 该锦鲤在**同类资产（major/altcoin/HIP-3）**上的专项战绩（`rtCount < 3` 时标记 `sampleSufficient: false`） | 同上，仅历史轮次 | `Same AssetClass(altcoin): 11 RTs, WR 63.6%, NetPF 2.15` |
| `koiV2.byDirection` | `SliceStats` | 该锦鲤在**同方向（LONG/SHORT）**上的专项战绩 | 同上 | `Same Side(SHORT): 14 RTs, WR 71.4%, NetPF 2.48` |
| `koiV2.byRegime` | `SliceStats` | 该锦鲤在**当前行情大类（`high_vol \| trend \| chop`）**开仓的历史专项战绩。当前信号与历史轮次开仓共用唯一纯函数 `classifyRegimeBucket1h(closedBars1h)`（仅基于开仓前已收盘 1h K 线）：<br>1. `high_vol`：`vol1hPctRank7d >= 85` **或** `\|ret6h\| >= 0.08` **或** `vol24h >= 0.035`；<br>2. `trend`（非 `high_vol`）：`adx14_1h >= 22` **且** `\|ret6h\| >= 0.015`；<br>3. `chop`（其余）：`adx14_1h < 22` **或** `\|ret6h\| < 0.015`。<br>（仅查询本地 ClickHouse `hl_candles` 已同步切片，非切片长尾币归入 `unknown` 不发散拉取 HL HTTP 防 429） | 历史开仓 `openTimeMs < asOfMs` 且对应 K 线 `close_time_ms <= openTimeMs` | `Same Regime(trend): 15 RTs, WR 66.7%, NetPF 2.31` |
| `koiV2.recentForm.last5Outcomes` | `('W'\|'L')[]` | 最近 5 笔已完结轮次胜负序列（按平仓时间升序） | `closeTimeMs < asOfMs` | `Last 5 RTs: W-W-L-W-W` |
| `koiV2.recentForm.streak` | `number` | 当前连胜（正）或连亏（负）轮数 | 同上 | `Streak: +2` / `Streak: -4 (cold)` |
| `koiV2.recentForm.drawdownFromPeak30dPct` | `number \| null` | 基于近 30d 已完结轮次累计净盈亏曲线（相对起始净值代理或峰值净利，若有 `<= asOfMs` 快照则叠加实时浮亏）的回撤比例 | 全程严格 `< asOfMs` | `Recent30dDD: -4.2%` |
| `koiV2.accountUnrealizedPnlRatio` | `number \| null` | 来自最近一条 `snapshot_time_ms <= asOfMs` 且年龄 `<= 15m` 的 `hl_trader_position_snapshots`：`total_unrealized_pnl / effective_account_value`。**严格按 `account_abstraction` 精确零双算公式（三方实测对齐）**：仅当 `account_abstraction === 'unifiedAccount'` 时 `effective_account_value = account_value + greatest(0, spot_usdc_usd - spot_usdc_hold_usd)`（避免双算已被永续占用的 `hold`）；普通账户严格等于 `account_value`（严禁用闲置 Spot USDC 稀释永续浮亏） | 历史无快照严格为 `null`，不回填 | `AccountUPnL: -18.5% (heavy underwater)` / `N/A` |

#### 域 B：操作行为语义（`behavior` —— 战胜盲跟的第一核心特征）

> **数据源**：当前信号输入（`whalePx`、`whaleSz`、`side`、`action`、`startPosition`、`oid`、`twapId`、`asOfMs`）+ 严格 `< asOfMs` 的该锦鲤同币种历史成交 + 已收盘 1h K 线 `EMA(20)` / `ATR(14)`。  
> **实盘与回测统一的信号粒度与 `asOfMs` 锚点契约**：
> - **单笔决策粒度**：严格承接已验收的无前视口径，仅合并**同毫秒拆单（`gapMs = 0`，等价于 HL `aggregateByTime = true` 单笔事件）**，严禁使用跨秒链式聚合；
> - **决策时刻锚点**：回测 `asOfMs = ev.timeMs`（随后在 `asOfMs + delaySec` 计价成交）；实盘 `asOfMs = t_dec`（`decision-service` 收到信号请求时刻，`>= ev.timeMs` 且受 `maxSignalAgeMs = 30s` 校验）；
> - **当前信号隔离**：触发本次评估的当前成交本身（匹配 `tid` 或 `fill_time_ms >= asOfMs`）**绝不计入 `koiV2` 历史统计与 `avgEntryPx` 分母**，仅作为 `signal` 与 `behavior` 输入；
> - **逻辑加仓去碎单复用（与 `KOI_RADAR_V2` L193 100% 同源）**：对 `< asOfMs` 的同币种同方向历史加仓成交，凡满足 **同 `oid`、同非空 `twapId`、或距该逻辑单首笔 `firstFillMs` 固定非链式窗口 `<= 5s`** 的碎单，归并为 **1 次逻辑加仓事件**；若当前信号与前序成交共享 `oid` 或非空 `twapId`，视为同单续成交、不递增 `pyramidAddCount`，彻底杜绝大单撮合拆 5 笔误触马丁红牌。  
> **零前视重点证明（应对红队拷问）**：
> - `prevNetPos` 来自 HL 成交原生字段 `fill.startPosition`（在成交瞬间 `t_fill <= asOfMs` 已确定）或由 `< asOfMs` 成交递推；
> - `avgEntryPx` 采用永续合约标准加权移动平均成本法，**仅用当前持仓轮次起点至 `< asOfMs` 的成交递推**：① 首次开仓 `avgEntryPx = px`；② 同向加仓 `avgEntryPx = (|pos| * avgEntryPx + sz * px) / (|pos| + sz)` 且按逻辑加仓事件递增 `pyramidAddCount`；③ 部分减仓保持 `avgEntryPx` 不变、仅缩减 `|pos|`；④ 反手（`flip`）完结旧轮次并以新成交价开启新轮次（`intentType = 'flip_entry'`）；若 30d 热身窗内查不到该存量仓位的开仓起点，则明确置 `avgEntrySource = 'unknown_preexisting'`、`unrealizedPnlAtSignalPct = null`，**绝不臆测或借用未来平仓反推成本价**；
> - `whalePx` 仅作为本信号成交瞬间的实时价格参与**相对比值计算**，绝不向 Prompt 输出任何绝对价格！

| 字段路径 | 类型 | 数学定义 / 计算规则 | 零前视证明 | Prompt 匿名渲染示例 |
|---|---|---|---|---|
| `behavior.intentType` | `BehaviorIntent` | **7 枚举数学完备互斥分区**（按下列优先级顺序判定，零分类空洞）：<br>1. `initial_open`：空仓首次建仓（`\|prevNetPos\| < 1e-9` 且非反手）；<br>2. `flip_entry`：平旧仓并反向开新仓；<br>3. `add_unknown_basis`：`action='add'` 但 `avgEntrySource === 'unknown_preexisting'`；<br>4. `losing_martingale_add`：`action='add'` 且（`uPnl <= -0.015` **或** `adverseMoveAtr1h >= 0.8`）；<br>5. `winning_pyramid_add`：`action='add'` 且非 4 且 `uPnl >= +0.005`（+0.5%）；<br>6. `breakeven_scale_add`：`action='add'` 且非 4/5（即 `-0.015 < uPnl < +0.005 && adverseMoveAtr1h < 0.8`）且距本轮首次建仓 `<= 2h`（建仓期平价分批补齐）；<br>7. `flat_reentry_add`：`action='add'` 且非 4/5（即 `-0.015 < uPnl < +0.005 && adverseMoveAtr1h < 0.8`）且距本轮首次建仓 `> 2h`（长期横盘钝化磨盘加仓，不触马丁红牌但禁入高确信放大） | 全输入 `<= asOfMs`，`avgEntryPx` 仅用 `< asOfMs` 成交 | `Intent: LOSING_MARTINGALE_ADD (averaging down)` / `Intent: FLAT_REENTRY_ADD` |
| `behavior.unrealizedPnlAtSignalPct` | `number \| null` | 既有持仓在触发本笔加仓瞬间的未实现盈亏率：`side='buy' ? (whalePx - avgEntryPx)/avgEntryPx : (avgEntryPx - whalePx)/avgEntryPx`（`initial_open` 或 `unknown_preexisting` 为 `null`） | `whalePx` 在 `t_fill <= asOfMs` 可观测，`avgEntryPx` 来自 `< asOfMs` | `ExistingPosUPnL: -3.8%` |
| `behavior.adverseMoveAtr1h` | `number \| null` | 相对 `avgEntryPx` 的不利偏离 ÷ 已收盘 `ATR1h(14)`：`max(0, -unrealizedPnlAtSignalPct) / atr1hPct` | `ATR1h(14)` 严格来自 `closeMs <= asOfMs` K 线 | `AdverseMove: 1.45 ATR` |
| `behavior.pyramidAddCount` | `number` | 本持仓轮次中，本次之前的累计**逻辑同向加仓次数**（经同 `oid`/同 `twapId`/固定 5s 非链式去碎单后计数；首开为 `0`，同单续成交不递增） | 仅计数 `< asOfMs` 本轮逻辑加仓 | `AddIndexInRound: #3` |
| `behavior.positionScaleRatio` | `number \| null` | 本笔加仓后总仓位 ÷ 加仓前仓位（`(\|prevNetPos\| + whaleSz) / \|prevNetPos\|`），识别马丁倍投（`>= 1.8x`） | `prevNetPos` 与 `whaleSz` 均 `<= asOfMs` | `PosExpansion: 2.1x existing` |
| `behavior.chaseExtensionAtr1h` | `number \| null` | **追高杀跌偏离度**：交易方向上 `whalePx` 相对最近已收盘 1h `EMA(20)` 的偏离 ÷ `ATR1h(14)`：<br>`dir * (whalePx - ema20_1h) / atr1h`（`dir = +1` 多 / `-1` 空） | `ema20_1h`、`atr1h` 严格已收盘 `<= asOfMs` | `ChaseExtension: +2.65 ATR (overextended)` / `+0.45 ATR (healthy pullback)` |
| `behavior.relSizeToMedian` | `number \| null` | 本笔成交名义额 ÷ 该锦鲤 30d 开/加仓名义额中位数 | 历史分母严格 `< asOfMs` | `RelSize: 2.4x median (P92)` |
| `behavior.relSizePctRank30d` | `number \| null` | 本笔名义额在该锦鲤近 30d 历史开/加仓规模中的百分位（`0..100`） | 同上 | 合并显示为 `(P92)` |

#### 域 C：多周期已收盘市场结构（`marketV2`：15m / 1h / 4h）

> **数据源**：ClickHouse `hl_candles`（目标资产 + `BTC` 基准的 `15m`、`1h`、`4h` 三周期，分别拉取最近 32 / 168 / 48 根已收盘 `is_closed = 1` K 线）+ `hl_funding_rates`（近 7 天 168 条小时费率，含 `premium`）。  
> **实测窗口边界与优雅降级**：实测 Hyperliquid `candleSnapshot` 的 `15m` 仅保留最近约 **52.07 天**（5,000 根），`1h` 覆盖 `208 天`、`4h` 覆盖 `365 天`。因此 Phase 4 的 Validation + Holdout 合计窗口锁在 **48 天以内**以保障 `15m` 全覆盖与预热；若某历史早期时点无 `15m` K 线，则 `tf15m = null` 且 `mtfAlignment` 自动降级为 `1h + 4h` 双周期判定（仍精确输出 `strong_aligned / counter_htf_trend / chop_divergent`，不触发 `pullback_in_htf_trend`）。  
> **陈旧度哨兵**：最近已收盘 K 线距 `asOfMs` 超过阈值（`15m > 45min`、`1h > 2h`、`4h > 8h`）或资金费超过 `3h`，对应子结构置 `null` 并写入 `dataErrors`。

| 字段路径 | 类型 | 数学定义 / 计算规则 | 零前视证明 | Prompt 匿名渲染示例 |
|---|---|---|---|---|
| `marketV2.tf15m` / `tf1h` / `tf4h` | `TimeframeStats \| null` | 每周期包含：<br>- `retShort`（15m: 2h / 1h: 6h / 4h: 24h 收益率）<br>- `emaSlopeBps`（`(EMA8 - EMA21) / EMA21 * 10000`）<br>- `adx14`（0–100 趋势强度；`<18` 震荡、`>=25` 趋势）<br>- `atrPct`（`ATR14 / lastClose`）<br>- `direction`（`'up' \| 'down' \| 'flat'`） | 每周期在 `enforcePointInTime` 独立校验 `openMs + tfMs <= asOfMs && closeMs <= asOfMs` | `15m: down (-0.8%, ADX 21) \| 1h: up (+2.1%, ADX 31) \| 4h: up (+5.4%, ADX 36)` |
| `marketV2.mtfAlignment` | `MtfAlignment` | 三周期相对信号方向的共振状态：<br>- `strong_aligned`：15m/1h/4h 全同向且 1h 或 4h `ADX >= 22`<br>- `pullback_in_htf_trend`：4h 与 1h 同向（`ADX >= 22`），15m 温和逆向回踩（黄金入场结构）<br>- `counter_htf_trend`：逆 1h 与 4h 主趋势<br>- `chop_divergent`：1h 与 4h `ADX < 18` 或三周期方向冲突无主导趋势<br>- `unknown`：缺 1h/4h K 线 | 纯基于上述已收盘三周期指标确定性计算 | `MTF_Alignment: PULLBACK_IN_HTF_TREND` |
| `marketV2.relativeStrengthVsBtc` | `{ rs4hPct, rs24hPct, isBenchmark } \| null` | `assetRet4h - btcRet4h`、`assetRet24h - btcRet24h`（若标的本身为 BTC 则 `isBenchmark = true`，RS 为 `null`） | 双方 K 线均严格 `closeMs <= asOfMs` | `RelStrengthVsBenchmark: +2.4% (4h), +6.1% (24h) [outperforming]` |
| `marketV2.volatility` | `{ vol1hPctRank7d, bbWidthPctRank7d, volRegime }` | 当前 1h 已实现波动率与布林带宽度在近 7d（168 根已收盘 1h K 线）中的百分位（`0..100`）；`volRegime`: `squeeze(<=20) \| normal(21-79) \| expansion(80-94) \| shock(>=95)` | 严格使用 `closeMs <= asOfMs` 的近 168 根 1h K 线 | `VolState: EXPANSION (volP84, bbWidthP82)` |
| `marketV2.funding` | `{ hourlyRate, absHourlyRate, annualizedPct, pctRank7d, delta8h, crowdingSide }` | `absHourlyRate = Math.abs(hourlyRate)`；`pctRank7d` 为当前费率在近 7d 168 条已结算费率中的分位；`crowdingSide` **强制叠加绝对费率底线 `absHourlyRate >= 0.0002`（单小时 `0.02%` / 年化 `~175%`）防低费率噪声**：<br>- `crowded_with_signal`：`absHourlyRate >= 0.0002` 且同向分位极端（多单 `rate >= 0.0002 && pctRank7d >= 90`；空单 `rate <= -0.0002 && pctRank7d <= 10`）；<br>- `crowded_against_signal`：`absHourlyRate >= 0.0002` 且反向分位极端（多单 `rate <= -0.0002 && pctRank7d <= 10`；空单 `rate >= 0.0002 && pctRank7d >= 90`）；<br>- 其余为 `neutral` | 严格 `funding_time_ms <= asOfMs` | `Funding: +0.042%/h (ann +368%, 7d P94, rising) [CROWDED_WITH_SIGNAL]` |
| `marketV2.structure` | `{ posInRange24h, posInRange7d, breakoutState }` | `posInRange = (whalePx - low) / max(eps, high - low)`（裁剪至 `[-0.2, 1.2]`，超出 `[0,1]` 代表突破）；`breakoutState`: `fresh_breakout_with_signal \| near_favorable_sr \| mid_range_no_edge \| into_adverse_sr` | `high`/`low` 严格来自已收盘 1h（24h）与 4h（7d）K 线 | `RangePos: 24h=0.88, 7d=0.96 [FRESH_BREAKOUT_WITH_SIGNAL]` |

#### 域 D：实时行业 / 媒体 / 宏观情报特征（`intelV2`）

> **数据源**：ClickHouse 物理脱敏视图 `echelonfi.v_intel_media_anonymized` + `echelonfi.intel_macro_indices`（由数据中心情报管线写入并预处理为结构化匿名标签）。  
> **红队级防记忆泄露设计（核心亮点）**：
> 1. **双时间戳与传播滞后锁死**：统一查询硬门控列 `effective_available_at_ms <= asOfMs`（实时积累 RSS 为 `greatest(published_at_ms, ingested_at_ms)`；历史回溯源 Binance CMS 公告加 `+5min` 传播滞后，Alternative.me Fear & Greed 日度 UTC 00:00 加 **`+1h`** 即 UTC 01:00 后可见）；`intel_media_items` 采用 `MergeTree` + Immutable First-Seen 杜绝事后改稿覆写历史。
> 2. **原文彻底隔离墙**：决策与回测代码**仅允许查询 `v_intel_media_anonymized`**，物理上不接触 `raw_title`、`raw_summary`、`canonical_url` 或任何媒体/人物/机构/交易所/币种实体名。下游只能看到低基数抽象枚举 + 聚合数值 + 5 分宽桶区间，使 LLM **无法从事件描述或精确数值指纹反推出具体历史日期**！

| 字段路径 | 类型 | 数学定义 / 计算规则 | 零前视 & 防记忆泄露证明 | Prompt 匿名渲染示例 |
|---|---|---|---|---|
| `intelV2.mediaCoverageMode` | `'full_rss_and_macro'\|'macro_and_exchange_only'\|'unavailable'` | 与数据中心一致的覆盖模式：冷启动历史回测窗仅含 F&G + Binance 公告（`macro_and_exchange_only`），部署积累 9 源 RSS 后为 `full_rss_and_macro`，彻底缺覆盖为 `unavailable`（绝不伪造「无风险」） | 校验 watermark 覆盖区间 | `IntelCoverage: MACRO_AND_EXCHANGE_ONLY` / `FULL_RSS_AND_MACRO` |
| `intelV2.macroRiskLevel6h` | `0\|1\|2\|3\|4 \| null` | 近 6h `impact_scope IN ('market_wide','major_only')` 情报的最高 `severity_level`（0无/1低/2中/3高冲击/4黑天鹅） | 严格 `published_at_ms + lag <= asOfMs`；无任何原文 | `MacroShock6h: 3/4 (HIGH)` |
| `intelV2.assetOrSectorShock6h` | `0\|1\|2\|3\|4 \| null` | 近 6h 匹配本标的或同资产类（`asset_tags` 仅在 SQL 过滤层使用，不输出币名）的最高 `severity_level` | SQL 内匹配，输出仅为 0–4 整数 | `Target/SectorShock6h: 1/4 (LOW)` |
| `intelV2.dominantEventCategory6h` | `EventCategory` | 近 6h 最高严重度事件的抽象类别（8 选 1 固定枚举）：`none \| macro_rate_cpi \| regulatory_enforcement \| exchange_or_protocol_hack \| stablecoin_depeg \| liquidation_cascade \| etf_or_institutional_flow \| market_structure_other` | 仅抽象类别，绝不透露具体是哪家机构/哪个数值/哪次会议 | `DominantEvent6h: exchange_or_protocol_hack` |
| `intelV2.sentiment6h` / `sentiment24h` | `number \| null` | 近 6h / 24h 情绪得分均值（`[-1.0, +1.0]`）及斜率 `sentimentShift = sentiment6h - sentiment24h` | 仅统计 `<= asOfMs` 窗口 | `Sentiment: 6h=-0.62, 24h=-0.15 (sharp deterioration)` |
| `intelV2.newsVolumeZScore6h` | `number \| null` | **仅在 `mediaCoverageMode === 'full_rss_and_macro'` 下计算**：近 6h 情报条数相对过去 7 天每 6h 均值的 Z-score（识别突发事件信息潮，如 `>= 2.5`）。在 `macro_and_exchange_only`（稀疏 Binance 公告）与 `unavailable` 模式下**强制置 `null`**（杜绝 2 条上新公告即 Z>2.5 误触发 `news-macro-shock`！） | 仅用 `[asOfMs - 7d, asOfMs]` 历史基线 | `NewsBurstZ: +3.1σ` / `N/A (sparse feed)` |
| `intelV2.eventDirectionalBias` | `'tailwind'\|'headwind'\|'two_way_shock'\|'neutral'` | 确定性数学公式（令 $S_{\max}=\max(\text{macroRiskLevel6h}??0, \text{assetOrSectorShock6h}??0)$，$s_6=\text{sentiment6h}??0$，$\text{dir}=+1\text{ (buy)}/-1\text{ (sell)}$）：<br>1. `mediaCoverageMode==='unavailable'` 或 ($S_{\max}===0 \land \|s_6\| < 0.25$) → `'neutral'`；<br>2. $S_{\max} \ge 3$ 且 `dominantEventCategory6h ∈ {'exchange_or_protocol_hack','stablecoin_depeg','macro_rate_cpi'}` 且 $\|s_6\| < 0.35$ → `'two_way_shock'`；<br>3. $\text{dir}\cdot s_6 \le -0.25$ 或 ($S_{\max} \ge 3 \land \text{dir}\cdot s_6 < 0$) → `'headwind'`；<br>4. $\text{dir}\cdot s_6 \ge +0.25$ 且非 (`buy` 且 `dominantEventCategory6h ∈ {'exchange_or_protocol_hack','stablecoin_depeg'}`) → `'tailwind'`；<br>5. 其余 → `'neutral'` | 确定性规则，无文本 | `IntelBiasForSignal: HEADWIND` |
| `intelV2.fearGreedBucket` | `FearGreedBucket \| null` | 将 Alternative.me 0–100 指数**量化为 5 分宽桶 + 区间标签**（如 `15-20 (extreme_fear)`、`75-80 (greed)`）及 24h 变化方向（`falling_fast \| falling \| flat \| rising \| rising_fast`） | **故意分桶去精确指纹**，防止 LLM 用历史 F&G 精确数字猜日期 | `MarketFearGreed: 15-20 (extreme_fear, falling_fast)` |

#### 域 E：用户组合与风控状态（`portfolio`）

> **数据源**：实盘来自 `copy-engine-service` 实时持仓与当日 PnL 账本（传给 `decision-service`）；回测来自 `copy-preview-simulator` 时间推进主循环的当前 `asOfMs` 状态（与实盘 100% 同构）。

| 字段路径 | 类型 | 数学定义 / 计算规则 | Prompt 匿名渲染示例 |
|---|---|---|---|
| `portfolio.riskPreference` | `'conservative'\|'balanced'\|'aggressive'` | 用户设置的风险偏好档位（**严禁写入 Prompt**，仅用于 `combineDecisionV2` 后处理门控与上限切分，消除「模型先验缩水 + 后处理门槛」的双重保守偏移，并使三档用户共享同一 `promptHash` 缓存！） | *不写入 Prompt（仅后处理使用）* |
| `portfolio.totalMarginUtilizationPct` | `number` | 当前已占保证金 ÷ 账户当前净值（`0..1`） | `MarginUsed: 38%` |
| `portfolio.sameDirectionExposurePct` | `number` | 当前所有未平仓位中，与本信号**同方向（多/空）**的保证金占用 ÷ 账户当前净值（识别多锦鲤同向撞车！） | `SameDirExposure: 32%` |
| `portfolio.sameAssetExistingExposurePct` | `number` | 本账户已持有**同一标的同方向**的保证金占比（识别双锦鲤重叠开同一个币） | `SameAssetSameDir: 15% (already exposed)` |
| `portfolio.openPositionsCount` | `number` | 当前在仓头寸数量 | `OpenPositions: 4` |
| `portfolio.dailyPnlPct` | `number` | 当日已实现 + 当前未实现浮亏（含浮亏口径，修复 `audit-quant.md` P2-11）÷ 当日起初净值 | `DailyPnL(incl.UPnL): -6.4%` |
| `portfolio.distanceToDailyCircuitBreakerPct` | `number` | `(dailyMaxLossPct + min(0, dailyPnlPct)) / dailyMaxLossPct`（`1.0` 满血，`<= 0.25` 临近熔断） | `CircuitBreakerHeadroom: 36% left` |
| `portfolio.userMaxAllowedMultiplier` | `number` | 账户策略允许的最高仓位倍数上限（`1.0` 或 `1.25`；保守档在 `combineDecisionV2` 恒封顶 `1.0`，执行层硬受 `maxSingleMarginRatio` 与 `availableCash` 约束） | `MaxAllowedMult: 1.25x (hard-capped by single-margin limit)` |

---

## 3. 多套正交可组合的决策 Skill 模板库（首批 8 套）

### 3.1 设计原则与正交防冲突体系

1. **为什么需要 Skill 体系而不是把所有规则堆进一个超级长 Prompt？**
   - `gemini-decision-2` 是面向结构化裁决的分类/校准模型，长而泛泛的通识清单会导致**注意力稀释（Attention Dilution）**，让模型退回到「中庸保守、全给 0.5x」的默认先验。
   - **按情境动态路由 1–3 个高度相关的 Skill**，能让模型在正确的情境下拿到最犀利的判定标准与反例边界（例如：浮亏加仓时聚焦拆解马丁风险；三周期顺势回踩时明确纠偏「不要因为波动率高就错杀顺势单」）。
2. **严格正交与互斥矩阵（解决冲突与重叠）**：
   8 套 Skill 严格对齐 PG `decision.prompt_skills.category`（8 枚举一一对应）与索引排序规则（**`priority ASC`，数值越小优先级越高**），并带有显式静态互斥声明 `incompatible_skills`：

| 优先级（`ASC`） | Skill ID | `category` 枚举 | 核心职责 | 互斥 Skill（`incompatible_skills`） |
|---:|---|---|---|---|
| **10** | `martingale-knife-guard` | `anti_martingale` | 拦截浮亏逆势摊平、马丁倍投、深水接飞刀 | `high-conviction-sizing`, `trend-resonance` |
| **20** | `news-macro-shock` | `macro_news` | 应对突发监管/黑客/脱锚/宏观剧震与情绪崩塌 | `high-conviction-sizing` |
| **30** | `portfolio-concentration-guard` | `portfolio_risk` | 防多锦鲤同向撞车、同标的重叠敞口、临近单日熔断 | `high-conviction-sizing` |
| **40** | `chop-whipsaw-filter` | `regime_filter` | 拦截低 ADX 多周期打架的震荡磨损市（纠正 V1 `S05` 误放） | `trend-resonance`, `high-conviction-sizing` |
| **50** | `funding-crowded-squeeze` | `crowding` | 识别同向极端拥挤资金费挤仓风险（亦辨识反向逼空燃料） | `[]`（同向拥挤由 `high-conviction-sizing` 自身 DSL 显式排除；反向逼仓燃料允许与进攻 Skill 共存） |
| **60** | `koi-cold-streak-brake` | `koi_state` | 锦鲤连亏、深回撤、扛巨额浮亏或涉足不擅长维度时踩刹车 | `high-conviction-sizing` |
| **70** | `trend-resonance` | `trend` | 识别三周期共振或大趋势+15m回踩（纠正 V1 `S04` 误杀） | `chop-whipsaw-filter`, `martingale-knife-guard` |
| **80** | `high-conviction-sizing` | `sizing` | 多维共振、零红牌防守 Skill 触发时，授权评估 `1.0x ~ 1.25x` 仓位 | `martingale-knife-guard`, `news-macro-shock`, `portfolio-concentration-guard`, `chop-whipsaw-filter`, `koi-cold-streak-brake` |

3. **触发条件 DSL 规范（纯零前视、极简平面 AST、零过度设计）**：
   - 仅支持 `all`（逻辑与）、`any`（逻辑或）两层嵌套和 8 个纯比较操作符：`eq`、`neq`、`in`、`gt`、`gte`、`lt`、`lte`、`is_not_null`；
   - 左操作数 `field` 必须为 `DecisionFeaturesV2` 或 `UserPortfolioContext` 的白名单字段路径；若字段为 `null`，除 `eq: null` 外比较恒返回 `false`（绝不误触发！）；
   - 全部存储在 PostgreSQL `decision.prompt_skills.trigger_dsl (JSONB)`，支持版本化迭代与 A/B 对比。

---

### 3.2 首批 8 套 Skill 完整规格（v1.0.0）

#### Skill 1：`martingale-knife-guard@v1.0.0`（马丁摊平与逆势接飞刀拦截器）
- **优先级（`ASC`）**：`10`｜**`category`**：`anti_martingale`｜**互斥**：`["high-conviction-sizing", "trend-resonance"]`｜**Token 预算**：`<= 150 tokens`
- **触发条件 DSL**：
```json
{
  "any": [
    { "field": "behavior.intentType", "op": "eq", "value": "losing_martingale_add" },
    {
      "all": [
        { "field": "behavior.pyramidAddCount", "op": "gte", "value": 2 },
        { "field": "behavior.unrealizedPnlAtSignalPct", "op": "lt", "value": 0 }
      ]
    },
    {
      "all": [
        { "field": "behavior.chaseExtensionAtr1h", "op": "lte", "value": -2.2 },
        { "field": "marketV2.mtfAlignment", "op": "eq", "value": "counter_htf_trend" }
      ]
    }
  ]
}
```
- **注入 Prompt 准则（English）**：
  > **[SKILL: martingale-knife-guard]**  
  > The trader is averaging down into an underwater position or catching a falling knife against higher-timeframe momentum. Copy-followers carry tight stop-losses (typically 5–10%) and CANNOT survive a whale's deep-pocket martingale recovery.  
  > - Assign HIGH `trap_risk` (>0.75) and prefer `0%` (skip) if `ExistingPosUPnL <= -2%`, `AddIndex >= #2` while underwater, or `PosExpansion >= 1.5x` on a losing leg.  
  > - Even a high historical win rate does NOT excuse underwater averaging down (it often masks disposition-effect bag-holding).
- **反例警戒线（Counter-Example Guardrail）**：
  > - *Do NOT over-trigger* when `Intent` is `INITIAL_OPEN` (not an add) by a `mean_reversion_swing` trader with proven same-side/same-regime NetPF >= 1.5 near 7d S/R and calm volatility (`volRegime != shock`) — in that edge case, consider `25%` probe instead of blind 0%.

---

#### Skill 2：`news-macro-shock@v1.0.0`（宏观与行业突发事件风控器）
- **优先级（`ASC`）**：`20`｜**`category`**：`macro_news`｜**互斥**：`["high-conviction-sizing"]`｜**Token 预算**：`<= 150 tokens`
- **触发条件 DSL**：
```json
{
  "all": [
    { "field": "intelV2.mediaCoverageMode", "op": "neq", "value": "unavailable" },
    {
      "any": [
        { "field": "intelV2.macroRiskLevel6h", "op": "gte", "value": 3 },
        { "field": "intelV2.assetOrSectorShock6h", "op": "gte", "value": 3 },
        { "field": "intelV2.newsVolumeZScore6h", "op": "gte", "value": 2.5 },
        { "field": "intelV2.eventDirectionalBias", "op": "eq", "value": "headwind" }
      ]
    }
  ]
}
```
- **注入 Prompt 准则（English）**：
  > **[SKILL: news-macro-shock]**  
  > Elevated anonymized macro or sector-level shock detected within the past 6h (e.g., hack, depeg, regulatory enforcement, liquidation cascade, or macro rate/CPI shock). Execution slippage and two-way stop-hunt wicks expand drastically for delayed copy-followers.  
  > - If `Shock >= 3/4` AND `IntelBiasForSignal` is `HEADWIND` or `TWO_WAY_SHOCK`, raise `trap_risk` sharply and restrict allocation to `0%` (skip) or at most `25%`.  
  > - If `DominantEvent6h` is `exchange_or_protocol_hack` or `stablecoin_depeg` on `LONG` entries, treat as severe tail-risk (`risk_severity >= 4`) unless strong reversal confirmation exists.
- **反例警戒线**：
  > - *Do NOT reflexively block* a `SHORT` trend-aligned entry (`MTF_Alignment = strong_aligned`, `IntelBiasForSignal = tailwind`) during a negative macro/liquidation cascade if `ChaseExtension < +2.0 ATR` and `Funding` is NOT severely crowded short — riding a validated bearish cascade can be positive-EV with reduced `50%–75%` size.

---

#### Skill 3：`portfolio-concentration-guard@v1.0.0`（组合级同向防撞车与熔断保护器）
- **优先级（`ASC`）**：`30`｜**`category`**：`portfolio_risk`｜**互斥**：`["high-conviction-sizing"]`｜**Token 预算**：`<= 140 tokens`
- **触发条件 DSL**：
```json
{
  "any": [
    { "field": "portfolio.sameDirectionExposurePct", "op": "gte", "value": 0.40 },
    { "field": "portfolio.sameAssetExistingExposurePct", "op": "gte", "value": 0.15 },
    { "field": "portfolio.totalMarginUtilizationPct", "op": "gte", "value": 0.65 },
    { "field": "portfolio.distanceToDailyCircuitBreakerPct", "op": "lte", "value": 0.35 }
  ]
}
```
- **注入 Prompt 准则（English）**：
  > **[SKILL: portfolio-concentration-guard]**  
  > The follower portfolio already carries heavy correlated directional exposure, overlapping exposure on the same asset, high margin utilization, or low remaining headroom before daily circuit-breaker. Multiple whales entering the same direction creates hidden correlation blow-up risk.  
  > - Strictly cap sizing: prefer `0%` or `25%` when `SameAssetSameDir >= 15%` or `CircuitBreakerHeadroom <= 25%`.  
  > - Only allow `50%` if this signal is a superior A+/S-grade trend setup that clearly beats marginal risk. NEVER recommend `100%` or `125%`.
- **反例警戒线**：
  > - *Do NOT treat* an opposite-direction hedge trade (`SameDirExposure` low even though `MarginUsed` is moderately high) as directional crowding; judge marginal portfolio risk, not raw position count alone.

---

#### Skill 4：`chop-whipsaw-filter@v1.0.0`（低 ADX 震荡绞肉机过滤器）
- **优先级（`ASC`）**：`40`｜**`category`**：`regime_filter`｜**互斥**：`["trend-resonance", "high-conviction-sizing"]`｜**Token 预算**：`<= 150 tokens`
- **触发条件 DSL**：
```json
{
  "any": [
    { "field": "marketV2.mtfAlignment", "op": "eq", "value": "chop_divergent" },
    {
      "all": [
        { "field": "marketV2.tf1h.adx14", "op": "lt", "value": 18 },
        { "field": "marketV2.tf4h.adx14", "op": "lt", "value": 18 }
      ]
    },
    {
      "all": [
        { "field": "marketV2.structure.breakoutState", "op": "eq", "value": "mid_range_no_edge" },
        { "field": "marketV2.volatility.volRegime", "op": "eq", "value": "normal" },
        { "field": "marketV2.tf1h.adx14", "op": "lt", "value": 22 },
        { "field": "marketV2.mtfAlignment", "op": "neq", "value": "strong_aligned" }
      ]
    }
  ]
}
```
- **注入 Prompt 准则（English）**：
  > **[SKILL: chop-whipsaw-filter]**  
  > Market structure is range-bound / whipsaw (low ADX across 1h & 4h or conflicting timeframes, mid-range entry). **CRITICAL CORRECTION**: Calm low-volatility chop is NOT "safe" for copy-trading — after 15s delay, taker+builder fees (~19bps round-trip) and slippage, directionless chop produces persistent negative expectancy!  
  > - Raise `trap_risk` for mid-range entries (`RangePos` 0.30–0.70) and default to `0%` (skip) or `25%` unless the trader has proven positive `Same Regime(chop)` NetPF >= 1.6 with >= 5 RTs.  
  > - Penalize high-frequency traders (`TradesPerDay > 4`) inside chop as fee-churn.
- **反例警戒线**：
  > - *Do NOT skip* a clean volatility-compression breakout (`VolState = SQUEEZE` + `FRESH_BREAKOUT_WITH_SIGNAL` + 15m momentum aligned) merely because lagging 4h ADX is still `< 18` — compression breakouts are early trend initiations, allow `50%–75%`.

---

#### Skill 5：`funding-crowded-squeeze@v1.0.0`（资金费率拥挤度与挤仓评估器）
- **优先级（`ASC`）**：`50`｜**`category`**：`crowding`｜**互斥**：`[]`（静态空集；当 `crowdingSide == 'crowded_with_signal'` 时由 `high-conviction-sizing` 自身 DSL 显式排除，反向逼仓燃料允许与进攻 Skill 合法组合）｜**Token 预算**：`<= 145 tokens`
- **触发条件 DSL**（对 7d 分位分支强制叠加绝对费率底线 `absHourlyRate >= 0.0002` 防低费率噪声白占槽位）：
```json
{
  "any": [
    { "field": "marketV2.funding.crowdingSide", "op": "in", "value": ["crowded_with_signal", "crowded_against_signal"] },
    {
      "all": [
        { "field": "marketV2.funding.absHourlyRate", "op": "gte", "value": 0.0002 },
        {
          "any": [
            { "field": "marketV2.funding.pctRank7d", "op": "gte", "value": 90 },
            { "field": "marketV2.funding.pctRank7d", "op": "lte", "value": 10 }
          ]
        }
      ]
    }
  ]
}
```
- **注入 Prompt 准则（English）**：
  > **[SKILL: funding-crowded-squeeze]**  
  > Funding rate is at a 7-day extreme. Evaluate **asymmetric squeeze dynamics**:  
  > - **Crowded WITH signal (`CROWDED_WITH_SIGNAL`)**: Entry joins an over-leveraged herd paying heavy carry; if combined with `ChaseExtension >= +1.8 ATR` or `into_adverse_sr`, squeeze/flush risk is acute — raise `trap_risk`, reduce to `0%–25%`.  
  > - **Crowded AGAINST signal (`CROWDED_AGAINST_SIGNAL`)**: Follower gets PAID positive carry and has forced-liquidation squeeze fuel IF higher-timeframe momentum confirms the signal direction; treat as constructive tailwind (not a risk penalty!).
- **反例警戒线**：
  > - *Do NOT blindly short* simply because funding is high (`CROWDED_AGAINST_SIGNAL`) when `MTF_Alignment = counter_htf_trend` in a parabolic uptrend — early top-picking gets liquidated before funding mean-reverts.

---

#### Skill 6：`koi-cold-streak-brake@v1.0.0`（锦鲤状态失调与错配刹车器）
- **优先级（`ASC`）**：`60`｜**`category`**：`koi_state`｜**互斥**：`["high-conviction-sizing"]`｜**Token 预算**：`<= 145 tokens`
- **触发条件 DSL**：
```json
{
  "any": [
    { "field": "koiV2.recentForm.streak", "op": "lte", "value": -3 },
    { "field": "koiV2.recentForm.drawdownFromPeak30dPct", "op": "lte", "value": -0.15 },
    { "field": "koiV2.accountUnrealizedPnlRatio", "op": "lte", "value": -0.15 },
    {
      "all": [
        { "field": "koiV2.byAssetClass.rtCount", "op": "gte", "value": 4 },
        { "field": "koiV2.byAssetClass.netProfitFactor", "op": "lt", "value": 0.85 }
      ]
    },
    {
      "all": [
        { "field": "koiV2.byDirection.rtCount", "op": "gte", "value": 4 },
        { "field": "koiV2.byDirection.netProfitFactor", "op": "lt", "value": 0.85 }
      ]
    }
  ]
}
```
- **注入 Prompt 准则（English）**：
  > **[SKILL: koi-cold-streak-brake]**  
  > Trader shows acute regime mismatch, tilt/cold-streak (`Streak <= -3`), deep 30d drawdown, heavy hidden account underwater PnL, or poor historical expectancy on THIS specific asset-class/direction slice.  
  > - Watch especially for **tilt sizing** (`RelSize >= 1.8x` right after a losing streak): strongly suspect revenge trading and assign `0%` (skip).  
  > - If specialized slice NetPF < 0.85 with >= 4 RTs, discount the trader's overall tier and step down to `0%–25%` until form recovers.
- **反例警戒线**：
  > - *Do NOT permanently blacklist* a proven trend-follower (`30d NetPF >= 1.8`, `Payoff >= 2.0`) solely for 3 small stop-outs (`Recent30dDD > -6%`, `RelSize <= 1.2x`) when entering a textbook `strong_aligned` breakout — trend systems naturally take small probe losses before catching a big wave; reduce to `50%` instead of hard `0%`.

---

#### Skill 7：`trend-resonance@v1.0.0`（多周期顺势共振与主浪护航器）
- **优先级（`ASC`）**：`70`｜**`category`**：`trend`｜**互斥**：`["chop-whipsaw-filter", "martingale-knife-guard"]`｜**Token 预算**：`<= 155 tokens`
- **触发条件 DSL**：
```json
{
  "all": [
    { "field": "marketV2.mtfAlignment", "op": "in", "value": ["strong_aligned", "pullback_in_htf_trend"] },
    { "field": "behavior.intentType", "op": "in", "value": ["initial_open", "winning_pyramid_add", "breakeven_scale_add"] }
  ]
}
```
- **注入 Prompt 准则（English）**：
  > **[SKILL: trend-resonance]**  
  > Validated higher-timeframe trend alignment (`strong_aligned` or `pullback_in_htf_trend`) with constructive entry intent (initial open or winning pyramid add). **CRITICAL CORRECTION**: Do NOT penalize elevated trend volatility (`EXPANSION` / active downtrend shorting) as "high risk" — sustained directional waves on both LONG and SHORT sides are the primary source of fat-tail copy-trading alpha!  
  > - Reward `pullback_in_htf_trend` with modest `ChaseExtension` (`-0.5 to +1.2 ATR`) and aligned `RelStrengthVsBenchmark` (outperforming on longs, underperforming on shorts).  
  > - Prefer `75%–100%` allocation (and `expected_rr_bucket >= 3`) when no severe counter-signals exist; do NOT lazily default to `50%`.
- **反例警戒线**：
  > - *Do NOT give full size* if `ChaseExtension >= +2.3 ATR` (late vertical climax chase where a routine pullback hits the follower's 8% stop) OR `Funding = CROWDED_WITH_SIGNAL` at extreme — trim to `50%` (or `25%` if both occur).

---

#### Skill 8：`high-conviction-sizing@v1.0.0`（高确信顺势增仓评估器）
- **优先级（`ASC`）**：`80`｜**`category`**：`sizing`｜**互斥**：`["martingale-knife-guard", "news-macro-shock", "portfolio-concentration-guard", "chop-whipsaw-filter", "koi-cold-streak-brake"]`｜**Token 预算**：`<= 150 tokens`
- **触发条件 DSL**：
```json
{
  "all": [
    { "field": "portfolio.userMaxAllowedMultiplier", "op": "gt", "value": 1.0 },
    { "field": "signal.assetClass", "op": "neq", "value": "HIP-3" },
    { "field": "marketV2.mtfAlignment", "op": "in", "value": ["strong_aligned", "pullback_in_htf_trend"] },
    { "field": "behavior.intentType", "op": "in", "value": ["initial_open", "winning_pyramid_add"] },
    { "field": "behavior.chaseExtensionAtr1h", "op": "lte", "value": 1.6 },
    { "field": "behavior.chaseExtensionAtr1h", "op": "gte", "value": -0.8 },
    { "field": "marketV2.funding.crowdingSide", "op": "neq", "value": "crowded_with_signal" },
    {
      "any": [
        { "field": "intelV2.mediaCoverageMode", "op": "eq", "value": "unavailable" },
        {
          "all": [
            { "field": "intelV2.macroRiskLevel6h", "op": "lt", "value": 3 },
            { "field": "intelV2.assetOrSectorShock6h", "op": "lt", "value": 3 },
            { "field": "intelV2.eventDirectionalBias", "op": "neq", "value": "headwind" }
          ]
        }
      ]
    },
    { "field": "koiV2.overall.rtCount", "op": "gte", "value": 6 },
    { "field": "koiV2.overall.netProfitFactor", "op": "gte", "value": 1.5 },
    { "field": "koiV2.recentForm.streak", "op": "gte", "value": 0 }
  ]
}
```
> *注（历史新闻覆盖口径说明）*：免费 RSS 源仅自 Phase 2 部署日起积累，冷启动历史回测窗口实际处于 `macro_and_exchange_only`（F&G + Binance 公告全覆盖，RSS 为 0）；若个别时段彻底无覆盖则为 `unavailable`，Prompt 诚实写 `IntelCoverage: UNAVAILABLE`（绝不伪装成 `0/4` 无冲击），并在 Phase 4 报告中单独分列「全 RSS 覆盖子段」与「宏观/公告历史子段」的指标对照。
- **注入 Prompt 准则（English）**：
  > **[SKILL: high-conviction-sizing]**  
  > All defensive guardrails are clear, portfolio risk budget is ample, trader track record is proven (`NetPF >= 1.5`, non-negative streak), and entry is clean higher-timeframe trend alignment without chasing.  
  > - You are explicitly authorized to evaluate the `125%` conviction-boost tier (subject to follower hard margin caps) ONLY when **all three** hold: ① specialized slice (`Same AssetClass` or `Same Side` or `Same Regime`) confirms edge (`NetPF >= 1.6`), ② `RelStrengthVsBenchmark` confirms directional leadership, ③ `expected_rr_bucket` is clearly asymmetric (`>= 3`).  
  > - Otherwise select `100%` standard full size.
- **反例警戒线**：
  > - *NEVER select `125%`* on illiquid `HIP-3` assets (high execution slippage erodes boosted leverage) or when specialized slice sample is `< 3 RTs` — cap at `100%`.

---

### 3.3 Skill 模板库版本化与 A/B 管理（PostgreSQL 存储契约）

Skill 模板全部持久化于 PostgreSQL `decision.prompt_skills`（已通过看板 `#147` 与 `@dc-architect` 对齐表字段），支持：
- **不可变语义版本**：复合唯一键 `(skill_id, version)`，已发布参与过实验的版本禁止原地修改，任何修订必须派生新版本号并记录 `parent_version` 与 `created_by_round_id`；
- **生命周期状态机**：`draft → validation → active → archived`，生产实盘仅加载指定 `assembler_profile` 绑定的 `active` 版本快照（进程内存缓存 + 版本号强校验，回测按 `experiment_round_id` 精确锁定历史 Skill 版本集合，保证 100% 可复现！）；
- **A/B 与消融支持**：回测或影子实盘可通过注入不同的 `ActiveSkillsRegistry` 集合（如关闭某个 Skill 做 Ablation Study，或对比 `v1.0.0` vs `v1.1.0`）直接产出配对 Alpha 差值。

---

## 4. 实时提示词组装器（Prompt Assembler）架构

### 4.1 全链路数据流与组件边界

```mermaid
flowchart LR
    PIT["PointInTimeSource<br/>(CH/HL严格 <= asOfMs)"] --> FB["buildDecisionFeaturesV2<br/>(纯函数, 零 Date.now)"]
    PORT["UserPortfolioContext<br/>(实盘账本 / 回测时点态)"] --> HV["evaluateHardVetoV2<br/>(用户硬风控否决)"]
    FB --> HV
    HV -- "hardVeto=true" --> SKIP["直接输出 skip (0x)<br/>不调用模型"]
    HV -- "passed" --> RT["Skill Router & Conflict Resolver<br/>(Trigger DSL + 优先级 + 互斥, <=3个)"]
    REG["ActiveSkillsRegistry<br/>(PG 版本快照)"] --> RT
    FB --> RT
    PORT --> RT
    RT --> REND["6-Section Anonymous Renderer<br/>+ Leak Gate 静态安检门"]
    REND --> GEM["gemini-decision-2<br/>(无延迟预算, 60s防挂死)"]
    GEM -- "unavailable/error" --> CSKIP["保守 skip (0x)<br/>绝不降级规则层"]
    GEM -- "rawAnswers (含完整分布)" --> COMB["combineDecisionV2<br/>(连续概率映射 + 放大4重护栏 + 组合硬上限)"]
    COMB --> LOG["PG decision.decisions &<br/>CH model_decisions (不可变)"]
    LOG --> OUT["离线异步回填<br/>CH model_decision_outcomes"]
    OUT --> WIKI["v_model_decision_dataset -> LLM Wiki"]
```

### 4.2 组装器输入 / 输出契约（`packages/decision-core/src/assembler/`）

```ts
export interface SkillDefinition {
  skillId: string;
  version: string;
  category:
    | 'trend'
    | 'regime_filter'
    | 'anti_martingale'
    | 'crowding'
    | 'macro_news'
    | 'koi_state'
    | 'portfolio_risk'
    | 'sizing';
  /** 与 PG idx_prompt_skills_status_priority 一致：数值越小优先级越高（ASC） */
  priority: number;
  incompatibleSkills: readonly string[];
  triggerDsl: TriggerExpr;
  promptBlockEn: string;
  counterExamplesEn: string;
  maxTokens: number;
}

export interface ActiveSkillsRegistry {
  assemblerVersion: string;
  questionsVersion: string;
  skills: readonly SkillDefinition[];
  maxMatchedSkills: number; // 默认 3，严禁超过 3
}

export interface AssembledPrompt {
  /** 实际传给 gemini-decision-2 的 input 文本（100% 匿名化） */
  input: string;
  /** 本次调用的 5 题正交问题集（DECISION_QUESTIONS_V2） */
  questions: Decisions.CreateDecisionRequest['questions'];
  /** 含问题摘要的完整审计归档文本 */
  promptInput: string;
  /** SHA-256 哈希，用于去重与实验复现校验 */
  promptHash: string;
  assemblerVersion: string;
  questionsVersion: string;
  matchedSkillIds: string[];
  /** 与 matchedSkillIds 下标一一对齐（匹配 CH model_decisions.skill_versions Array 类型） */
  skillVersions: string[];
  /** 被互斥规则屏蔽或超 3 个上限截断的候选 Skill（供 Phase 4 诊断路由冲突） */
  suppressedSkills: Array<{ skillId: string; reason: 'incompatible' | 'cap_exceeded'; bySkillId?: string }>;
  estimatedTokens: number;
}
```

### 4.3 路由、互斥消解与 Token 预算控制算法

1. **逐条求值**：用纯函数 `evaluateTriggerDsl(skill.triggerDsl, features, portfolio)` 筛选所有命中的候选 Skill（若特征字段为 `null` 则该原子条件返回 `false`）；
2. **确定性排序**：按 `priority ASC, skillId ASC` 排序（与 PG `idx_prompt_skills_status_priority` 索引严格一致，确保实盘与回测、不同 JS 引擎下的拼接顺序逐字节一致！）；
3. **贪心互斥消解 + 上限封顶（`MAX_MATCHED_SKILLS = 3`）**：
   - 遍历排序后的候选列表，维护已选集合 `selected`；
   - 若候选 `s` 与 `selected` 中任意已选 Skill 互列于 `incompatibleSkills`（双向检查），则跳过并记入 `suppressedSkills`；
   - 若 `selected.length === 3`，截断剩余低优先级 Skill 并记入 `suppressedSkills`；
   - **特例安全锁**：若 `selected` 为空（典型中性平淡场景），不额外注水，仅挂载 3 行精简 `base-neutral-rubric`（确保任何信号都有清晰评判标准，同时绝不堆废话）。
4. **总 Token 预算监控**：
   - 固定 5 段结构化特征正文约 `350 ~ 500 tokens`；
   - 1–3 个命中 Skill（含反例警戒线）约 `150 ~ 460 tokens`；
   - 5 道精化 `questions` 指令约 `400 ~ 480 tokens`；
   - **整次调用输入控制在 `900 ~ 1,450 tokens`**（与 Spike 4 实测的 `1,097 tokens` 基本持平，信息密度提升 **5 倍以上**，且不会触发长上下文注意力衰减！）。

### 4.4 固定 6 段高信噪比 100% 匿名化渲染模板

```text
=== [1] SIGNAL & TRADER ACTION SEMANTICS (anonymized, point-in-time) ===
Action: ADD LONG | AssetClass: altcoin perpetual | TraderLev: 5x | RelSize: 1.45x median (P78)
Intent: WINNING_PYRAMID_ADD | ExistingPosUPnL: +3.2% | AdverseMove: 0.00 ATR | AddIndexInRound: #1 | PosExpansion: 1.50x
ChaseExtension(vs 1h EMA20): +0.85 ATR (healthy) | LastTradeAge: 42min ago

=== [2] TRADER POINT-IN-TIME SPECIALIZED PROFILE (past 30d, closed RTs before t only) ===
Tier(PIT): A | Style(PIT): trend_swing | Overall: 19 RTs, 0.9/d, HoldMed 9.2h, WR 57.9%, NetPF 2.04, Payoff 1.48
Same AssetClass(altcoin): 12 RTs, WR 66.7%, NetPF 2.35
Same Side(LONG): 11 RTs, WR 63.6%, NetPF 2.18
Same Regime(trend): 14 RTs, WR 64.3%, NetPF 2.41
RecentForm: Last5=[W,L,W,W,W], Streak=+3, Recent30dDD=-3.1%, AccountUPnL=+4.8%

=== [3] MULTI-TIMEFRAME CLOSED MARKET STRUCTURE (strictly closed bars <= t) ===
MTF_Alignment: PULLBACK_IN_HTF_TREND
15m(2h): -0.6% (EMA -12bps, ADX 19, ATR 0.45%) | 1h(6h): +2.4% (EMA +48bps, ADX 29, ATR 1.10%) | 4h(24h): +6.2% (EMA +115bps, ADX 34, ATR 2.30%)
RelStrengthVsBenchmark: +1.8% (4h), +4.9% (24h) [outperforming]
VolState: NORMAL (volP62, bbWidthP58) | RangePos: 24h=0.72, 7d=0.81 [NEAR_FAVORABLE_SR]
Funding(hourly): +0.0090% (ann +79%, 7d P54, flat) [NEUTRAL] | DataLag: 15m=6m, 1h=21m, 4h=141m

=== [4] ANONYMIZED MACRO & SECTOR INTEL (strictly effective_available_at_ms <= t) ===
IntelCoverage: FULL_RSS_AND_MACRO | MacroShock6h: 0/4 | Target/SectorShock6h: 0/4 | DominantEvent6h: none
Sentiment: 6h=+0.22, 24h=+0.18 (stable) | NewsBurstZ: +0.3σ | IntelBiasForSignal: NEUTRAL
MarketFearGreed: 55-60 (neutral, flat)

=== [5] FOLLOWER PORTFOLIO & RISK BUDGET (objective risk state; profile threshold applied post-model) ===
MarginUsed: 24% | SameDirExposure: 16% | SameAssetSameDir: 0% | OpenPositions: 2
DailyPnL(incl.UPnL): +1.4% | CircuitBreakerHeadroom: 100% left | MaxAllowedMult: 1.25x (hard-capped by margin limit)

=== [6] ACTIVE DECISION SKILLS (2 matched: trend-resonance@v1.0.0, high-conviction-sizing@v1.0.0) ===
[SKILL: trend-resonance] ...
[SKILL: high-conviction-sizing] ...
```

### 4.5 匿名化静态安检门（`scanAnonymizationLeaks` / `assertPromptAnonymized`）

在 `@echelonfi/decision-core` 中实现统一纯函数 `scanAnonymizationLeaks(text, opts): LeakViolation[]`（耗时 `< 0.2ms`），同时被 `Prompt Assembler` 的 `assertPromptAnonymized()`（违规即抛错阻断发送）与 **`yarn wiki:verify`（LLM Wiki 编译脱敏校验）单源复用**：
1. **地址禁令**：禁止匹配 `/0x[0-9a-fA-F]{6,}/`；
2. **绝对日期、4 位年份与英文月份禁令**：
   - 禁止 ISO / 斜杠日期 `/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/`；
   - 禁止 4 位年份 `/\b(199\d|20[0-3]\d)\b/`（防泄露 `2025` / `2026` 等具体年份指纹）；
   - 禁止英文月份全称与缩写 `/\b(Jan(uary)?|Feb(ruary)?|Mar(ch)?|Apr(il)?|May|Jun(e)?|Jul(y)?|Aug(ust)?|Sep(t|tember)?|Oct(ober)?|Nov(ember)?|Dec(ember)?)\b/i`；
3. **动态全量 HL 合约币种禁令**：严禁只写死几个主流币；`opts.universeTickers` 由上游从 `data_center.slice_universe_coins` + HL `meta.universe`（全量永续及 HIP-3 合约）动态注入，并强制纳入当前 `signal.coin`。对非英文常见词的 Ticker 执行不区分大小写完整词边界拦截；对与英文普通词碰撞的极少数短 Ticker（如若存在 `ON`/`IN`/`AT`/`ALL`/`HIGH`/`LOW`/`LONG`/`SHORT`），采用安全白名单仅校验精确全大写带交易后缀形态（如 `ON-PERP`/`$ON`）防误伤正常英文指令；同时硬禁止 `xyz:` / `para:` HIP-3 前缀，并将内部字段 `relativeStrengthVsBtc` 在渲染层强制改名为 `RelStrengthVsBenchmark`；
4. **绝对价格禁令**：禁止匹配 `/\$\s?\d/` 或包含 `signal.whalePx` 有效数字字面量（超过 4 位有效数字时校验）；
5. **情报文本禁令**：禁止出现 `http://` / `https://` 或引号包裹的疑似新闻标题字符串。

---

## 5. `gemini-decision-2` 问题集精化与仓位映射公式

### 5.1 深度挖掘 `@google/genai` Decisions API 原生概率能力

直接审阅仓库中 `@google/genai/dist/genai.d.ts`（L2589–2642、L3725–3768、L15242–15302、L17911–17967）确认 `ai.decisions.create` 真实支持的三种结构化问题与原生返回字段：
- `NoulQuestion` → `NoulAnswer`: `{ type: 'noul', noul: number /* P(true) ∈ [0,1] */, confidence: number }`
- `ScoreQuestion` → `ScoreAnswer`: `{ type: 'score', score: number /* 概率加权连续期望分 sum_k k*p_k */, probabilities: Record<string, number>, confidence: number }`
- `ChoiceQuestion` → `ChoiceAnswer`: `{ type: 'choice', choice: string, probabilities: Record<string, number>, confidence: number }`

**V2 核心变革**：
1. 废除 V1 中冗余的 `allow_conservative / allow_balanced / allow_aggressive`（3 题合并聚焦，且**Prompt 不注入 `RiskPreference`**，由模型输出客观、档位无关的校准概率，再由 `combineDecisionV2` 按保守/平衡/激进三档确定性切门槛——既彻底消除「模型先验缩水 + 后处理门槛」的双重保守偏移，又省出 2 个问题位并使三档用户共享同一 `promptHash`！）；
2. 废除 V1 中让模型复读输入的 `market_regime`（省出第 3 个问题位）；
3. 改设 **5 道严格正交的高区分度问题（`DECISION_QUESTIONS_V2`）**，并**全面消费 `probabilities` 分布与 `ScoreAnswer.score` 连续期望值**，彻底根治 V1 `argmax` 扎堆 `50%` 的顽疾！

### 5.2 `DECISION_QUESTIONS_V2` 详细定义

| # | Question ID | Type | 评估维度与核心设计意图 | 选项 / 判分 Rubric 要点 |
|---|---|---|---|---|
| **1** | `follow_edge` | `noul` | **正向净跟单期望价值**（$p_{\text{edge}} \in [0,1]$） | 问：扣除 15s 延迟、双边费率与滑点后，本笔开/加仓是否具备**正期望收益**？`true` 强调顺势共振/专精匹配/健康盈亏比；`false` 强调逆势/震荡磨损/负期望。 |
| **2** | `trap_risk` | `noul` | **反向毒单与陷阱概率**（$p_{\text{trap}} \in [0,1]$） | **正交反向提问！**专问本笔是否属于已知致命陷阱：浮亏马丁摊平、逆大周期接飞刀、低 ADX 区间中轴假突破、极度同向拥挤挤仓、或逆风高危事件冲击。把好单与毒单的双向概率分离度拉到最大！ |
| **3** | `expected_rr_bucket` | `score`（5 级 `0..4`） | **预期盈亏比与主浪延续质量**（连续期望 $s_{\text{rr}} \in [0, 4]$） | `0`: 预期 `<0.5R`（极易扫损）<br>`1`: `0.5~0.9R`（费损偏重）<br>`2`: `~1.0R`（对称中性）<br>`3`: `1.3~2.0R`（清晰顺势波段）<br>`4`: `>2.0R`（肥尾主浪/高确信顺势加码） |
| **4** | `position_tier` | `choice`（6 档） | **离散仓位档位分布**（消费全部 6 档概率 $P_k$ 算连续期望 $m_{\text{prob}}$） | `'0%'`（Skip 毒单/无优势）、`'25%'`（Probe 边缘试探或组合受限）、`'50%'`（Reduced 有瑕疵但可跟）、`'75%'`（Standard- 稳健顺势）、`'100%'`（Standard 优质顺势共振）、`'125%'`（Conviction+ 仅授权于无红牌防守 Skill 的顶级共振单） |
| **5** | `risk_severity` | `score`（5 级 `0..4`） | **综合尾部与爆仓风险连续分**（映射 $r_{\text{sev}} = s + 1 \in [1.0, 5.0]$） | 显式说明：**高波动顺势主浪本身不等于高风险（应为 Level 2–3）；只有逆势扛单、追高挤仓、黑天鹅逆风或组合过载才给 Level 4–5**。直接修复 V1 `S04` 误判！ |

### 5.3 确定性仓位映射公式（`combineDecisionV2`）

**硬性原则不变**：
- 若 `ruleVerdict.hardVeto === true` → `skip (0x)`；
- 若模型 `status !== 'ok'`（无 key / 报错 / 解析失败 / 60s 防挂死）→ **一律保守 `skip (0x)`，绝不降级规则层**。

模型返回有效答案后，执行 4 步确定性合成：

#### Step 1：双门槛风险门控（按用户风险偏好区分）

| 风险档位 | 最低正向概率 $p_{\text{edge}}^{\min}$ | 最高陷阱容忍 $p_{\text{trap}}^{\max}$ | 最高风险分 $r_{\text{sev}}^{\max}$ | 档位最高倍数上限 `maxBoostCap` | 净优势归一化区间 $[c_0, c_1]$ |
|---|---:|---:|---:|---:|---|
| `conservative` | `0.62` | `0.30` | `3.20` | **`1.00x`**（保守档禁用放大） | `[0.55, 0.88]` |
| `balanced` | `0.48` | `0.45` | `3.80` | **`1.25x`** | `[0.42, 0.84]` |
| `aggressive` | `0.35` | `0.60` | `4.30` | **`1.25x`** | `[0.32, 0.80]` |

只要触发任一否决条件（$p_{\text{edge}} < p_{\text{edge}}^{\min}$ 或 $p_{\text{trap}} > p_{\text{trap}}^{\max}$ 或 $r_{\text{sev}} > r_{\text{sev}}^{\max}$），直接输出 **`skip (0x)`**（`basis = 'model_below_threshold'`）。

#### Step 2：连续概率融合（打破 `argmax` 中间扎堆）

1. 计算 `position_tier` 的**概率加权连续期望倍数**：
   $$m_{\text{prob}} = \sum_{k \in \{0, 0.25, 0.5, 0.75, 1.0, 1.25\}} k \cdot P(\text{position\_tier} = k)$$
2. 计算多维正交**净确信度得分（Net Conviction Score）** $C \in [0, 1]$：
   $$C = 0.45 \cdot p_{\text{edge}} + 0.35 \cdot (1 - p_{\text{trap}}) + 0.20 \cdot \frac{s_{\text{rr}}}{4}$$
3. 融合生成连续期望仓位系数：
   $$m_{\text{raw}} = 0.60 \cdot m_{\text{prob}} + 0.40 \cdot \left(1.25 \cdot \text{clamp}\left(\frac{C - c_0}{c_1 - c_0},\; 0,\; 1\right)\right)$$
4. 量化映射到清晰 6 档执行系数（避免小数碎单，同时拉大低/中/高确信单的真实仓位差；**拍板零破坏契约**：全链路 `action` 枚举严格维持 `'follow' | 'reduce' | 'skip'`，不引入 `'boost'` 枚举，PG `001_schemas_and_tables.sql` CHECK 约束与 `copy-engine` 零破坏，高确信放大由 `action = 'follow' && sizeMultiplier > 1.0` 及 `basis = 'model_conviction_boost'` 明确标识）：
   - $m_{\text{raw}} < 0.18 \;\Rightarrow\; 0.00\text{x}$ (`action: 'skip'`, `basis: 'model_below_threshold'`)
   - $0.18 \le m_{\text{raw}} < 0.38 \;\Rightarrow\; 0.25\text{x}$ (`action: 'reduce'`, `basis: 'model'`)
   - $0.38 \le m_{\text{raw}} < 0.62 \;\Rightarrow\; 0.50\text{x}$ (`action: 'reduce'`, `basis: 'model'`)
   - $0.62 \le m_{\text{raw}} < 0.86 \;\Rightarrow\; 0.75\text{x}$ (`action: 'reduce'`, `basis: 'model'`)
   - $0.86 \le m_{\text{raw}} < 1.08 \;\Rightarrow\; 1.00\text{x}$ (`action: 'follow'`, `basis: 'model'`)
   - $m_{\text{raw}} \ge 1.08 \;\Rightarrow\; 1.25\text{x}$ (`action: 'follow'`, `basis: 'model_conviction_boost'`，须通过 Step 3 全部护栏！)

#### Step 3：`1.25x` 高确信放大 4 重确定性安全护栏（宁缺毋滥）

即使 $m_{\text{raw}} \ge 1.08$，仍必须**同时通过以下 4 项确定性护栏**才放行 `1.25x`，否则自动降回 `1.00x`：
1. **用户授权**：`portfolio.userMaxAllowedMultiplier >= 1.25` 且 `riskPreference !== 'conservative'`；
2. **零防守红牌**：`matchedSkillIds` 中不含 `martingale-knife-guard`、`news-macro-shock`、`portfolio-concentration-guard`、`chop-whipsaw-filter`、`koi-cold-streak-brake`，且 `funding.crowdingSide !== 'crowded_with_signal'`，且资产类别非 `HIP-3`（防高滑点放大损耗）；
3. **三维度高阈值交叉确认**：$p_{\text{edge}} \ge 0.78$ **且** $p_{\text{trap}} \le 0.18$ **且** $s_{\text{rr}} \ge 2.80$；
4. **执行层用户硬上限不可突破**：最终下单保证金强制取 `min(baseMargin * finalMult, equity * maxSingleMarginRatio, availableCash)`，杠杆硬截断在 `min(userMaxLeverage, assetMaxLeverage)`。

#### Step 4：组合级确定性封顶护栏（防止模型偶发乐观冲破组合安全垫）

在输出 `finalSizeMultiplier` 前叠乘组合硬上限：
- 若 `distanceToDailyCircuitBreakerPct <= 0` → `0x`（硬熔断）；
- 若 `distanceToDailyCircuitBreakerPct <= 0.20` 或 `sameAssetExistingExposurePct >= 0.25` → 封顶 `min(mult, 0.25)`；
- 若 `sameDirectionExposurePct >= 0.50` → 封顶 `min(mult, 0.50)`。

> **反扎堆健康度监控**：在 Phase 4 每次实验回测报告中强制输出 `position_tier` 分布香农熵 $H$ 与 `0.50x` 单档占比。若 `0.50x` 聚集超过 **55%** 或所有非零信号方差过小，即判定 Rubric 缺乏区分度，自动触发下一轮 Prompt 锐化修订。

---

## 6. AI 研究中心多轮推敲打磨协议（Phase 4 闭环）

为了确保 Skill 体系和 Prompt Assembler 经过科学、可复现的反复打磨后**真正在样本外稳定跑赢盲跟**，同时**彻底堵死「在盲测集上反复调参变相过拟合」的漏洞**，Phase 4 严格执行以下研究协议：

### 6.1 铁板一块的三段时序隔离与多重检验约束

基于本地数据中心同步的 90 天完整高质量切片数据集（`[T-90d, T-0d]`；兼顾实测 Hyperliquid `15m` K 线保留约 `52.07 天`的物理边界，Validation + Holdout 合计锁在 **48 天** 内并预留 `4 天` 15m 预热余量）：

| 数据分区 | 时间窗口 | 长度 | 唯一合法用途 | 物理隔离与访问权限 |
|---|---|---:|---|---|
| **Discovery / Train** | `[T-90d, T-48d]` | 42 天 | 仅用于 `Koi Radar V2` 自主发现与筛选锦鲤池 + 为 Validation 期提供 30 天历史特征热身（`1h`/`4h` 完整覆盖） | 研究 Agent 可见统计摘要 |
| **Validation（调优集）** | `[T-48d, T-20d]` | 28 天 | **AI 研究中心多轮打磨 Skill / Prompt / 阈值的唯一合法实验场**（Round 1 ~ Round K，`15m`/`1h`/`4h` 完整覆盖） | 完整可见，全量落盘 ClickHouse `model_decisions (mode='backtest_val')` |
| **Sealed Holdout OOS（锁定盲测集）** | `[T-20d, T-0d]` | 20 天 | **一次性终考验收**，验证候选 Skill 组合是否在完全未见过的未来行情中跑赢盲跟（`15m`/`1h`/`4h` 完整覆盖） | 封装在 `SealedHoldoutVault`；PG `research.experiment_rounds` 的 `uq_experiment_rounds_sealed_holdout_once` 局部唯一索引物理锁死；**调优阶段物理不可读！** |

**反过拟合与确定性 5 条铁律**：
1. **单批调优轮次预算上限**：同一 Validation 窗口（28 天约 100–300 笔完整轮次）上最多允许 **$K_{\max} = 8$ 轮**结构化迭代，防止无限制暴力搜索把 Validation 磨穿；
2. **明文冻结核心融合超参（防高自由度过拟合）**：在单批 8 轮 Skill/Prompt 迭代中，**强制冻结 `combineDecisionV2` 全部融合权重与量化切点**——`w_edge = 0.45 / w_trap = 0.35 / w_rr = 0.20`、`w_prob = 0.60 / w_conv = 0.40`、6 档切点 `0.18 / 0.38 / 0.62 / 0.86 / 1.08` 及三档门槛初值均不可随意变动！8 轮调优**仅允许修订 Skill Trigger DSL 与英文 Rubric/反例文本**（且单轮最多改 1–2 个 Skill）；仅当完整消融证明模型存在系统性整体概率偏移时，方可单开独立校准实验调门控，禁止与 Skill 文案混调；
3. **基于 `promptHash` 的本地 Gemini 响应幂等缓存规范（仅离线回测）**：
   - 缓存键：`cache_key = sha256(model_name + ':' + questions_schema_version + ':' + prompt_hash)`，持久化于本地回测缓存表/目录（存储完整 `raw_answers_json`、`latency_ms`、`cached_at_ms`）；
   - **仅限 Phase 4 离线 Validation / 消融 / 多档风险偏好复跑使用**（因 Prompt 已剥离 `RiskPreference`，三档复测与未受单个 Skill 修订影响的 70%–85% 信号直接 100% 命中缓存，既降本提速 4–5 倍，又彻底消除未改动信号的 LLM 采样抖动，令消融 Delta 极度干净）；**实盘路径严禁跨信号命中历史缓存**；
4. **禁止基于 Holdout 败因回调再考同一段 Holdout**：一旦一次性解锁 Holdout 终考未达标，该期 Holdout 永久作废（记为失败实验沉淀进 LLM Wiki），后续只能提出新的结构性假设并在下一滚动周期的全新 Holdout 数据上重新验证；
5. **强制未来投毒回归**：每次修改特征或 Skill DSL 后，晋级前必须 100% 通过 `future-poisoning` 自动化投毒测试（将 `> asOfMs` 的所有 K 线、成交、资金费、媒体情报全部篡改为极端值，断言 `features`、`matchedSkillIds`、`promptHash` 逐字节不变！）。

### 6.2 多维度不可篡改评价指标体系（全面配对对比盲跟基线）

每轮实验在同一组锦鲤、同一初始资金（推荐同时测 `100U` 与 `1000U` 两档防小资金锁死偏差）、**三方对齐的真实用户到手成本口径（Tier 0 吃单费 `4.5 bps`/边、HIP-3 `9.0 bps`/边 + Builder Fee `5.0 bps`/边即常规双边 `19.0 bps` + 四档流动性滑点 + `15s` 延迟漂移 + 真实小时 `fundingHistory` + 动态 MMR）**下，同时跑 **盲跟基线（恒 1.0x）** 与 **决策模型 V2（真实 `gemini-decision-2`）**（注：同时在辅助列披露「不含 Builder Fee 的纯策略 Alpha」，但**晋级唯一硬口径锁定为含 Builder Fee 的真实用户到手净收益**，与 `@koi-researcher` A/S 级准入含 Builder Fee 净期望核验保持零断层），输出 3 组硬指标：

| 指标分组 | 核心指标 | 数学定义 | 晋级 Validation → Holdout 参考门槛 |
|---|---|---|---|
| **1. 组合绩效（主目标）** | `Alpha (ΔReturn)` | $R_{\text{model}} - R_{\text{blind}}$ | `>= +5.0 pp`（或极端熊市下至少 `>= +3.0 pp` 且回撤大幅下降） |
| | `MDD 相对降幅` | $(\text{MDD}_{\text{blind}} - \text{MDD}_{\text{model}}) / \text{MDD}_{\text{blind}}$ | `>= 20%`（且绝不允许模型 MDD 恶化） |
| | `Calmar / Sharpe 提升` | 收益回撤比与风险调整收益相对盲跟的增幅 | 提升 `>= 25%` |
| | `净盈亏比 (PF)` | 总净盈利 ÷ 总净亏损 | 严格大于盲跟且 `>= 1.25` |
| **2. 决策诊断（防错杀/漏拦）** | `金额加权错杀率 (VW-FNR)` | 被模型 `skip` 或 `0.25x` 损失的盲跟盈利额 ÷ 盲跟总盈利额 | **`<= 25%`**（红线：严禁误杀肥尾主浪赢单！） |
| | `金额加权拦截率 (VW-TNR)` | 被模型 `skip` 或缩仓省下的盲跟亏损额 ÷ 盲跟总亏损额 | **`>= 35%`** |
| | `毒单精准拦截率` | 事后确认的马丁摊平/震荡连扫/黑天鹅逆风单的拦截率 | `>= 65%` |
| | `1.25x 放大档净贡献` | $E[R \mid m=1.25] - E[R \mid \text{all}]$ 与放大档总超额净利 | **必须为正**且高于均值的 `+0.3R`（否则自动关闭放大！） |
| **3. 校准与消融健康度** | `校准单调性 & Brier Score` | `p_edge` 高分桶 `[0.7, 1.0]` 真实胜率 vs 中分桶 `[0.4, 0.7)` | 高分桶真实胜率显著高出 `>= 12pp` |
| | `反扎堆指标` | `0.50x` 单档占比 & 仓位分布香农熵 | `0.50x` 占比 `< 55%`，至少 4 个档位有有效分布 |
| | `逐 Skill 消融边际 Alpha` | 按 `matched_skill_ids` 归因 + 剔除单个 Skill 后的 Alpha 变化 | 所有激活 Skill 边际贡献 `>= 0`（负贡献 Skill 自动下线！） |

### 6.3 事后归因标签与闭环打磨工作流

#### 8 类确定性事后归因标签（离线异步回填 `echelonfi.model_decision_outcomes.attribution_label`，绝不供决策读取！）

按每笔信号对应的完整持仓轮次最终真实净盈亏（$R_{\text{blind}}$，以标准 `1.0x` 为基准）与模型仓位系数 $m$ 精确分类：
- `true_positive_follow`：$R_{\text{blind}} > 0$ 且 $m \in \{0.75, 1.0\}$（准确跟随赢单）
- `size_boost_win`：$R_{\text{blind}} > 0$ 且 $m = 1.25$（高确信放大命中大赢单，产生正增仓 Alpha）
- `size_boost_loss`：$R_{\text{blind}} < 0$ 且 $m = 1.25$（**高危错误**：放大踩雷，须立即收紧放大条件！）
- `true_negative_block`：$R_{\text{blind}} < 0$ 且 $m = 0$（完美拦截亏单）
- `size_cut_saved`：$R_{\text{blind}} < 0$ 且 $m \in \{0.25, 0.5\}$（缩仓有效减少亏损）
- `false_negative_missed_winner`：$R_{\text{blind}} > +1.0R$ 且 $m \in \{0, 0.25\}$（**高危错杀**：漏掉肥尾大赢单！）
- `size_cut_missed`：$R_{\text{blind}} > +1.0R$ 且 $m = 0.5$（保守腰斩大赢单）
- `false_positive_bad_follow`：$R_{\text{blind}} < -0.5R$ 且 $m \in \{0.75, 1.0\}$（**高危漏拦**：满仓吃到毒单！）

#### 5 步迭代闭环工作流

```mermaid
flowchart TD
    S1["Step 1: Validation 实测运行<br/>锁定 Skill 版本集 + 真实 gemini-decision-2 (promptHash 缓存)<br/>写入不可变 CH model_decisions"] --> S2["Step 2: 离线事后归因<br/>异步写入 CH model_decision_outcomes (1h/4h/24h & 轮次 PnL)<br/>经 v_model_decision_dataset 抽 Top-10 错杀/漏拦 + Skill 边际表"]
    S2 --> S3["Step 3: 单变量假设与定向修订<br/>研究员 Agent 每次最多只改 1–2 个 Skill 的 DSL 或英文 Rubric<br/>派生新版本 (如 v1.1.0), 禁止黑箱全盘乱改"]
    S3 --> S4["Step 4: 自动编译写入 LLM Wiki<br/>更新 skills/*.md、experiments/<round_code>.md、<br/>cases/missed-winners.md & cases/missed-traps.md"]
    S4 --> S5{"Validation 达标且<br/>通过消融+投毒检查?"}
    S5 -- "未达标 (Round < 8)" --> S1
    S5 -- "全部通过" --> S6["Step 5: 独立红队评审 -> 一次性解锁 Sealed Holdout OOS<br/>双窗口跑赢盲跟方可将 Skill 版本置为 active 上线"]
```

### 6.4 LLM Wiki 知识沉淀规范（与 `@dc-architect` 规范协同）

每轮实验结束后由编译脚本自动同步以下 4 类 Markdown 资产至 `/Users/qwusr/Documents/EchelonFi/docs/llm-wiki/`：**Frontmatter 严格复用 `docs/DATA_CENTER_AND_REFACTOR_SPEC.md` 定义的唯一 1 套 Zod Frontmatter Schema**（通过可选 `metrics_summary` 字段统一承接 `alpha_vs_blind_pp`、`mdd_reduction_pct`、`vw_fnr`、`vw_tnr`、`calmar_delta` 等指标，不另立第二套 Schema），且 `yarn wiki:verify` **直接复用 `@echelonfi/decision-core` 导出的 `scanAnonymizationLeaks`** 做静态防泄密校验：
1. `skills/<skill-id>.md`：该 Skill 的当前生效版本、完整 Trigger DSL、历次版本修订记录（Changelog）、按轮次追踪的边际 Alpha 与触发频率曲线、已验证的反例边界清单；
2. `experiments/<round_code>.md`：单轮实验的完整配置快照、盲跟 vs 模型指标对比矩阵、逐 Skill 消融表、输出概率校准分桶表与复盘结论；
3. `cases/missed-winners.md`：全匿名化的经典错杀（`false_negative_missed_winner`）案例库（仅含匿名特征摘要、命中 Skill、模型概率分布与根因标签，**绝不含币种名/地址/日期**），供后续迭代检索防复发；
4. `cases/missed-traps.md`：全匿名化的经典漏拦（`false_positive_bad_follow` / `size_boost_loss`）案例库，直接指导防守型 Skill 精化。

---

## 7. 跨模块接口对齐与工程演进清单

### 7.1 与 `@dc-architect`（数据中心）的字段对齐核对表

| 数据表 | 决策 V2 必需字段 | 关键约束 |
|---|---|---|
| CH `hl_candles` | `coin`, `interval ('15m'\|'1h'\|'4h')`, `open_time_ms`, `close_time_ms`, `open/high/low/close/volume`, `is_closed` | 必含 `BTC` 三周期；点时查询强制 `is_closed = 1 AND close_time_ms <= asOfMs`；实测 `15m` 保留约 52.07 天 |
| CH `hl_funding_rates` | `coin`, `funding_time_ms`, `funding_rate`, `premium` | 至少保留近 7d（168 条/币），强制 `funding_time_ms <= asOfMs` |
| CH `hl_trader_fills` | `trader_address`, `coin`, `market_type`, `side`, `px`, `sz`, `start_position`, `dir`, `closed_pnl`, `fee`, `crossed`, `oid`, `twap_id`, `fill_time_ms`, `tid` | 强制 `fill_time_ms < asOfMs AND market_type != 'spot'`；`oid`/`twap_id` 供逻辑加仓去碎单与 Round-Trip 重构 |
| CH `hl_trader_position_snapshots` | `trader_address`, `snapshot_time_ms`, `account_abstraction`, `account_value`, `spot_usdc_usd`, `spot_usdc_hold_usd`, `effective_account_value`, `total_unrealized_pnl` | 强制 `snapshot_time_ms <= asOfMs`；仅 `account_abstraction='unifiedAccount'` 按 `account_value + greatest(0, spot_usdc_usd - spot_usdc_hold_usd)` 零双算（普通账户严禁稀释永续浮亏）；缺历史快照严格返回 `null` |
| CH `v_intel_media_anonymized` + `intel_macro_indices` | `effective_available_at_ms`, `event_category`, `impact_scope`, `severity_level`, `sentiment_score`, `asset_tags`, `title_hash`, `value_num` | 强制 `effective_available_at_ms <= asOfMs`（新闻回溯 `+5min`、F&G `+1h`）；`SQL SECURITY DEFINER` / 物理隔离表确保研究账号**绝对无权**读取裸表原文 |
| CH `model_decisions`（`MergeTree`）+ `model_decision_outcomes`（`ReplacingMergeTree`）+ 视图 `v_model_decision_dataset` | 不可变决策表：`decision_id`, `experiment_round_id`, `mode`, `as_of_ms`, `assembler_version`, `matched_skill_ids`, `skill_versions (Array)`, `questions_schema_version`, `prompt_hash`, `features_v2_json`, `assembled_prompt_input`, `raw_answers_json`, `risk_score_1_to_5 (UInt8)`, `raw_expected_multiplier`, `final_action ('follow'\|'reduce'\|'skip')`, `final_size_multiplier`, `decision_basis`；轻量归因表：`fwd_ret_1h/4h/24h`, `mfe_24h`, `mae_24h`, `roundtrip_id`, `roundtrip_hold_sec`, `realized_roundtrip_net_pnl_usdc`, `blind_pnl_usdc`, `model_pnl_usdc`, `alpha_pnl_usdc`, `attribution_label` | 拆分写入消除 4–5 倍大 JSON 写放大与并发 Lost Update；`final_action` 严格维持 `follow\|reduce\|skip`（`1.25x` 放大为 `follow` + `model_conviction_boost`）；归因表严禁决策链路读取 |
| PG `decision.prompt_skills` | `(skill_id, version)` 复合唯一、`status`, `category (8枚举)`, `priority (ASC)`, `trigger_dsl`, `prompt_block_en`, `counter_examples_en`, `incompatible_skills`, `max_tokens`, `parent_version`, `created_by_round_id`, `change_notes` | `uq_prompt_skills_one_active` 保证单 Skill 同时仅 1 个 active；`decision.decisions` 既有 `action CHECK` 零改动，仅追加可选血缘列 |
| PG `research.experiment_rounds` | `round_code`, `experiment_type`, `dataset_split ('train'\|'validation'\|'sealed_holdout')`, `holdout_consumed`, `assembler_version`, `active_skill_versions`, `questions_schema_version`, `sizing_formula_params`, `blind_baseline_metrics`, `candidate_metrics`, `delta_vs_blind`, `error_attribution_summary`, `leakage_audit_passed`, `wiki_page_path` | `uq_experiment_rounds_sealed_holdout_once` 物理锁死同盲测窗仅消费一次 |

### 7.2 与 `@koi-researcher`（锦鲤雷达 V2）的算法共用清单

1. **共用 `reconstructRoundTrips(fills)` 纯函数**：下沉至共享包（`packages/decision-core`），保证锦鲤初筛与决策实时画像采用 100% 相同的完整轮次重构、同 `oid`/同 `twapId`/固定 5s 非链式去碎单、净胜率、净盈亏比与连胜连亏口径；
2. **统一 `style_tag` 枚举与时点派生**：统一 6 枚举值，支持按 `asOfMs` 确定性重算（杜绝回测读取最新静态标签的前视泄露）；
3. **对齐浮亏摊平（马丁）口径**：共用 `unrealizedPnlAtSignalPct <= -1.5%` 或 `adverseMoveAtr1h >= 0.8` 的 `losing_martingale_add` 判定基线，做到「雷达端剔除重度马丁赌徒 + 决策端拦截偶发逆势摊平」双保险；
4. **对齐 Builder Fee 成本口径**：决策回测与 Phase 4 晋级唯一硬口径含 Builder Fee（`4.5/9.0 + 5.0 bps`/边，常规双边 `19 bps`），与雷达侧双列输出「不含/含 Builder Fee 净期望」并在 A/S 级准入核验含 Builder Fee 净期望为正保持端到端一致。

### 7.3 现有代码契约演进说明（供 Phase 3 实施参考）

- `packages/contracts/src/services/decision.ts`：`EvaluateRequestSchema` 增加可选 `portfolioContext`（实盘由 `copy-engine-service` 传入）、`startPosition`、`oid`、`twapId`；`EvaluateResponseSchema` / `ShadowModelResultSchema` 的 `sizeMultiplier` 校验范围从 `.max(1)` 放宽至 `.max(1.25)`，**`action` 枚举严格保持 `'follow' | 'reduce' | 'skip'` 零破坏**（高确信放大由 `action === 'follow' && sizeMultiplier > 1.0` 及 `decisionBasis === 'model_conviction_boost'` 标识），并新增可选血缘字段 `assemblerVersion`、`matchedSkillIds`、`skillVersions`；
- `packages/decision-core/src/`：保留现有 V1 导出向后兼容，新增 `features-v2.ts`、`round-trips.ts`、`assembler/`（DSL 路由、6 段渲染器、`scanAnonymizationLeaks` 动态词表安检门）与 `questions-v2.ts` / `combine-v2.ts`，并配套完整的单元测试与未来投毒测试（新增 15m/4h K 线、持仓均价、媒体情报与风格标签 4 类投毒用例）。
- **复杂度边界控制**：不引入重型规则引擎框架或脚本沙箱（DSL 仅为 ~60 行纯函数递归求值器）；外部输入仅在 `PointInTimeSource` 入口做一次时点与类型校验，内部通过 TypeScript 强类型流转；所有既有 `account.*`、`engine.*` 及 `decision.decisions` 既有约束零破坏。
