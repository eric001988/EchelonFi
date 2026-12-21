# EchelonFi 锦鲤雷达 V2：零排行榜自主发现、反作弊引擎与可跟单评分体系设计规范

- **文档状态**：Phase 1 架构与算法研究设计稿（v2.0）
- **负责角色**：锦鲤筛选与反作弊算法研究专家（`@koi-researcher`）
- **适用范围**：`services/whale-radar-service`、`services/ai-research-service`、共享纯函数内核 `packages/decision-core`（Phase 2–4 实施依据）
- **协同对齐文档**：
  - 数据中心与底层 DDL：[`docs/DATA_CENTER_AND_REFACTOR_SPEC.md`](file:///Users/qwusr/Documents/EchelonFi/docs/DATA_CENTER_AND_REFACTOR_SPEC.md)（`@dc-architect`）
  - 决策 V2 与 Skill 组装器：[`docs/DECISION_BOT_V2_SKILLS_DESIGN.md`](file:///Users/qwusr/Documents/EchelonFi/docs/DECISION_BOT_V2_SKILLS_DESIGN.md)（`@decision-researcher`）
- **只读实证探针与原始数据存档**：`/Users/qwusr/.gemini/antigravity/brain/9a4508dd-05c8-4632-89e9-3510588f1f22/scratch/p1-koi/`（`radar_whales_68.tsv`、`ws-capture.json`、`dissect-results.json`、`l1-gold-dissect.json`）

---

## 目录

1. [重构动机与三条铁律](#1-重构动机与三条铁律)
2. [反面教材盘点与 52 个真实链上地址实证解剖](#2-反面教材盘点与-52-个真实链上地址实证解剖)
3. [零排行榜三级自主发现漏斗](#3-零排行榜三级自主发现漏斗)
4. [完整持仓轮次（Round-Trip）重构算法规范（跨模块共用）](#4-完整持仓轮次round-trip重构算法规范跨模块共用)
5. [硬核反作弊 / 反对冲 / 反浮亏检测引擎](#5-硬核反作弊--反对冲--反浮亏检测引擎)
6. [可跟单性（Copyability）多维评分模型与风格聚类](#6-可跟单性copyability多维评分模型与风格聚类)
7. [Walk-Forward 样本外筛选验证方案（Phase 4）](#7-walk-forward-样本外筛选验证方案phase-4)
8. [跨模块接口对齐与工程复杂度边界](#8-跨模块接口对齐与工程复杂度边界)

---

## 1. 重构动机与三条铁律

Hyperliquid 官方排行榜本质上是**按账面资金体量与单期历史盈亏排序的噪音榜单**，在结构上必然富集做市商、期现/多空对冲引擎、靠巨额未实现浮亏粉饰 100% 已实现胜率的扛单账户，以及高杠杆单押撞运气的赌徒。跟随这类账户不仅在样本外（OOS）大幅亏损，而且会因为 15s–30s 延迟、Tier 0 吃单费与滑点把表面盈利彻底吞噬。

锦鲤雷达 V2 彻底废除「以排行榜作为候选主源」的旧路径，围绕以下**三条不可违背的铁律**重构：

1. **零排行榜自主发现**：候选池唯一主入口为数据中心持续采集的 Hyperliquid 公开成交流切片 `hl_market_trades_slice`（`users: [buyer, seller]`），完全不依赖官方排行榜即可全天候发现真实活跃交易者（原排行榜 68 条历史样本仅保留作为 Phase 4 对照基线与反面案例库）。
2. **严格 Point-In-Time（PIT）零未来函数**：筛选、评分、反作弊与风格标签派生的全部输入均严格约束在评估时刻 $t_{\text{asOf}}$ 之前（成交 `fill_time_ms < asOfMs`，K 线 `close_time_ms <= asOfMs`，持仓快照 `snapshot_time_ms <= asOfMs`）；历史回测严禁读取 PostgreSQL 当前态的 `radar.whales.tier / style_tag / score`，所有研究验证必须按 $t_{\text{asOf}}$ 现场重算。
3. **诚实界定链上可观测边界**：Hyperliquid 单边公开数据无法直接看到交易者在 Binance/OKX 或链下冷钱包中的对冲头寸，本文明确区分「链上可确证硬拦截」与「跨平台隐蔽对冲的间接行为降权」，绝不夸大识别率。

---

## 2. 反面教材盘点与 52 个真实链上地址实证解剖

### 2.1 现有系统与 `radar.whales`（68 条历史样本）失效诊断

盘点现有 [`services/whale-radar-service/src/routes.ts`](file:///Users/qwusr/Documents/EchelonFi/services/whale-radar-service/src/routes.ts)、[`profile-analyzer.ts`](file:///Users/qwusr/Documents/EchelonFi/services/whale-radar-service/src/profile-analyzer.ts)、[`services/ai-research-service/src/backtest-simulator.ts`](file:///Users/qwusr/Documents/EchelonFi/services/ai-research-service/src/backtest-simulator.ts) 与本地 PostgreSQL `radar.whales`（全量 68 条均来自 `source='leaderboard'`），暴露出严重的系统性失效：

| 诊断维度（PG `radar.whales`, $N=68$） | 实测数量 | 占比 | 典型反面样本与失效本质 |
|---|---:|---:|---|
| S/A 级中**高频交易（`tpd > 20`）** | **30 / 40** | **75.0%** | `0x5c9b8410`（A 级，`tpd=37,728`）、`0xecb63caa`（S 级，`tpd=28,344`）、`0x27c9fa86`（S 级，`tpd=25,104`） |
| 全库日均操作 `> 100` 次 | 25 / 68 | 36.8% | 全库 35/68（51.5%）单次拉取即触达 2,000 笔截断上限 |
| 近 30d 永续成交 `= 0` 笔 / 平仓 `< 5` 笔 | 11 / 20 | 16.2% / 29.4% | 含白名单地址 `0x85ecf584`（0 成交），靠存量老仓或非永续收益挂榜 |
| 标称已实现胜率 `= 100.0%` | 14 / 68 | 20.6% | `0xcf90cfec`（S 级 100 分，实际藏 `-$1.88M` 浮亏）——只平盈利单、亏损单死扛 |
| 已实现 `PF < 1.0` 却月 PnL 为正 | 12 / 68 | 17.6% | `0xbcd420d1`（S 级 100 分，`WR=0%`，`PF=0`，月赚 `+$1.64M`）、`0xecb63caa`（`PF=0.13`）——靠做市返佣/资金费/浮盈/跨期对冲 |
| 休眠不活跃（`isActive = false`） | 24 / 68 | 35.3% | 仅靠 30d 静态快照评出 100 分，实盘早已停手 |

**代码层 7 处根因缺陷**：
1. **唯排行榜评分**（`routes.ts:89-127`）：初筛评分仅由 `pnl(45%) + roi(35%) + accountValue(20%)` 线性相加，天然偏爱超高资金体量的做市商与套利机构。
2. **完全丢弃 `crossed`、`fee`、`startPosition`、`dir`、`liquidation`**（`profile-analyzer.ts:114-136`）：无法区分 Maker/Taker、无法识破负手续费返佣、把存量平仓当开仓。
3. **碎单计数扭曲胜率与样本量**（`profile-analyzer.ts:139-165`、`backtest-simulator.ts:293`）：将单次持仓的多次分批减仓误计为多笔独立平仓交易。
4. **仅算已实现回撤，盲视未实现浮亏**（`profile-analyzer.ts:254-276`、`backtest-simulator.ts:326`）：只要浮亏不平仓，账面 `maxDrawdown = 0`、`winRate = 100%`。
5. **零对冲/资金费率识别**：不查 `userFunding`、`spotClearinghouseState`、不计算多空净 Delta。
6. **无马丁加仓与出入金剥离**：不查 `userNonFundingLedgerUpdates`，看不出反复补保证金硬扛与浮亏倍投。
7. **成本与延迟模型严重失真**（`audit-quant.md` 已证）：旧版 `takerFeeBps = 3.5`（低于 HL Tier 0 真实 `4.5 bps`）、全局固定 `5 bps` 滑点忽略流动性差异、`lookupDelayedPrice` 错取整根 K 线收盘价导致延迟失效。

---

### 2.2 公开成交流抓流与 L1 漏斗实盘实证

我们编写只读探针 `step1-ws-capture.ts` 订阅 Hyperliquid 主网 Top 25 永续币种公开 WS `trades` 45 秒，并结合本地 ClickHouse 实盘 `market_fills` 20.5 小时切片（468,932 笔成交）做双尺度验证：

| 实测窗口 | 总成交笔数 | `users` 双边覆盖率 | 去重地址总数 | 尘埃地址占比 | 明显高频/做市占比 | 通过 L1 黄金漏斗 |
|---|---:|---:|---:|---:|---:|---:|
| **45 秒实时 WS（Top 25）** | 1,288 | **100.00%** | 476 | 283 (**59.5%**) | 43 (**9.0%**) | 45（9.5%） |
| **20.5 小时实盘切片** | 468,932 | **100.00%** | 22,137 | 12,121 (**54.8%**) | 596 (**2.7%**，制造 >65% 成交) | **1,499（6.8%）** |

**核心结论**：
- HL 公开 WS `trades` 100% 返回 `users: [buyer, seller]`，且结合 `side`（`B` 买方吃单 / `A` 卖方吃单）可**零 REST 消耗**直接区分每笔成交的 Taker 与 Maker；
- 仅依靠公开流 L1 规则，就能以 **93.2% 的过滤率**将 22,137 个去重地址一步收敛至 1,499 个中大额非高频活跃候选，极大节约后续 REST 限速预算。

---

### 2.3 52 个真实链上地址深度解剖（物种图谱与活体样本）

使用 `step2-deep-dissect.ts` 与 `step3-l1-gold-probe.ts` 对 **52 个真实主网地址**（30 个 45s WS 分层抽样 + 12 个 20.5h L1 黄金池精选非排行榜地址 + 10 个 PG 排行榜对照）拉取 `userFillsByTime` + `clearinghouseState` + `spotClearinghouseState` + `userFunding` + `userNonFundingLedgerUpdates` 进行全维度解剖。

真实链上活跃交易者清晰分化为 **6 大物种**：

| 链上物种 | 45s WS 随机分层 (n=30) | 20.5h L1 精选池 (n=12) | PG 排行榜对照 (n=10) | 典型链上实测标本（真实地址与核心指纹） |
|---|---:|---:|---:|---|
| **① 做市 / 高频刷量机器人** | **19 (63.3%)** | 3 (25.0%) | **4 (40.0%)** | `0x4e60e3a4`（`tpd=29,328`, `maker=100%`, `rebate=100%`, 持 172 仓, `copy15s=-46.6 bps`）；`0xecb63caa`（PG S 级，`tpd=21,120`, `maker=96.8%`, `rebate=84.9%`, 持 84 仓, `rPnL=-$7.2k`, `fund=+$33.2k`）；`0xaf9f722a`（`maker=100%`, `rebate=99.95%`, `fund=+$44k`） |
| **② 期现 / 多空对冲与资金费套利号** | *(2 个与 ① 重叠)* | 0 | *(1 个与 ① 重叠)* | `0x7b7f72a2`（`AV=$3.27M`, **现货多/永续空重合率 `83.12%`**, `maker=81.5%`, `rebate=68.6%`）；`0x7570206c`（**持 100 个永续仓位但净 Delta 仅 `0.0263`**, `rPnL=-$972` 但 `fund=+$1,067`） |
| **③ 伪高胜率 / 扛单浮亏 / 马丁 / 爆仓号** | **7 (23.3%)** | 5 (41.7%) | **5 (50.0%)** | `0xcf90cfec`（PG S 级 100% 胜率，**`uPnL=-$1.88M (-30.4% AV)`**, 30d 完结 RT=0）；`0x007d76ee`（PG S 级，**`uPnL=-$336k (-111.2% AV)`**）；`0x2cc122c2`（L1 精选，表面 WR 64%/PF 1.83，**实际藏 `uPnL=-$112.7k (-57.5% AV)`**）；`0xfe40fa3d`（PG S 级 99.7 分，**自身强平 139 笔**）；`0x7f60e5f6`（PG S 级 100% 胜率，**马丁浮亏加仓 18/31=58.1%**, 提现离场）；`0x89c3f959`（29.6x 杠杆，自身强平 103 笔） |
| **④ 表面盈利但负可跟单期望（微利短波段/赚小亏大）** | 0 | **3 (25.0%)** | 0 | `0xee3bc688`（`WR=87.0%`, `PF=1.34`, `medHold=10m`, **毛利仅 `+6.55 bps` → 15s 跟单净期望 `-11.45 bps`**）；`0x4950dccf`（`WR=62.6%`, `PF=1.72`, `uPnL=+$10.2k`, **毛利 `+13.07 bps` → 15s 净期望 `-29.83 bps`**）；`0xad61265e`（`WR=78.3%`, 但 `PF=0.73`, 赚小亏大 `copy15s=-19.43 bps`）；`0x9336d2e7`（等权毛利 `+42 bps` 但美元 `PF=0.77`，小单赚大单亏！） |
| **⑤ 小额散户 / 超长锁仓样本稀疏号** | **4 (13.3%)** | 0 | **1 (10.0%)** | `0x9abac356`（`AV=$543`, `copy15s=-96.5 bps`）；`0x218a65e2`（PG S 级 100 分，`AV=$7.77M`, `Ntl=$52.1M`, `uPnL=+$27.2M`, `fund=+$229k`, 近 30d **完结 RT = 0**，长线锁仓无法统计验证） |
| **⑥ 真高 Alpha 中低频波段锦鲤（通过全部滤网）** | **0 (0.0%)** | **1 (8.3%)** | **0 (0.0%)** | **`0x513b8629fe...4ff1`**（非排行榜自主发现！Unified Account 现货 USDC 有效净值 **`$285,663`**，`tpd=3.8`，`maker=18.6%`，30d 完结 **`34 RTs`**，`medHold=74.7m`，`WR=76.5%`，`PF=1.39`，`rPnL=+$31,396`，`top1=15.6%`，**`avgGross=+39.26 bps` → `copy15s=+17.73 bps` / `copy30s=+15.68 bps`**，0 强平，0 浮亏，`coinHhi=0.928` 单币专精！） |

> **关键量化洞察（为什么必须 24/7 持续自主发现）**：在 45s 随手抽样的 30 个活跃地址中真锦鲤命中率为 **0%**，即使在 PG 排行榜 Top S/A 对照中也是 **0/10**；而在经过 20.5h 实盘流 L1 黄金漏斗过滤后的 12 个候选中，命中率立刻跃升至 **8.3%（1/12）**。真实市场上可稳定跟单的高 Alpha 交易者占比仅有 **1%–3%**（极度稀疏），这证明了「24/7 公开成交流发现 → 三级低成本漏斗收敛 → 硬核反作弊淘汰 → 净可跟单期望排序」是唯一科学路径。

---

### 2.4 实证阶段抓获的 4 个 Hyperliquid 协议级隐蔽陷阱

以下 4 个陷阱全部来自上述 52 地址的真实主网数据核查，已同步写入数据中心 DDL 契约：

1. **`fill.liquidation` 双边携带陷阱（防误杀挂单接强平的高手）**：实测 `0x0fd468a7`（46 条）、`0xca4903c2`（50 条）、`0x7f60e5f6`（7 条）的成交均带有 `liquidation` 对象，但其中 `liquidation.liquidatedUser !== trader_address`（系对手方挂限价单吃进别人强平单）。**强制规则**：仅当 `lower(fill.liquidation.liquidatedUser) === lower(trader_address)` 才计为 `is_self_liquidation = 1`。
2. **Hyperliquid Unified Account 统一账户 `accountValue == 0` 与 `hold` 双算陷阱（实测一锤定音）**：
   - 空仓时：`0x513b8629`（`userAbstraction = "unifiedAccount"`）永续 `clearinghouseState.marginSummary.accountValue = 0`，但 `spotClearinghouseState` 持有 **`285,663.40 USDC`**（`hold = 0`）作为共享保证金；
   - **有持仓时（极隐蔽双算陷阱）**：进一步实测 15 个活跃持仓与 3 个大额浮亏账户发现，在 `unifiedAccount` 模式下，**`spotUSDC.hold` 精确等于 `clearinghouseState.marginSummary.accountValue`**（如 `0xcf90cfec`：`ch.AV = hold = 6,198,916.31`, `total = 11,599,306.67`；`0x2cc122c2`：`ch.AV = hold = total = 194,243.15`；`0x89c3f959`：`ch.AV = hold = 51,243.73`, `total = 92,553.99`），若写成 `accountValue + spotUSDC.total` 会把 `hold` 精确双算两次！且对普通分账账户（`account_abstraction !== 'unifiedAccount'`，如 `disabled` 的 `0x7b7f72a2`），Spot USDC 与永续保证金物理隔离，**严禁混入永续净值稀释浮亏**。
   - **零双算精确公式**：
     $$
     E_{\text{eff}} = \begin{cases}
     \text{ch.accountValue} + \max\!\big(0,\; \text{spotUSDC.total} - \text{spotUSDC.hold}\big) & \text{account\_abstraction} = \text{'unifiedAccount'} \\
     \text{ch.accountValue} & \text{其他普通账户 (严禁混入 Spot USDC)}
     \end{cases}
     $$
3. **负手续费返佣指纹（`fee < 0`）**：Hyperliquid 高等级做市商挂单成交时 `fee` 为负值（如 `0x4e60e3a4` 达 100%、`0xaf9f722a` 达 99.95%、`0xecb63caa` 达 84.93%），是比单纯 `makerRatio` 精准得多的纯做市商指纹，数据表严禁对其取绝对值。
4. **单笔大单扫簿/TWAP 拆碎陷阱（防 L1 漏斗误杀大户）**：`0x89c3f959` 在 45s 内单笔 `$1M` 吃单即拆成 79 笔 fill；L1 漏斗严禁仅按 `raw_fills` 判做市，必须叠加**独立活跃分钟桶数 `stream_active_minutes_24h`** 与 `stream_distinct_coins_24h` 才能区分「瞬间扫簿」与「持续挂单做市」。

---

## 3. 零排行榜三级自主发现漏斗

### 3.1 架构与数据流图

```mermaid
flowchart LR
    WS["HL 公开 WS trades\nTop 30 永续币种\n(占全网 98.7% 成交额)"] --> CH["CH: hl_market_trades_slice\n(双边 buyer/seller + taker/maker)"]
    CH --> L1["L1 零成本 SQL 流式漏斗\n(每 15m 增量 / 24h 滚动窗口)\n过滤尘埃 55% + 明显做市 3%"]
    L1 --> PGQ["PG: radar.trader_candidates\n按 priority_score 排队"]
    PGQ --> L2["L2 轻量初检探针\n(2-3 REST/地址)\n排深藏做市/小资金/高浮亏"]
    L2 -->|淘汰 ~80%| REJ["excluded_pre_filter\n冷却 14 天"]
    L2 -->|放行 ~20%| L3["L3 90 天深度回溯\nfills + funding + ledger + spot"]
    L3 --> AC["反作弊引擎 + Round-Trip\n+ 可跟单评分 + 风格聚类"]
    AC -->|通过且达标| KOI["PG: radar.whales\nS / A / B 分级池 + 定时快照"]
    AC -->|硬淘汰| CD["rejected_* 状态\n冷却 14-30 天"]
```

### 3.2 L1 流式聚合漏斗（消费 `hl_market_trades_slice`，零 REST 消耗，与数据中心统一规范）

**统一执行节奏与单一规则标准（已与 `DATA_CENTER_AND_REFACTOR_SPEC.md` 100% 统一）**：每 **15 分钟**在 ClickHouse 对过去 24 小时滚动窗口（`is_ws_snapshot = 0`）执行一次双边展开聚合，输出每个去重地址的 6 项流式特征并 Upsert 至 `radar.trader_candidates`。**明确取消 `taker_ratio_24h >= 0.20` 的硬卡规则**，改用「活跃分钟桶 + 跨币种数」识别做市商，彻底避免误杀习惯用限价单低频建仓的真大户：

- $N_{\text{fill}}$：`stream_fill_count_24h`（24h 原始成交笔数）
- $M_{\text{act}}$：`stream_active_minutes_24h`（24h 内有成交的去重分钟桶数，范围 `1..1440`）
- $C_{\text{24h}}$：`stream_distinct_coins_24h`（24h 涉及的去重币种数）
- $V_{\text{24h}}$：`stream_notional_usd_24h`（24h 累计名义成交额）
- $V_{\max}$：`stream_max_single_ntl_usd`（24h 最大单笔成交额）
- $R_{\text{taker}}$：`stream_taker_ratio`（主动吃单笔数占比）

**L1 硬过滤规则（任一命中即标为 `excluded_pre_filter`，不消耗任何 REST 配额）**：
1. **尘埃散户过滤**：$V_{\max} < \$1{,}000$ **AND** $V_{\text{24h}} < \$5{,}000$（实证 20.5h 切片中过滤约 55%–62% 无效地址）。
2. **明显全天候做市/高频刷量过滤（防误杀大单扫簿）**：
   - $M_{\text{act}} \ge 90$（24h 内横跨 90+ 个独立分钟持续交易）；**OR**
   - $M_{\text{act}} \ge 35$ **AND** $N_{\text{fill}} \ge 400$；**OR**
   - $M_{\text{act}} \ge 20$ **AND** $C_{\text{24h}} \ge 8$ **AND** $(1 - R_{\text{taker}}) \ge 0.85$（多币种持续挂单矩阵）。
   - *防误杀保障*：单次大额扫簿或 TWAP 拆单（如 3 分钟内拆出 85 笔，但 $M_{\text{act}} = 3 \ll 35$）**100% 放行**；低频用限价单大额建仓者（$M_{\text{act}} \le 10$ 即使 $R_{\text{taker}} = 0$）**100% 放行**！

**优先级排队评分 `priority_score`（0–100，决定 L2 消费顺序）**：
$$
\text{priority\_score} = 35 \cdot \text{clip}\!\left(\frac{\log_{10}(V_{\text{24h}}/5000)}{\log_{10}(200)}, 0, 1\right)
+ 25 \cdot \text{clip}\!\left(\frac{\log_{10}(V_{\max}/1000)}{\log_{10}(50)}, 0, 1\right)
+ 20 \cdot \mathbb{I}(2 \le M_{\text{act}} \le 25)
+ 10 \cdot \text{clip}\!\left(\frac{R_{\text{taker}}}{0.5}, 0, 1\right)
+ 10 \cdot \mathbb{I}(1 \le C_{\text{24h}} \le 5)
$$
高体量、集中于 `2..25` 个活跃分钟、单笔规模适中以上且有主动吃单的中低频大户天然排在队列最前面。

### 3.3 L2 轻量初检探针（低并发防 429 快速剪枝）

从队列每次按 `priority_score DESC` 取出待查地址，受全局令牌桶严格限速（与 `@dc-architect` 共享上限 `32 req/min`，稳态发现配额 `<= 10 req/min`），每个地址发 **2–3 次（按需 4 次，其中 `userAbstraction` 缓存 24h）** 轻量 REST 请求：
1. `userFills({ user, aggregateByTime: true })`（最新 1 页最多 2,000 笔，检查 `opsPerDay`、`makerRatioNtl`、`rebateRatio`、`completeRtCount`、是否触及 2,000 笔且跨度 `< 10 天`）；
2. `clearinghouseState({ user })`（检查 `perpAccountValue`、`totalMarginUsed`、`totalUnrealizedPnl`、持仓数量与多空净 Delta）；
3. **按需补查** `userAbstraction({ user })`（结果 24h 缓存，极低频）+ `spotClearinghouseState({ user })`：仅当 `perpAccountValue < 10,000`（排查 Unified Account 未冻结现货 USDC）或持有永续空头名义 `>= $10,000`（排查站内期现套利）时调用，并按 2.4 节精确公式计算 $E_{\text{eff}}$。

**L2 快速淘汰（不进入 L3 全量 90d 回溯）**：
- 最新一页 2,000 笔跨度 `< 10 天`（等价日均 `> 200` 聚合笔，必为高频机器）或 `rebateRatio >= 0.25` 或 `opsPerDay > 40`；
- 有效净值 $E_{\text{eff}} < \$10{,}000$（普通账户严格按 `perpAccountValue`，Unified Account 按 `perpAccountValue + max(0, spotUSDC.total - spotUSDC.hold)`）；
- 命中双层浮亏炸弹护栏（见 5.3 节 C1）或 `spotPerpHedgeRatio >= 0.35`；
- 近 7 天无永续成交或近 30 天完结轮次 `< 3`。

### 3.4 L3 全量 90 天深度回溯、单口径防重与非 Top 30 补采

通过 L2 的精选候选（预计仅占 L1 队列的 15%–20%，稳态每日约 30–60 个新候选）进入 L3 深度回溯，拉取并落盘：
- **`hl_trader_fills`（90 天，逆向分段 + 单口径强约束）**：
  - **逆向分段防 10k 截断丢失近端**：汲取 `audit-quant.md` P0 教训，按**近→远顺序分段拉取**：先 `[T-30d, T]`，再 `[T-60d, T-30d)`，最后 `[T-90d, T-60d)`，每段均传 `aggregateByTime = true`，确保即便远端热身期活跃度触顶，**绝不丢失近端 30–48 天核心评估/回测成交**；显式落库 `fills_earliest_ms`、`fills_latest_ms`、`fills_truncated`。
  - **写入聚合口径唯一性红线**：`hl_trader_fills` **唯一允许**由 `userFillsByTime(aggregateByTime = true)`（及增量拉取同口径 REST）写入，**严禁将非聚合实时 WS `userFills` 碎单混写进同一张 `hl_trader_fills` 表**（非聚合碎单与聚合单的 `tid` 不同，混写会导致 `ReplacingMergeTree` 无法去重、交易量与胜率统计翻倍！实盘实时跟单触发走独立 Redis Stream / `engine.signals`，数据中心按 1–5 分钟间隔以 `aggregateByTime=true` 统一对账落盘 `hl_trader_fills`）。
- **`hl_trader_funding_payments`（90 天）**：正向翻页拉取全部个人资金费流水（500 条/页，通常 1–3 次请求）。
- **`hl_trader_ledger_updates`（90 天）**：拉取充提、划转与强平账本事件（通常 1 次请求）。
- **Stage 4C 非 Top 30 币种 K 线与资金费动态补采（防回测缺价丢单）**：
  - L3 候选池 90d 回溯完成后，统计候选池全量成交中**位于 Top 30 切片之外**的交易币种，按候选池 90d 累计成交名义额降序取最多 **Top `+30` 个额外活跃币种**，触发数据中心 Stage 4C 一次性补采其 `1h` / `4h` 90 天 K 线与 `fundingHistory`（每币仅 ~7 次请求，30 币共 ~210 次请求 $\approx 6.5$ 分钟，完全在限速安全区内）；
  - **评估与回测缺价覆盖率硬门槛**：即使补采后仍可能有极冷长尾币无 K 线；本规范强制规定——候选人 90d 完整轮次名义额中，**本地 `hl_candles` 覆盖率 `< 85%` 时不得进入 S/A 级**；单笔缺 K 线轮次严禁跳过止损或免除波动率滑点，必须标记 `missing_candle = true` 并在回测引擎中按无 K 线禁止开仓规则隔离。

---

## 4. 完整持仓轮次（Round-Trip）重构算法规范（跨模块共用）

> **跨模块契约**：本节算法为 `@koi-researcher`（锦鲤雷达 V2）与 `@decision-researcher`（决策 V2 `koiV2` / `behavior`）**唯一共用纯函数**，Phase 2/3 下沉至 `packages/decision-core/src/round-trips.ts`，彻底根除「1 次波段拆 16 笔碎单减仓被算作 16 笔独立盈利」及「窗口前存量仓位平仓被误判为反手开仓」的历史顽疾。

### 4.1 确定性状态机规则

输入：同一交易者在指定窗口内严格满足 `market_type != 'spot'` 且按 `(fill_time_ms ASC, tid ASC)` 排序的成交序列 $\{f_k\}$（每条必含 HL 原生 `startPosition`、`dir`、`px`、`sz`、`side`、`closedPnl`、`fee`、`crossed`、`oid`、`twapId`、`isSelfLiquidation`）。定义极小容差 $\varepsilon = 10^{-9}$，带符号成交量 $\Delta q_k = \mathbb{I}(\text{side}_k=\text{'B'}) \cdot \text{sz}_k - \mathbb{I}(\text{side}_k=\text{'A'}) \cdot \text{sz}_k$，成交后仓位 $q^{\text{end}}_k = \text{startPosition}_k + \Delta q_k$。

按币种 `coin` 独立维护活跃轮次状态 `ActiveRoundTrip`：

1. **窗口前存量仓位隔离（防虚构开仓均价与持仓时长）**：
   - 若某币种首次出现成交 $f_k$ 时 $|\text{startPosition}_k| > \varepsilon$，初始化轮次并**强制标记 `openedBeforeWindow = true`**；
   - 该轮次后续减仓/平仓产生的 `closedPnl` 计入窗口总已实现盈亏，但**严禁计入「完整闭环轮次（Complete Round-Trip）」的胜率、持仓时长、单轮毛利 bps 与马丁加仓检测**（因真实开仓时间与开仓均价在窗口外不可观测，与决策侧 `avgEntrySource = 'unknown_preexisting'` 严格一致）。
2. **全新开仓（$|\text{startPosition}_k| \le \varepsilon$）**：
   - 开启新轮次：`openedBeforeWindow = false`、`direction = Δq > 0 ? 'long' : 'short'`、`openTimeMs = f_k.timeMs`、`avgEntryPx = f_k.px`、`qty = q_end`、`entryNotional = px * sz`、`peakAbsSz = |q_end|`、`addCount = 0`。
3. **同向加仓（$\text{startPosition}_k \cdot \Delta q_k > 0$）**：
   - **独立加仓事件判定（去碎单干扰，与决策 V2 `behavior.pyramidAddCount` 100% 同源）**：仅当 `!openedBeforeWindow` 且同时满足：① 距上一次独立开/加仓事件起点（固定 5,000 ms 非链式窗口，严禁链式滚动延长防止泄露与吞并）`> 5,000 ms`；② `oid` 与上一次事件不同；③ 若 `twapId != null` 则与上一次事件 `twapId` 不同（同一 `twapId` 视为一次整体建仓/加仓，不重复计数）；④ 距首开 `> 60,000 ms` 时，才记为 1 次独立加仓（`addCount += 1`），并在更新 `avgEntryPx` **之前**即时计算该次加仓瞬间的浮盈率：
     $$
     u_{\text{add}} = \text{sgn} \cdot \frac{p_k - \bar{p}_{\text{entry}}}{\bar{p}_{\text{entry}}}, \quad \text{sgn} \in \{+1, -1\}
     $$
     供马丁检测器消费（严格零前视：`avgEntryPx` 仅由 `< t_k` 的成交递推！）；
   - 更新永续加权移动平均成本价：
     $$
     \bar{p}_{\text{entry}}^{\text{new}} = \frac{|\text{startPosition}_k| \cdot \bar{p}_{\text{entry}} + |\Delta q_k| \cdot p_k}{|\text{startPosition}_k| + |\Delta q_k|}
     $$
   - 累加 `entryNotional += px * sz`、`peakAbsSz = max(peakAbsSz, |q_end|)`。
4. **部分减仓（$\text{startPosition}_k \cdot \Delta q_k < 0$ 且 $|q^{\text{end}}_k| > \varepsilon$ 且与原方向同号）**：
   - **保持 `avgEntryPx` 不变**，累加 `exitNotional += px * sz`、`realizedPnl += f_k.closedPnl`、`totalFee += f_k.fee`；**不结束轮次，不切分新 Round-Trip**！
5. **完全平仓（$|q^{\text{end}}_k| \le \varepsilon$）**：
   - 累加最后平仓腿的 `exitNotional`、`realizedPnl`、`totalFee`，设定 `closeTimeMs = f_k.timeMs`、`holdMinutes = (closeTimeMs - openTimeMs) / 60_000`、`closed = true`，输出至已完成轮次列表并删除活跃状态。
6. **直接反手（$\text{startPosition}_k \cdot q^{\text{end}}_k < 0$）**：
   - 按平仓比例 $\alpha = |\text{startPosition}_k| / |\Delta q_k|$ 将本笔名义额与手续费拆分：$\alpha$ 归入旧轮次并完结之，$(1 - \alpha)$ 以 `avgEntryPx = f_k.px`、`openTimeMs = f_k.timeMs` 原子开启反向新轮次。
7. **窗口终点未平仓轮次（`closed = false`）**：
   - 标记为未完结轮次；**不计入已完结胜率与 `completeRtCount`**，但必须按评估时刻 `asOfMs` 的已收盘标记价计算 `mtmUnrealizedPnl`，纳入「含浮亏净值曲线（MtM Equity）」与未实现浮亏炸弹检测。

### 4.2 标准 Round-Trip 输出结构（TS 契约）

```ts
export interface ReconstructedRoundTrip {
  coin: string;
  marketType: 'perp' | 'hip3_perp';
  direction: 'long' | 'short';
  openedBeforeWindow: boolean;
  closed: boolean;
  openTimeMs: number;
  closeTimeMs: number;            // 未平仓时为 lastFillMs
  holdMinutes: number;
  peakAbsSz: number;
  avgEntryPx: number;
  entryNotionalUsdc: number;      // 累计建仓+加仓总名义额（用于算毛利 bps 分母）
  exitNotionalUsdc: number;
  realizedPnlUsdc: number;        // 轮次内全部平仓腿 closedPnl 之和
  totalFeeUsdc: number;           // 允许负值（返佣）
  makerNotionalRatio: number;     // 本轮挂单名义额占比
  entryMakerRatio: number;        // 开仓/加仓腿挂单占比（决定延迟逆向选择系数）
  addCount: number;               // 独立同向加仓次数
  martingaleAddCount: number;     // 满足 u_add <= -1.5% 或 adverseAtr >= 0.8 的加仓次数
  deepEscalationMartingale: boolean; // 是否存在浮亏 >= 3% 且加仓额 >= 前次 1.2x
  hadSelfLiquidation: boolean;    // 本轮是否出现自身被强平
  grossReturnBps: number;         // realizedPnlUsdc / max(entryNotionalUsdc, exitNotionalUsdc) * 10000
}
```

---

## 5. 硬核反作弊 / 反对冲 / 反浮亏检测引擎

反作弊引擎采用**两级门控**：
- **硬淘汰（Hard Reject）**：任一触发即直接剔除出可跟单池，写入 `anti_cheat_status` 与详细 `anti_cheat_reasons`，进入 14–30 天冷却期；
- **软告警 / 降权（Soft Penalty）**：对边界或链上无法 100% 确证的嫌疑行为（如轻度浮亏加仓、疑似跨平台对冲）施加评分扣减与风险标签，交由下游决策 V2 Skill 实时把关，**防止一刀切误杀真正的波段大师**。

### 5.1 检测器 A：对冲与资金费率套利检测（`rejected_arb_hedge`）

1. **A1 站内期现套利检测（现货多 + 永续空）**：
   - 取最近有效快照（`snapshot_time_ms <= asOfMs`）中所有非稳定币现货余额（处理 `UBTC->BTC`、`UETH->ETH`、`USOL->SOL` 映射），计算与永续空头名义额的重合率：
     $$
     R_{\text{spot-hedge}} = \frac{\sum_{c} \min\big(V^{\text{spot}}_c, V^{\text{perp-short}}_c\big)}{\sum_{c} V^{\text{perp-short}}_c} \quad \Big(\sum V^{\text{perp-short}}_c \ge \$10{,}000\Big)
     $$
   - **硬淘汰阈值**：$R_{\text{spot-hedge}} \ge 0.35$（实证命中 `0x7b7f72a2` 达 `83.12%`）。
2. **A2 永续多空镜像 Delta-Neutral 检测**：
   - 对单次快照定义净敞口比率：
     $$
     R_{\Delta} = \frac{\left|\sum_{i} \text{sgn}(q_i) \cdot |V_i|\right|}{\sum_{i} |V_i|}
     $$
   - **硬淘汰阈值**：当持仓币种数 $\ge 2$ 且总永续名义 $\sum |V_i| \ge \$50{,}000$ 时，在窗口内历史快照中有 $\ge 60\%$（单快照冷启动时为当前快照叠加 `openPosCount >= 4`）满足 $R_{\Delta} \le 0.25$（实证命中 `0x7570206c`：`100` 仓位、$R_{\Delta} = 0.0263$）。
   - *防误杀保护*：若交易者仅临时同时持有 1 个强势币多单 + 1 个弱势币空单（如配对波段 2 仓且多数时间单边），不触发硬淘汰，仅在持续低 Delta（$\ge 60\%$ 快照）或多仓矩阵时拦截。
3. **A3 资金费率收益主导比检测**：
   - 从 `hl_trader_funding_payments` 汇总窗口内净资金费收入 $F_{\text{net}}$，并与已实现交易盈亏 $P_{\text{real}}$ 比较：
     $$
     S_{\text{fund}} = \frac{F_{\text{net}}}{\max\big(|P_{\text{real}}| + |F_{\text{net}}|, 1\big)}
     $$
   - **硬淘汰阈值**：$F_{\text{net}} > \$500$ **AND** $S_{\text{fund}} \ge 0.45$ **AND** $P_{\text{real}} \le F_{\text{net}}$（资金费赚得比交易方向还多，甚至交易方向本身亏损；实证命中 `0xecb63caa`、`0x7570206c`、`0xf5d81a13`）。
   - *防误杀保护*：趋势空头在牛市回调或高正费率下顺势做空也可能顺带赚到资金费（如 `0x3dc9` 交易赚 `$3.45M`、资金费赚 `$83k`，$S_{\text{fund}} = 2.3\%$ 远低于 `45%`），绝不误杀！
4. **A4 极低换手长期锁仓收费检测**：
   - **硬淘汰阈值**：窗口内 $F_{\text{net}} > \$500$ **AND** `completeRtCount < 5` **AND** 30d 成交换手率 $\frac{\text{Volume}_{30d}}{\max(\overline{\text{OpenNtl}}, 1)} < 2.0$（如 `0x218a65e2` 锁仓 `$52M` 收 `$229k` 资金费、0 完整闭环）。

> **【红队透明声明】跨平台隐蔽对冲（Cross-Exchange Hedge）的识别上限**：  
> 若某机构在 Hyperliquid 单边做空 ETH 永续，同时在 Binance 现货或冷钱包做多等额 ETH，仅靠 HL 单边公开数据**在信息论上不可能 100% 确证**（因为外部头寸不可见）。对此，V2 严禁吹牛声称「完全消灭跨所对冲」，而是部署 **4 项间接行为侧面指纹**（命中 $\ge 2$ 项触发软降权 `-25 分` + `suspected_cross_venue_hedge` 预警标签，命中 $\ge 3$ 项且 `CopyExpectancy <= 0` 直接剔除）：
> 1. 长期单边净仓（$> 90\%$ 时间为同一方向，如纯空头吃正资金费）且持仓中位时长 $> 7$ 天；
> 2. 账面曾出现 $> 20\%$ 逆向价格浮亏却无任何止损减仓，反而通过 `hl_trader_ledger_updates` 从外部跨链/提充频繁注入保证金维持维持保证金率；
> 3. 交易实现毛利接近零或为负，但长期维持正的 `funding_pnl`；
> 4. 绝大多数成交为被动的 `crossed = false`（`maker >= 70%`）或固定周期 TWAP 调仓（`twap_id != null` 占比 `>= 50%`）。

---

### 5.2 检测器 B：做市商与高频刷量识别（`rejected_mm`）

| 规则 ID | 数学定义与硬淘汰阈值 | 防误杀优秀波段交易者保护设计 | 实证命中标本 |
|---|---|---|---|
| **B1 负手续费返佣指纹** | $R_{\text{rebate}} = \frac{\#\{f : \text{fee}_f < 0\}}{N_{\text{fill}}} \ge 0.25$ | 普通波段交易者无做市商负返佣等级，**误杀率 $\approx 0\%$** | `0x4e60e3a4`(100%)、`0xaf9f722a`(99.95%)、`0xecb63caa`(84.9%) |
| **B2 高频挂单做市** | $R_{\text{maker,ntl}} \ge 0.78$ **AND** $\text{opsPerDay} \ge 10$ | **关键防误杀**：低频波段大户（`opsPerDay < 10` 且 `medHold >= 60m`）习惯限价挂单建仓止盈时**不触发 B2**！ | `0xca4903c2`(99.8%, 424/d)、`0x5c9b8410`(92.4%, 2588/d) |
| **B3 操作频次与截断上限** | $\text{opsPerDay} > 35$（5s 同币同向事件聚合）**OR** 30d 触发 10k 聚合上限 | 即使按 5s 聚合仍日均 >35 次，跟单摩擦与监控延迟必然击穿 Alpha | 30/40 PG S/A 级、19/30 WS 样本全数拦截 |
| **B4 极短持仓剥头皮** | 完整轮次中位持仓时长 $T_{\text{med}} < 5\text{ min}$（需 `completeRtCount >= 5`） | 真正波段/日内交易者持仓在数十分钟至数日；`5–15 min` 进入软审查区，仅在毛利能覆盖 30s 摩擦时放行 | `0xf5d81a13`(1.4m)、`0x7e4886eb`(1.7m)、`0xbb160cb6`(0.6m) |
| **B5 动态单轮毛利厚度底线** | 设该账户名义加权双向基础摩擦 $\overline{C}_{\text{base}} = \frac{\sum_i N_i (C_{\text{fee},i} + 2 s_{c_i} + C_{\text{builder}})}{\sum_i N_i}$，动态底线 $\bar{g}_{\min} = 1.25 \times \overline{C}_{\text{base}}$；当 $\bar{g}_{\text{ntl}} < \bar{g}_{\min}$ **AND** $\bar{g}_{\text{eq}} < \bar{g}_{\min}$ 时硬淘汰 | **精准防误杀主流波段大师**：不再一刀切 25 bps！纯 BTC/ETH 主流策略不含 Builder 基础摩擦仅 `14 bps`（底线 `17.5 bps`），含 Builder 为 `24 bps`（底线 `30 bps`），不会误杀低摩擦主流大师；而高滑点山寨策略（不含/含 Builder 底线自动升至 `31.25 / 43.75 bps`）与 HIP-3（`72.5 / 85 bps`）自动严卡 | `0xee3bc688`(+6.55 bps)、`0x4950dccf`(+13.07 bps)、`0xad61265e`(-1.43 bps) |
| **B6 全市场报价库存矩阵** | 定时快照 `open_positions_count >= 20` **AND** $R_{\text{maker,ntl}} \ge 0.50$ | 人工多币轮动极少同时挂单持仓 20+ 币种 | `0x4e60e3a4`(172 仓)、`0x6d80820e`(157 仓)、`0xecb63caa`(84 仓) |

---

### 5.3 检测器 C：伪高胜率 / 扛单浮亏炸弹 / 马丁加仓检测（`rejected_floating_loss`）

1. **C1 双层防洗白未实现浮亏炸弹检测（彻底封杀普通账户与 Unified Account 闲置资金稀释浮亏）**：
   - 按 2.4 节精确零双算公式计算账户有效净值 $E_{\text{eff}}$：普通账户严格为 `account_value`（**严禁把非保证金 Spot USDC 计入分母洗白浮亏**）；Unified Account 严格为 `account_value + max(0, spot_usdc_usd - spot_usdc_hold_usd)`（零双算 `hold`）。
   - **三道硬淘汰红线（任一触发即拦截）**：
     - **护栏 1（账户总资产浮亏率）**：最近有效快照（`snapshot_time_ms <= asOfMs`）满足 $u_{\text{eq}} = \frac{\text{total\_unrealized\_pnl}}{E_{\text{eff}}} \le -0.15$；
     - **护栏 2（永续保证金级 + 单仓价格偏离防稀释红线 —— 专治富豪 Unified Account 用千万闲置 USDC 洗白扛单！）**：无论是否 Unified Account，只要：
       - 永续侧 $\frac{\text{total\_unrealized\_pnl}}{\max(\text{account\_value},\, \text{total\_margin\_used},\, 1)} \le -0.25$（且 $|\text{total\_unrealized\_pnl}| \ge \$5{,}000$），**OR**
       - 任意当前活跃仓位的名义价格逆向浮亏率 $\frac{\text{unrealizedPnl}_p}{|\text{positionValue}_p|} \le -0.12$（已击穿跟单人常见 8% 止损线 1.5 倍！）。
       *(实证验证：`0xcf90cfec` 永续浮亏 `-30.5%`、总资产 `-16.3%` 双命中；`0x007d76ee` 虽然 Unified Account 躺着 `$12.97M` 闲置 USDC 使总资产浮亏仅 `-3.5%`，但永续保证金浮亏达 **`-111.2%`** 仍被护栏 2 瞬间斩杀；`0x2cc122c2` `-58.9%` 精准拦截！)*
     - **护栏 3（伪高胜率剪刀差）**：`rtWinRate >= 0.85` **AND** `total_unrealized_pnl < 0` **AND** $|\text{total\_unrealized\_pnl}| \ge 0.40 \cdot \text{RealizedGrossWin}$。
2. **C2 含浮亏真实净值最大回撤（MtM MDD，严格零前视的 Fill-Implied MtM 分段回退）**：
   - **有快照区间（部署后）**：结合 `hl_trader_position_snapshots` 与 `hl_trader_ledger_updates` 计算**时间加权收益率（TWR）净值曲线**（在每笔 `deposit / withdraw / accountClassTransfer` 发生时刻切分子区间剥离外部资金流动，彻底封杀「靠不断充钱掩盖亏损」的作假）。
   - **历史无快照回测区间（冷启动零前视成交隐含浮亏轨迹 `Fill-Implied MtM Curve`）**：
     - **严格分段（严禁用最终均价倒算前半段！）**：对每笔持仓轮次，按该轮次内每一次仓位变更事件（开仓 / 加仓 / 减仓时刻 $t_0 < t_1 < \dots < t_K$）切分为若干恒定持仓子区间 $[t_j, t_{j+1})$，在子区间 $[t_j, t_{j+1})$ 上严格采用**当时已生效的加权移动平均成本价 $\bar{p}_{\text{entry}}(t_j)$ 与当时净仓 $q(t_j)$**（均仅由 $\le t_j$ 的成交确定性递推）；
     - **严格入场后 K 线边界（绝不重演 `audit-leak` P0-3 入场 K 线前视！）**：在子区间 $[t_j, t_{j+1})$ 上扫描本地已收盘 K 线时，必须强制满足：
       $$
       \text{candle.open\_time\_ms} \ge t_j \quad \textbf{AND} \quad \text{candle.close\_time\_ms} \le \min(t_{j+1},\, t_{\text{asOf}})
       $$
       **绝对禁止扫描 $t_j$ 所在的那一根 K 线**（防止把入场前几十分钟的极值错算为持仓后浮亏！）；对于持续 `< 1h`、跨不过完整 1h K 线的短子区间，优先用满足同一严格边界的已收盘 `15m` K 线（若处于近 48d 覆盖窗内）叠加子区间端点成交价 $p(t_{j+1})$ 估算 MAE，绝不越界前视；
     - 用每根合法已收盘 K 线的最不利极值（多头用 `low`、空头用 `high`）计算子区间浮亏并按时间轴叠加已实现净值曲线，得到标准化跟单 3x 等效口径下的含浮亏最大回撤 $\text{MDD}_{\text{MtM}}$。
   - **硬淘汰阈值**：标准化跟单 3x 等效口径下 $\text{MDD}_{\text{MtM}} > 0.30$（30%），或单笔轮次最大不利偏移（MAE）中位数 `> 8%`（说明跟单人设 8% 止损会被频繁打穿，正如 `audit-quant.md` 中 `0x5732` 与 `0xdf60` 惨亏 -60%/-87%）。
3. **C3 马丁格尔浮亏加仓检测（与决策 V2 100% 同口径）**：
   - 单笔加仓触发定义：独立同向加仓时 $u_{\text{add}} \le -1.5\%$ **OR** $\text{adverseMoveAtr1h} \ge 0.8$（与 `DECISION_BOT_V2_SKILLS_DESIGN.md` `losing_martingale_add` 一字不差）。
   - **硬淘汰阈值**：
     - 账户级马丁加仓占比 $R_{\text{mart}} = \frac{\text{martingaleAdds}}{\text{totalAdds}} \ge 0.45$（需 `totalAdds >= 4`，实证斩杀 `0x7f60e5f6` 达 `58.1%`）；**OR**
     - **深跌倍投型马丁轮次占比** $\ge 0.20$（存在浮亏 $\ge 3\%$ 且加仓额 $\ge$ 上次开/加仓额 $1.2\times$ 的轮次占完结轮次 $\ge 20\%$）。
   - *防误杀与双层协同*：对轻中度逆势加仓（如 `0x513b8629` 的 `38.5%`，且无倍投、净期望为正）不直接硬杀，而是按比例施加软扣分（最多 `-12 分`）并标记 `moderate_averaging_down`，实盘遇到其具体逆势加仓信号时交由决策 V2 的 `martingale-knife-guard` Skill 精准单笔拦截！
4. **C4 自身强平硬红线**：
   - **硬淘汰阈值**：窗口内（90d）`self_liquidation_count >= 1`（来源：`hl_trader_fills.is_self_liquidation = 1` 或 `hl_trader_ledger_updates.delta_type = 'liquidation'`）。实证斩杀 `0xfe40fa3d`（139 次）、`0x89c3f959`（103 次）、`0x801cbfc1`（106 次）、`0x9867b18f`（35 次），同时因严格校验 `liquidatedUser == trader_address`，**零误杀**挂单吃强平的对手方！

---

### 5.4 检测器 D：运气暴击 / 样本稀疏 / 活跃硬门槛（`rejected_lucky_sparse` / `rejected_inactive`）

| 规则 ID | 数学定义与硬淘汰阈值 | 防误杀设计（保护肥尾趋势大师） |
|---|---|---|
| **D1 最低闭环样本与活跃天数** | 42d 筛选窗 `completeRtCount < 8`（30d 滚动窗 `< 6`）**OR** `activeDays < 5` | 排除偶发进出与超长锁仓（如 `0x218a65e2` 0 完结轮次） |
| **D2 单笔暴击集中度与 Ex-Top1 检验** | 定义 $S_{\text{top1}} = \frac{\max_i P_i^+}{\sum_i P_i^+}$：<br>① 当 `completeRtCount < 20`：$S_{\text{top1}} > 0.45$ 硬淘汰；<br>② 当 `completeRtCount >= 20`：放宽至 $S_{\text{top1}} > 0.55$，**且必须满足剔除最大单笔盈利后的剩余轮次总净可跟单收益 $\text{ExTop1NetPnl} > 0$** | 保护经典趋势跟踪者（CTA 天然右偏肥尾，但其余 19+ 笔交易整体仍须能打平/微盈，不能全靠 1 次暴击掩盖持续亏损！） |
| **D3 近 7 天活跃硬门槛** | 距 `asOfMs` 最后成交间隔 `> 7d` **OR** `recentOps7d < 2` | 杜绝死鱼/提现离场号挂在推荐榜（与 `radar.whales` 活跃语义一致，且严格相对 `asOfMs` 计算零前视） |
| **D4 有效资金体量门槛** | $E_{\text{eff}} < \$10{,}000$（严格按 2.4 节 `account_abstraction` 零双算公式计算；历史无快照时按 `median_rt_entry_notional / 5 >= $5,000` 兜底代理） | 过滤高杠杆小额赌徒（实证 `$120–$2,496` 小号 20x–40x 杠杆频繁爆仓），兼容 Unified Account 且不双算 `hold` |

---

## 6. 可跟单性（Copyability）多维评分模型与风格聚类

通过上述全部 4 大反作弊检测器后，候选人进入「可跟单性评分引擎」。核心理念：**交易者自己赚钱 $\neq$ 跟单人能赚钱**（如实证 `0x4950dccf` 自己 `PF=1.72`，但跟单人净期望 `-29.83 bps`）。

### 6.1 净可跟单期望值（Net Copyable Expectancy）精确数学模型

对每个窗口内完整闭环轮次 $i \in \{1, \dots, M\}$（`!openedBeforeWindow && closed`），在指定跟单延迟 $\tau \in \{15\text{s}, 30\text{s}\}$ 下，构造四层真实摩擦成本模型（全部单位：bps，相对轮次参考名义额 $N_i = \max(\text{entryNotional}_i, \text{exitNotional}_i)$）：

#### 1) 真实手续费与平台 Builder Fee 双口径（与决策 V2 回测 100% 对齐）
$$
C_{\text{fee}, i} = 2 \times \begin{cases}
4.5\text{ bps} & \text{主永续合约 (} \text{market\_type} = \text{'perp'} \text{)} \\
9.0\text{ bps} & \text{HIP-3 部署者合约 (} \text{market\_type} = \text{'hip3\_perp'} \text{, 按 } 2\times \text{ 保守估值)}
\end{cases}
$$
$$
C_{\text{builder}} = 2 \times \text{builderFeeBps} \quad (\text{平台默认 } \text{builderFeeBps} = 5.0\text{ bps/边，双向 } 10.0\text{ bps})
$$
为彻底消除「雷达不含 Builder Fee 评出正期望、决策 V2 回测多扣 10 bps 先天转负」的口径断层（已与 `#157` 决策侧拍板统一）：雷达同时输出**策略客观净期望 $E_{\text{copy}}^{\text{raw}}(\tau)$（不含 Builder）**与**平台全摩擦净期望 $E_{\text{copy}}^{\text{all-in}}(\tau)$（含 Builder Fee，双向基础手续费主永续合计 `19.0 bps`、HIP-3 合计 `28.0 bps`）**，且 **A/S 级准入强制核验 $E_{\text{copy}}^{\text{all-in}}(15\text{s}) > 0$**（当平台配置免 Builder 模式 `builderFeeBps = 0` 时两口径自动合一）。

#### 2) 分档流动性滑点（双向，基于资产 24h 成交额与 `audit-quant.md` 实测 L2 深度）

| 流动性分档 | 判定标准（动态自 `data_center.slice_universe_coins`） | 单边滑点 $s_c$ | 双向滑点 $2 s_c$ |
|---|---|---:|---:|
| **Tier 1 主流核心** | `BTC`、`ETH`、`SOL` | `2.5 bps` | `5.0 bps` |
| **Tier 2 高流动 Top 25 山寨** | 日成交额 $\ge \$10\text{M}$ 的主永续（如 `HYPE/XRP/DOGE/AAVE`） | `8.0 bps` | `16.0 bps` |
| **Tier 3 中尾常规山寨** | 日成交额 $< \$10\text{M}$ 的主永续 | `15.0 bps` | `30.0 bps` |
| **Tier 4 HIP-3 / 薄盘口** | `hip3_perp` 或低深度长尾标的（实测 `xyz:SOFTBANK` $1k 单滑点达 32 bps） | `20.0 bps` | `40.0 bps` |

#### 3) 零前视 15s / 30s 延迟逆向价格漂移惩罚
为彻底修复旧版 `lookupDelayedPrice` 用 K 线收盘价导致延迟失效的缺陷，同时兼顾 90 天历史无 tick 数据的可行性：
- **实时/切片命中模式**（当 `hl_market_trades_slice` 在 `[t_open + τ, t_open + τ + 5s]` 内有真实成交价）：直接取该时刻真实市场成交均价计算真实延迟滑损；
- **标准历史波动率模型（严格零前视）**：对开仓时刻 $t_{\text{open}}$（及平仓时刻 $t_{\text{close}}$），仅用**严格 `close_time_ms <= t` 的最近 24 根已收盘 1h K 线**计算小时对数收益率标准差 $\sigma_{1h}(t^-)$，换算为秒级波动率 $\sigma_{1s}(t^-) = \sigma_{1h}(t^-) / \sqrt{3600}$，施加方向性逆向选择惩罚：
  $$
  C_{\text{delay}, i}(\tau) = \kappa_{\text{open}} \cdot \sigma_{1s}(t_{\text{open}}^-) \cdot \sqrt{\tau} \cdot 10^4 + \kappa_{\text{close}} \cdot \sigma_{1s}(t_{\text{close}}^-) \cdot \sqrt{\tau} \cdot 10^4
  $$
  其中逆向选择系数 $\kappa$ 反映主动吃单触发短线价格冲击的真实微结构：
  - 若该腿为 Taker 主导（`entryMakerRatio < 0.5`）：$\kappa = 0.35$（主动扫簿后 15s/30s 价格顺势继续滑走的概率更高）；
  - 若该腿为 Maker 主导（`entryMakerRatio >= 0.5`）：$\kappa = 0.15$（被动限价成交，延迟跟单通常滑损较小，但不为 0）。
  - *数值检验*：典型 BTC 小时波动率 $\sigma_{1h} \approx 0.45\%$ 时，$\sigma_{1s} \approx 0.75\text{ bps}$，$\tau=15\text{s}$ 单边主动延迟漂移约 `1.0–2.0 bps`，$\tau=30\text{s}$ 约 `1.4–2.8 bps`（严格满足 $\sqrt{30/15} = 1.414\times$ 单调递增）；高波动山寨 $\sigma_{1h} \approx 2.0\%$ 时，$\tau=15\text{s}$ 单边达 `4.5 bps`、$\tau=30\text{s}$ 达 `6.4 bps`，与 `audit-quant.md` 实测 `1m` K 线偏差量级高度吻合！

#### 4) 真实方向性资金费（非固定常数）
利用本地 `hl_funding_rates` 按该轮次持仓方向 $\text{sgn}_i \in \{+1, -1\}$ 逐小时精确累算：
$$
C_{\text{fund}, i} = \text{sgn}_i \cdot \sum_{h \in (t_{\text{open}, i},\, t_{\text{close}, i}]} r_{\text{funding}}(c_i, h) \cdot 10^4
$$
（正值代表付费支出，负值代表收资金费补贴；若非 Top 30 切片币种无本地小时费率，保守回退至按多头 `+1 bps/8h` 计费、空头 `0 bps` 不给虚构补贴）。

#### 5) 双口径保守净可跟单期望值（彻底封堵 `0x9336d2e7` 小单赚大单亏漏洞！）
每轮扣全成本后的双口径净可跟单收益率（bps）：
$$
r^{\text{raw}}_i(\tau) = g_i - C_{\text{fee}, i} - 2 s_{c_i} - C_{\text{delay}, i}(\tau) - C_{\text{fund}, i}, \qquad
r^{\text{all-in}}_i(\tau) = r^{\text{raw}}_i(\tau) - C_{\text{builder}}
$$
对任一口径 $r_i \in \{r^{\text{raw}}_i, r^{\text{all-in}}_i\}$，同时计算**等风险/固定保证金跟单口径期望**与**按交易者真实名义额加权口径期望**，取二者下界：
$$
E_{\text{eq}}(\tau) = \frac{1}{M}\sum_{i=1}^{M} r_i(\tau), \qquad
E_{\text{ntl}}(\tau) = \frac{\sum_{i=1}^{M} N_i \cdot r_i(\tau)}{\sum_{i=1}^{M} N_i}, \qquad
E_{\text{copy}}(\tau) = \min\!\big(E_{\text{eq}}(\tau),\; E_{\text{ntl}}(\tau)\big)
$$
同步在**平台全摩擦口径（`all-in`）**下计算主准入指标 $\text{CopyPF}^{\text{all-in}}(\tau)$ 与 **30s 延迟收益留存率** $\text{Retention}^{\text{all-in}}(\tau)$（并列记录 `raw` 口径供科研对比）：
$$
\text{CopyPF}^{\text{all-in}}(\tau) = \frac{\sum_{i} \max(0, r^{\text{all-in}}_i(\tau))}{\max\big(\sum_{i} \max(0, -r^{\text{all-in}}_i(\tau)), 1\big)}, \qquad
\text{Retention}^{\text{all-in}}(\tau) = \frac{E_{\text{copy}}^{\text{all-in}}(\tau)}{\max\big(\min(\bar{g}_{\text{eq}}, \bar{g}_{\text{ntl}}), 1\big)}
$$

---

### 6.2 可跟单性（Copyability）0–100 五维复合评分与分层标准

仅对通过全部反作弊硬红线的交易者计算 `copyability_score`（0–100，默认以与决策回测 100% 同口径的 `all-in` 含 Builder Fee 净期望为主分母）：

| 评分维度 | 权重 | 核心指标与分段线性映射（0–100 归一化） | 设计意图 |
|---|---:|---|---|
| **1. 净可跟单期望与延迟韧性** | **35%** | `0.50 × norm(E_copy^all-in(15s), [0, 70 bps]) + 0.30 × norm(E_copy^all-in(30s), [0, 60 bps]) + 0.20 × norm(Retention^all-in(30s), [0.25, 0.80])` | 最高权重奖励扣吃单、Builder、滑点与延迟后依然厚实的真实可落地 Alpha |
| **2. 风险调整质量与含浮亏回撤** | **25%** | `0.55 × norm(1 - MDD_MtM / 0.30, [0, 1]) + 0.45 × norm(CopyCalmar_MtM, [0, 3.0])` | 重奖低含浮亏回撤的稳健曲线，重罚过山车 |
| **3. 收益一致性与抗运气度** | **15%** | `0.40 × norm(CopyPF^all-in(15s), [1.0, 2.5]) + 0.35 × norm(1 - S_top1 / 0.55, [0, 1]) + 0.25 × WeeklyPosRatio` | 奖励多周稳定盈利、不靠单笔赌命 |
| **4. 执行友好度与容量适配** | **15%** | `0.55 × HoldDurationScore(T_med) + 0.45 × LocalCandleCoveredNotionalShare`（持仓时长 `60m–2880m` 满分 100，`15m–60m` 线性递增 `40->100`，`>7d` 线性微降至 `60`） | 偏向本地 K 线覆盖完善、持仓在 1 小时–2 天黄金波段区的交易者 |
| **5. 近期状态稳健度** | **10%** | `0.50 × norm(recent14dNetBps^all-in, [-30, +50]) + 0.50 × (1 - coldStreakPenalty)`（叠加软惩罚项：轻度马丁、疑似跨所对冲在此统一扣减） | 避免挑到前 30 天大赚、最近两周已策略失效的衰减账户 |

**S / A / B / Candidate / Eliminated 准入硬门槛（严禁全摩擦负期望或 K 线覆盖不足账户进入 A/S 级）**：

| 级别 | 综合评分 `copyability_score` | 必达附加硬约束（全量 AND，与决策回测 100% 同口径） | 生产策略 |
|---|---|---|---|
| **S 级（核心白名单）** | `>= 78` | $E_{\text{copy}}^{\text{all-in}}(15\text{s}) \ge 12\text{ bps}$、$E_{\text{copy}}^{\text{all-in}}(30\text{s}) \ge 8\text{ bps}$、$\text{CopyPF}^{\text{all-in}}(15\text{s}) \ge 1.25$、$\text{MDD}_{\text{MtM}} \le 0.15$、`completeRtCount >= 12`、本地 K 线覆盖率 `>= 85%` | 自动推荐入候选白名单、高频定时快照（每 15m） |
| **A 级（优质观察/白名单）** | `62 .. 77.99` | $E_{\text{copy}}^{\text{all-in}}(15\text{s}) \ge 3\text{ bps}$、$E_{\text{copy}}^{\text{all-in}}(30\text{s}) > 0$、$\text{CopyPF}^{\text{all-in}}(15\text{s}) \ge 1.10$、$\text{MDD}_{\text{MtM}} \le 0.22$、`completeRtCount >= 8`、本地 K 线覆盖率 `>= 85%` | 允许入白名单，配合决策 V2 实时把关 |
| **B 级（观察备选池）** | `45 .. 61.99` | $E_{\text{copy}}^{\text{raw}}(15\text{s}) > 0$（策略本身可覆盖交易所摩擦，但扣除 Builder 费后边缘较薄） | 持续跟踪积累样本，不默认推荐跟单 |
| **Eliminated（淘汰）** | `< 45` 或命中任意反作弊硬红线 | 或 $E_{\text{copy}}^{\text{raw}}(15\text{s}) \le 0$ | 移出白名单并进入冷却期 |

*(对照实测活体标本 `0x513b8629`：策略客观净期望 $E_{\text{copy}}^{\text{raw}}(15\text{s}) = +17.73\text{ bps}$ / $30\text{s} = +15.68\text{ bps}$，扣除双边 `10 bps` Builder Fee 后全摩擦净期望 $E_{\text{copy}}^{\text{all-in}}(15\text{s}) = +7.73\text{ bps}$ / $30\text{s} = +5.68\text{ bps}$ 依然严格为正，配合 `RTs=34`、`medHold=74.7m`、`top1=15.6%` 与轻度马丁软扣分后稳居 **A 级**，无缝衔接到决策 V2 回测同样保持正收益基线！)*

---

### 6.3 确定性风格自动聚类标签（与决策 V2 100% 对齐，支持 PIT 按时点重算）

与 `@decision-researcher`（`DECISION_BOT_V2_SKILLS_DESIGN.md` 第 2.2 / 7.2 节）严格对齐 **6 枚举 `style_tag`**，**不使用随机 K-Means**（杜绝样本池变动引起聚类中心漂移与前视泄露），采用**纯确定性、仅依赖 `< asOfMs` 已完结轮次与已收盘 1h/4h K 线的规则决策树**，可在任意历史时刻 `asOfMs` 以毫秒级纯函数精确重算：

先计算 5 个严格 PIT 特征（仅对窗口内已完结轮次 `closeTimeMs < asOfMs`，所需行情严格来自 `hl_candles.close_time_ms <= openTimeMs`）：
1. **币种集中度（HHI）**：$\text{HHI}_{\text{coin}} = \sum_c \left(\frac{V_c}{\sum V}\right)^2$；主币种占比 $w_{\text{top1}}$；交易去重币种数 $K_{\text{coin}}$；
2. **中位持仓时长**：$T_{\text{med}}$（分钟）；
3. **趋势顺势开仓占比** $R_{\text{trend}}$：开仓方向与开仓前已收盘 4h EMA20 斜率（及 1h EMA20 位置）同向的轮次占比；
4. **突破动能开仓占比** $R_{\text{brk}}$：开仓价突破前 24 根已收盘 1h K 线高点（做多）或跌破前 24 根低点（做空），且开仓前 4h 波动扩展的轮次占比；
5. **反转均值回归开仓占比** $R_{\text{rev}}$：在开仓前 6h 收益率与交易方向相反且偏离 1h EMA20 $\ge 1.2\text{ ATR}$ 时逆势建仓的轮次占比。

**确定性优先判定树（从上至下首个命中即输出 `styleTagPit`）**：

| 优先级 | `style_tag` 枚举 | 确定性判定条件（严格 `< asOfMs`） | 给下游决策 V2 / Prompt Assembler 的直接战术语义 |
|---:|---|---|---|
| 0 | `unknown` | `completeRtCount < 5` 或有效 K 线匹配率 `< 0.5` | 样本不足，禁止激活高确信增仓 Skill |
| 1 | `single_asset_specialist` | $\text{HHI}_{\text{coin}} \ge 0.72$ **OR** $w_{\text{top1}} \ge 0.85$（如 `0x513b8629` 的 `HHI=0.928`） | 高度熟悉单一主力币种盘感；**一旦跨去非主币种开仓则显著降权** |
| 2 | `breakout_momentum` | $R_{\text{brk}} \ge 0.45$ **AND** $R_{\text{trend}} \ge 0.55$ | 突破追动量型；**需严防低 ADX 震荡市假突破**（强触发 `chop-whipsaw-filter`） |
| 3 | `trend_swing` | $R_{\text{trend}} \ge 0.60$ **AND** $T_{\text{med}} \ge 120\text{ min}$ | 顺势主浪波段型；顺 15m/1h/4h 共振时是 `trend-resonance` 与 `high-conviction-sizing` 最佳搭档 |
| 4 | `mean_reversion_swing` | $R_{\text{rev}} \ge 0.45$ **AND** $R_{\text{trend}} < 0.50$ | 极值反转/左侧抄底摸顶型；**需强防极端单边趋势接飞刀与马丁摊平**（与 `martingale-knife-guard` 联动） |
| 5 | `multi_asset_rotator` | $K_{\text{coin}} \ge 5$ **AND** $\text{HHI}_{\text{coin}} \le 0.35$ | 多币热点轮动型；重点关注组合相关性与同向敞口撞车（`portfolio-concentration-guard`） |
| 6 | `trend_swing` / `unknown` 兜底 | 若 $R_{\text{trend}} \ge 0.50$ 归 `trend_swing`，否则 `unknown` | 保证全空间完备无异常分支 |

> **零前视铁律**：在 Phase 4 回测与决策特征构造中，**绝对禁止**读取 PostgreSQL 当前态 `radar.whales.style_tag` 或 `radar.trader_candidates.style_tag`；回测必须现场调用共享纯函数 `classifyKoiStylePit(roundTripsBeforeAsOf, candlesBeforeOpen)`。PG 中落盘的 `style_tag` 仅用于实盘前端展示与实盘候选队列检索。

---

## 7. Walk-Forward 样本外筛选验证方案（Phase 4）

为防止「锦鲤筛选规则集自身过拟合历史数据」（即调出一套只对过去 45 天有效的阈值，一到实盘就失效），Phase 4 实行与数据中心、决策研究**三方完全对齐的 90 天铁板三段时序隔离 + 滚动 Walk-Forward 检验**。

### 7.1 三段时序切分与时间零泄露架构

与 `DATA_CENTER_AND_REFACTOR_SPEC.md` 及 `DECISION_BOT_V2_SKILLS_DESIGN.md` 统一对齐为 **42d + 28d + 20d = 90 天**（后两段合计 48 天，完整落在 HL `15m` K 线实测 `52.07d` 历史保留上限之内）：

```
|------------ Discovery / Selection (42d) ------------|---- Validation (28d) ----|-- Sealed Holdout (20d) --|
T-90d                                               T-48d                      T-20d                      T-0d
   └─ 用 [T-90d, T-48d) 历史数据筛锦鲤群 G_val           └─ 检验 G_val 在未来 28d     └─ 冻结规则集在 [T-62d, T-20d)
      (仅用 < T-48d 数据，1h/4h K线完整覆盖)               真实跟单表现 + 有限调优        重筛最终锦鲤群 G_oos，一次性
                                                          (规则集调优上限 <= 6 轮)       盲测 [T-20d, T-0d]，锁死消费！
```

**补充滚动 Walk-Forward 稳定性检验（在 Discovery + Validation 70 天内进行，不触碰 Holdout）**：
- 以 **28 天筛选窗 → 紧随其后 14 天测试窗**，步长 14 天滚动 3 折（Fold 1：`[T-90d,T-62d) → [T-62d,T-48d)`；Fold 2：`[T-76d,T-48d) → [T-48d,T-34d)`；Fold 3：`[T-62d,T-34d) → [T-34d,T-20d)`），校验筛选器在不同行情周期（单边牛/单边熊/宽幅震荡）下的跨期稳健性，避免单一窗口撞行情。

**冷启动历史无 `clearinghouseState` 快照的透明处理**：
- 由于 Hyperliquid 不提供历史持仓快照，在 `[T-90d, T-20d)` 的冷启动回测中，反作弊检测器 C1/C2 自动启用「**Fill-Implied MtM 成交隐含浮亏路径回撤** + `hl_trader_funding_payments` + `hl_trader_ledger_updates`（出入金/强平）+ 马丁检测」，显式在实验记录标注 `snapshotCoverageMode = 'fill_implied_mtm_fallback'`，确保与实盘逻辑的差异 100% 可审计；待数据中心持续运行积累真实定时快照后，自动无缝切换为 `live_snapshots_enabled`。

### 7.2 三组配对对照组（相同资金模型、相同延迟与全摩擦引擎）

所有对照组均在**完全相同的无前视跟单模拟器**（标准初始资金 `$1,000 USDC`、单笔保证金 `$40` = 4% 防锁死仓位、杠杆 `3x`、止损 `8%`、真实 `4.5 bps` Tier 0 吃单费 + 平台默认 `5.0 bps` Builder Fee、分档滑点、真实小时资金费、延迟 `15s` 与 `30s` 双档，与决策 V2 回测 100% 同口径）下运行：

1. **实验组 $G_{\text{V2}}$（锦鲤雷达 V2）**：按冻结规则集筛选出的 Top-$K$（如 $K = 10$）S/A 级锦鲤组合；
2. **对照基线 1 $G_{\text{LB}}$（原排行榜基线）**：本地 PG `radar.whales` 旧版逻辑（或历史同等逻辑按前期收益+账户规模排出的 Top-$K$）；
3. **对照基线 2 $G_{\text{Rand}}$（随机活跃交易者基线）**：从通过 L1 漏斗且满足基础活跃与资金门槛的候选池中随机抽取 $K$ 名交易者，重复 **20 次 Bootstrap 抽样**取均值与 95% 置信区间；
4. **对照基线 3 $G_{\text{NaivePnL}}$（无反作弊纯历史盈利基线）**：在相同筛选窗内仅按历史已实现净利排名前 $K$（用于精准消融证明「反作弊 + 净可跟单期望」而非仅仅「挑历史赚钱的人」带来了样本外超额收益！）。

### 7.3 不可篡改的样本外验收指标与防过拟合红线

1. **物理防偷看锁**：`research.experiment_rounds` 表使用 `uq_experiment_rounds_sealed_holdout_once` 局部唯一索引，每个研究批次对 Sealed Holdout `[T-20d, T-0d]` **仅允许消费 1 次**；Validation 阶段规则集参数调优次数硬上限 **`<= 6` 轮**，且禁止针对单个地址硬编码白名单/黑名单。
2. **四大晋级硬标准（Validation 与 Sealed Holdout 必须同时达标）**：
   - **显著跑赢排行榜与随机组**：$G_{\text{V2}}$ 在 15s/30s 延迟全摩擦（含 Builder Fee）口径下的组合净收益率与 Calmar 比率均显著高于 $G_{\text{LB}}$ 与 $G_{\text{Rand}}$（相对随机组 Bootstrap 单侧检验 $p < 0.05$，且相对 $G_{\text{LB}}$ 组合最大回撤下降 `>= 30%`）；
   - **正的样本外净可跟单期望**：$G_{\text{V2}}$ 在 OOS 窗口内的所有跟随成交聚合全摩擦净期望 $E_{\text{copy}}^{\text{all-in, OOS}}(15\text{s}) > 0$（绝不允许样本内大赚、样本外转负）；
   - **反作弊有效率**：$G_{\text{V2}}$ 在 OOS 窗口内爆发「单账户未实现浮亏 > 25% 或自身强平」的踩雷率 `< 10%`（远低于 $G_{\text{LB}}$ 与 $G_{\text{NaivePnL}}$）；
   - **零前视自动化投毒通过（100% Bit-for-Bit）**：将 `T-48d` 之后的所有成交、K 线、持仓快照与账本记录注入极端随机扰动（价格 $\times 10$、全量盈利或全量爆仓），在 `asOfMs = T-48d` 处重新运行筛选器，输出的候选集合、反作弊状态、`copyability_score` 与 `style_tag` 必须与未扰动版 **100% 字节级一致**！
3. **LLM Wiki 自动化沉淀**：每轮筛选规则集消融与 Walk-Forward 结果按 `DATA_CENTER_AND_REFACTOR_SPEC.md` 规范自动沉淀至 `docs/llm-wiki/anti-cheat/`（反作弊误杀/漏杀案例）、`docs/llm-wiki/koi-profiles/`（脱敏物种谱系）与 `docs/llm-wiki/experiments/<round_code>.md`。

### 7.4 冷启动幸存者偏差诚实披露与闭环消除机制

> **【红队透明披露】冷启动期幸存者偏差（Survivorship Bias）边界**：  
> 在冷启动阶段（部署首日 $T_0$），由于我们是从 $T_0$ 当天的公开 WS `trades` 切片捕获「今天仍存活并活跃交易」的地址再向前回溯 90 天（`[T-90d, T-0d]`），**该冷启动候选池天然不包含在过去 90 天内已经爆仓归零、清仓销号或彻底退场的交易者**。因此，冷启动单次历史回测的绝对收益率可能带有轻度正向幸存者偏移（不可直接外推为长期稳态绝对收益）。

**两阶段缓解与彻底消除路径**：
1. **冷启动期（$T_0$ 立即执行）**：
   - 强制将既有 PG `radar.whales` 中的 68 条历史样本（含已强平归零的 `0xfe40fa3d`、已清仓提现的 `0x7f60e5f6` 及 24 个休眠失效账户）全部并入冷启动历史评估全集，作为真实的「历史死亡/失效负样本锚」；
   - Phase 4 报告中所有冷启动实验必须显式标注 `cohortSurvivorshipMode = 'cold_start_partial_survivor'`，并将核心决策依据锚定在 **配对相对超额（$G_{\text{V2}} - G_{\text{LB}}$、$G_{\text{V2}} - G_{\text{Rand}}$、$G_{\text{V2}} - G_{\text{NaivePnL}}$）** 而非孤立绝对收益。
2. **部署后永久消除（$T_0 + 90\text{d}$ 起 100% 零幸存者偏差）**：
   - 数据中心自部署日起，每日 UTC 00:00 对当天 L1/L2 发现的全部活跃地址落盘**不可变历史快照**（记录 `(snapshot_date, address, first_seen_ms, status)`，即使某地址次日爆仓归零也永久保留在历史候选全集中）；
   - 当真实在线积累满 90 天后，Walk-Forward 筛选窗严格仅从 `first_seen_ms <= T_select_end` 的不可变历史快照取候选全集，届时全面切换为 `cohortSurvivorshipMode = 'point_in_time_survivor_free'`，实现 100% 无幸存者偏差的机构级检验！

---

## 8. 跨模块接口对齐与工程复杂度边界

### 8.1 与 `@dc-architect`（数据中心 DDL）的字段全量核对表

已逐表核对 [`docs/DATA_CENTER_AND_REFACTOR_SPEC.md`](file:///Users/qwusr/Documents/EchelonFi/docs/DATA_CENTER_AND_REFACTOR_SPEC.md)（含 `#150/#152/#154/#158` 全部对齐修订），确认全部字段与采集口径 100% 一致：

| 数据表 | 锦鲤雷达 V2 消费字段 | 对齐状态与关键约束 |
|---|---|---|
| CH `hl_market_trades_slice` | `coin`, `side`, `px`, `sz`, `notional_usd`, `buyer`, `seller`, `taker_address`, `maker_address`, `fill_time_ms`, `is_ws_snapshot` | ✅ 已统一：每 15m 增量扫 24h 滚动窗（过滤 `is_ws_snapshot = 0`），不卡 `taker_ratio >= 0.20` |
| CH `hl_trader_fills` | `trader_address`, `tid`, `oid`, `coin`, `market_type`, `dex`, `side`, `dir`, `px`, `sz`, `notional_usd`, `start_position`, `closed_pnl`, `fee`（**保留负值**）, `fee_token`, `crossed`, `twap_id`, `hash`, `is_self_liquidation`, `liquidated_user`, `fill_time_ms` | ✅ 已统一：**唯一写入口径 `userFillsByTime(aggregateByTime=true)`**（禁混写非聚合 WS 碎单）；逆向分段拉取防 10k 截断丢失近端 |
| CH `hl_trader_funding_payments` | `trader_address`, `coin`, `funding_time_ms`, `usdc_amount`, `szi`, `funding_rate` | ✅ 已齐备；供检测器 A3/A4 计算资金费主导比 |
| CH `hl_trader_ledger_updates` | `trader_address`, `event_time_ms`, `delta_type`, `usdc_value`, `raw_delta_json` | ✅ 已齐备；供 C2 TWR 充提剥离与 C4 强平核查 |
| CH `hl_trader_position_snapshots` | `trader_address`, `snapshot_time_ms`, `account_abstraction`, `account_value`, `spot_usdc_usd`, `spot_usdc_hold_usd`, `effective_account_value`, `total_ntl_pos`, `total_margin_used`, `total_unrealized_pnl`, `unrealized_pnl_ratio`, `open_positions_count`, `perp_net_delta_ratio`, `spot_non_usdc_ntl_usd`, `spot_perp_hedge_ratio`, `positions_json` | ✅ 已统一：严格区分 `unifiedAccount`（`account_value + max(0, spot_usdc_usd - spot_usdc_hold_usd)`）与普通账户（仅 `account_value`），零双算且防洗白 |
| CH `hl_candles` / `hl_funding_rates` | `15m` / `1h` / `4h` 已收盘 K 线（`close_time_ms <= asOfMs`）、每小时 `funding_rate` | ✅ 已统一：冷启动增加 Stage 4C 补采候选池 Top `+30` 非 Top 30 活跃币种，A/S 级强约束 K 线覆盖率 `>= 85%` |
| PG `radar.trader_candidates` | 完整漏斗状态机列 + `stream_active_minutes_24h`、`stream_distinct_coins_24h`、`fills_truncated`、`anti_cheat_status`、`anti_cheat_reasons`、`copyability_score`、`net_copy_expectancy_15s_bps`（含全摩擦 `all-in` 主列及 JSONB `raw` 对照）、`net_copy_expectancy_30s_bps`、`style_tag`、`ruleset_version` | ✅ 已齐备；部署后配合每日不可变候选池快照表/分区消除幸存者偏差 |
| PG `radar.filter_rulesets` | `ruleset_version`, `pre_filter_config`, `anti_cheat_thresholds`, `copyability_weights`, `style_classifier_config`, `oos_validation_summary` | ✅ 已齐备；支持版本化 A/B 与一键回滚 |

### 8.2 与 `@decision-researcher`（决策 V2）的 3 项共享契约

1. **共享纯函数 `reconstructRoundTrips(fills)`**：统一置于 `packages/decision-core/src/round-trips.ts`，雷达筛选与决策 `koiV2` 100% 同源同口径；
2. **统一 `style_tag` 6 枚举与 PIT 派生函数 `classifyKoiStylePit`**：消除静态快照前视风险；
3. **统一马丁浮亏加仓单笔判定基线**（`u_add <= -1.5%` 或 `adverseMoveAtr1h >= 0.8`）：形成「雷达端硬拦截重度马丁赌徒（`>= 45%`）+ 决策端实时单笔拦截轻中度锦鲤的偶发逆势摊平」双防线。

### 8.3 工程简洁性与边界控制

- **不造重型 ML/聚类基础设施**：反作弊检测器、净可跟单期望与风格聚类全部以纯 TypeScript 确定性函数实现（零外部 Python 依赖、零随机种子漂移、单测 100% 可复现）；
- **单入口校验**：原始 HL API / ClickHouse 行数据仅在数据中心同步与 PIT 数据源入口做一次类型与时点校验，内部评分与反作弊模块直接依赖强类型结构流转；
- **零破坏兼容**：保留现有 `account.*`、`engine.*` 全部用户资金与订阅表零改动，保留 `radar.whales` 既有 68 条记录及 API 向后兼容，仅增量扩展 V2 评分与规则集版本字段。
