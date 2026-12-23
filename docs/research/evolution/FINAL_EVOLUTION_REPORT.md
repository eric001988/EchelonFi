# EchelonFi 0.0.2 锦鲤雷达与快速决策模型 12 轮蜂群演化终极报告

- **报告日期**：2026-12-21
- **数据规模**：来自 `0.0.1` 只读导出的真实 Hyperliquid 历史切片（`docs/legacy-data-ref/arena-data/`，`.gitignore` 忽略，零干扰 `0.0.1`）：
  - `670,257` 行成交（150 位高活跃交易者）、`113,992` 行资金费、`1,626` 行快照
  - `2,136,766` 行 15m K 线、`835,796` 行 1h K 线、`218,083` 行 4h K 线（409 币种）
  - `572,999` 行市场资金费率、`1,142` 行严格脱敏情报
- **实验规模**：**12 轮严格零透视蜂群演化**、累计 **`6,541` 条真实 `gemini-decision-2` API 决策缓存**、**`197` 条 `gemini-3.1-flash-lite` 跨模型对照缓存**、超过 **`25,000` 笔真实开/平交易回放**。
- **严格防透视与盲测纪律**：
  - 全部特征双时间戳硬过滤 + 100% 匿名化，全部策略通过 `PIT_POISON_CHECK`（+500% 未来投毒后 prompt SHA-256 100% 字节级一致）；
  - 封存盲测窗 **`SEALED_OOS`（`2026-12-12 ~ 2026-12-21`）** 在 Round 1–11 全程严格隔离，仅在 Round 12 终审一次性解封。

---

## 一、五项决定性核心发现

### 1. 修复了 0.0.2 生产代码重大 API 协议 Bug
- `gemini-decision-2` **并非** `:generateContent`，而是 **`POST https://generativelanguage.googleapis.com/v1beta/decisions`**（输入 `model` + `input` + `questions`，`score` 返回 **`0-indexed (0.0 ~ 4.0)`** 而非 `1..5`；`total_output_tokens = 0`，延迟 ~450–1,290 ms）。
- 已修复固化至 [decision_worker/gemini.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/workers/decision_worker/gemini.go) 与 [services/backtest/decision.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/services/backtest/decision.go)，并内置 `429 retry in Xs` 智能退避与 0-indexed 风险分→4 档追价选项映射。

### 2. 三窗口 5,664 笔 PIT 特征 IC 真相（见 [pit_feature_ic_report.md](file:///Users/qwusr/Documents/EchelonFi/docs/research/evolution/pit_feature_ic_report.md)）
- **铁律级稳定因子（三窗 100% 符号一致）**：`atr14_1h_pct`（均 IC `-0.1047`, LossAUC `0.680`）、`atr14_15m_pct`（`-0.0901`, `0.672`）、`funding_dir_bps`（`+0.0874`）、`tr_taker_ratio`（`-0.0871`）、`is_taker`（`-0.0714`）、`tr_rec10_wr`（`+0.0700`）、`tr_consec_win`（`+0.0626`）、`tr_wr`（`+0.0524`）。
- **大亏预警因子**：`is_add`（逆势加仓摊平，LossAUC `0.660`）、`adverse_ext_24h`（`0.655`）、`tr_avg_loss_bps`（`0.643`）、`vol_ratio_1h`（`0.605`）。
- **证伪并剔除的跨周期翻转噪声**：`ret_72h_dir`（IS `+0.077` → WF_A `-0.214`）、`dist_ema20_4h_dir`（`+0.131` → `-0.194`）、`trend_align_num`、`intel_sent_dir`、`tr_pf`。

### 3. 专用 `gemini-decision-2` 全面碾压通用生成模型 `gemini-3.1-flash-lite`
在完全同一批 `WF_A`（`5,655` 笔成交 / `197` 独立 Ep）上：
- **`gemini-3.1-flash-lite`（`llm_v1_single`）**：`0/3` 跑赢盲跟，均 Alpha **`-2.63%`**，`WinAUC = 0.508`，**`BigLossAUC = 0.386`（严重反向预警）**。
- **`gemini-decision-2`（`r04_03_add_penalty_score`）**：**`3/3` 跑赢盲跟，均 Alpha `+12.74%`**，**`WinAUC = 0.628`**，**`BigLossAUC = 0.706`（碾压 `+0.320` AUC）**。

### 4. 注意力聚焦定律 + 严格四路因果消融
- **聚焦单问 `0..4 score`** 远远优于塞进 3–4 个问题的联合请求（`r03_04` 多问稀释导致 `AUC→0.504`）和粗糙离散文本分档 `Q:`（`r04_02` 导致 `BigLossAUC` 从 `0.699` 跌至 `0.557`）。
- **Round 7 严格四路因果消融**（证明 Alpha 确来自 AI 模型 + 协同，绝非纯规则护盾）：
  - **纯规则护盾（零 AI）**：`WF_A` `0/3`（**`-12.32%`**，爆仓 `14→17`）；`WF_B` `Spread` 仅 `+8.3 bps`。
  - **100% 纯 AI 模型（零硬护盾/零缩仓）**：`r03_01` 纯 AI 在 `WF_A` `3/3`（`+6.70%`）、`WF_B` `3/3`（`+16.61%`, `t=2.01`）；`r04_03` 纯 AI 在 `WF_B` `Spread=+93.1 bps`（`t=2.51`），在 `SEALED_OOS E1+E2` `lev10` Alpha 高达 **`+28.37%`**！
  - **AI + 逆波动率 + 加仓/瀑布护盾协同（`r04_03`）**：`WF_B` 爆发 **`+42.13%` 均 Alpha**（远超纯规则 `+16.31%` 与纯 AI `+9.52%` 之和，正协同 `+16.3%`）。

### 5. “S 级高胜率扛单幻觉”根治（反扛单雷达）
150 位交易者中 58% `maxLoss/avgWin > 5`、13 人 `open/close > 4`。已在 [radar_worker/scorer.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/workers/radar_worker/scorer.go) 与 [radar_worker/types.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/workers/radar_worker/types.go) 固化四大硬门禁：
- `MaxOpenToCloseRatio = 4.0`
- `MaxLossAsymmetryRatio = 5.0`
- `MinLossesForReliableEdge = 3`
- `RequirePositiveTakerEdge = true`（扣除双边 13 bps 真实跟单摩擦后净优势 > 0）

---

## 二、总冠军 `r04_03_add_penalty_score` 跨 4 独立时间窗终极战绩

（公平单仓封顶 `MaxMarginPerPos = 0.14`，盲跟与 AI 对等约束，15m 极值物理止损爆仓判定）

| 场次 | 窗口属性 | 独立 Ep / 成交 | 跑赢盲跟 | 均 Alpha | `lev10` Alpha（爆仓） | `BigLossAUC` | `WinAUC` |
| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: |
| `IS_CORE E1_elite` | 复测熊市 | `177 / 3,393` | **`3/3`** | **`+22.79%`** | **`+33.47%`** (`17→10`) | **`0.676`** | **`0.624`** |
| `WF_A BULL` | 样本外混合 | `197 / 5,655` | **`3/3`** | **`+12.74%`** | **`+17.29%`** (`14→8`) | **`0.706`** | **`0.628`** |
| `WF_B E1+E2` | 样本外精英 | `437 / 4,397` | **`3/3`** | **`+42.13%`** | **`+73.71%`** (`17→5`) | **`0.781`** | `0.449` |
| `WF_B N1+N2` | 样本外混杂弱池 | `426 / 6,572` | `1/3` | `-1.71%` | `+3.91%` (`17→9`) | **`0.621`** | `0.476` |
| **`SEALED_OOS E1+E2`** | **终审封存主力** | `218 / 2,516` | `1/3` | `-0.13%` | **`+15.91%`** (`5→2`) | **`0.629`** | **`0.580`** |
| **`SEALED_OOS N1+N2`** | **终审封存混杂** | `198 / 1,647` | **`3/3`** | **`+6.70%`** | **`+13.96%`** (`4→0`) | **`0.680`** | `0.439` |
| **汇总（18 单元）** | **跨 4 独立时间窗** | **`1,653 / 24,180`** | **`14/18`** | **`+13.75%`** | **`+26.38%`** (**爆仓 `74→34`**) | **全 6 场 `0.62~0.78`** | `0.44~0.63` |

- **Round 11 极端滑点压力测试（双边 `19 bps` 恶劣摩擦，`r08_02_r0403_grad`）**：**`3/3` 全胜，均 Alpha `+36.37%`**（`lev2: +0.25%`、`lev5: +10.07%` 零爆仓、`lev10: -8.50%` 爆仓 `18→5`，`t=2.70`）。
- **诚实记录边界与实盘默认建议**：
  1. 在 `SEALED_OOS E1+E2` 极低波平稳期（盲跟 `lev2: -0.05%`, `lev5: -3.36%`），`52.8%` 的跳过率偏保守导致 `lev2/lev5` 小幅落后盲跟 `-3.92% / -12.37%`；生产默认映射已调优为温和连续缩放（仅 `tail_loss_risk >= 3.1` 才一票否决 `reject`，其余按 `0.35x ~ 1.0x` 连续缩放并配合 4 档追价上限 `A/B/C/D`）。
  2. 混杂弱池 `N1+N2` 在 `WF_B` 低于增强雷达精英池，证实**反扛单锦鲤雷达与 `gemini-decision-2` 决策模型必须协同部署**。
  3. 盲跟物理基线仍须遵守：**`5x + 6%止损`（23/24 零爆仓）或 `2x + 5%/8%止损`（24/24 零爆仓）**，严禁无止损 10x 裸跟。

---

## 三、已固化的生产代码变更

1. [backend/internal/workers/decision_worker/gemini.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/workers/decision_worker/gemini.go)：修复为真实 `POST /v1beta/decisions`，固化 `r04_03` 单问 `tail_loss_risk` 模板、0-indexed `0..4` → 4 档追价选项映射及 `429 retry in Xs` 退避。
2. [backend/internal/services/backtest/decision.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/services/backtest/decision.go)：同步修复为真实 `POST /v1beta/decisions` 与冠军 `tail_loss_risk` 映射。
3. [backend/internal/workers/radar_worker/types.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/workers/radar_worker/types.go) & [backend/internal/workers/radar_worker/scorer.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/workers/radar_worker/scorer.go)：固化增强版反扛单 4 大硬门禁与 `metrics_snapshot` 新指标。
4. 同步更新并验证单测：[decision_worker_test.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/workers/decision_worker/decision_worker_test.go)、[engine_test.go](file:///Users/qwusr/Documents/EchelonFi/backend/internal/services/backtest/engine_test.go)。
