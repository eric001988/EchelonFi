# Round 1 ~ Round 3 演化复盘与跨模型对决报告

- **更新时间**：2026-12-21
- **严格纪律**：全部试验仅使用 `IS_CORE` / `WF_A` / `WF_B`，**封存终审盲测窗 `SEALED_OOS`（2026-12-12 ~ 2026-12-21）全程未触碰**；全部策略 100% 通过 `PIT_POISON_CHECK`（+500% 未来投毒哈希字节级一致）与匿名化零泄漏扫描。

## 一、Round 1~2 关键踩坑与方法论升级

1. **旧版前 260 笔 raw fill 引擎缺陷已彻底修复**：发现某高频交易者短窗拆单加仓在第 6 笔就打满保证金（`open_count=6`），导致后续 254 笔信号空转。
   - **升级 `arena_v2/v4`**：引入 **Episode Coalescing（独立决策事件聚合）** + **公平单仓保证金上限（`MaxMarginPerPos = 0.14`，盲跟与 AI 对等约束）** + **无堵塞逐笔归因（`Spread`、`Welch t`、`ROC-AUC`、分位数校准）**。
2. **api `score` 为 0-indexed（`0.0 ~ 4.0`）**：旧策略把 `max_risk` 误设为 `3.8 ~ 4.9`，导致风险拦截永不触发；Round 3 起全部修正为 `0..4` 标尺。
3. **三窗 5,664 笔真实 PIT 特征 IC 实测**（见 [pit_feature_ic_report.md](file:///Users/qwusr/Documents/EchelonFi/docs/research/evolution/pit_feature_ic_report.md)）：
   - 锁定 8 个三窗 100% 符号一致的铁律因子（头部：`atr14_1h_pct` LossAUC=`0.680`、`atr14_15m_pct` `0.672`、`funding_dir_bps` `+0.087`、`tr_taker_ratio` `-0.087`、`is_taker` `-0.071`、`tr_rec10_wr` `+0.070`）；
   - 剔除了跨牛熊翻转噪声（`ret_72h_dir`、`dist_ema20_4h_dir`、`trend_align_num`、`intel_sent_dir`、`tr_pf`）。

## 二、Round 3 横向排行榜（`WF_A`，`5,655` 笔原始成交 / `197` 独立 Ep）

| 方案 | 模型 | 胜率 AUC | 大亏 AUC | 均 Spread | 均 Alpha（`v4` 公平封顶） | 跑赢盲跟 | 核心结论 |
| --- | --- | :---: | :---: | :---: | :---: | :---: | --- |
| **`r03_01_vol_avoid`** | **`gemini-decision-2`** | **`0.596`** | **`0.699`** | **`+83.2 bps`** | **`+13.28%`**（`lev5 +16.56%`, `lev10 +16.15%`） | **`3/3`** | **绝对王者！** 超越纯量化线性基准 `0.592/0.679`！ |
| **`r04_01a_vol_asym_soft`** | **`gemini-decision-2`** | **`0.596`** | **`0.699`** | **`+36.7 bps`** | **`+6.82%`**（`lev2 -0.07%` 几近零损，DD `16.26%->6.16%`） | **`3/3`** | 零新调用验证非对称加仓防御有效 |
| `r03_02_carry_maker` | `gemini-decision-2` | `0.520` | `0.556` | `+167.0 bps` | `-1.48%`（`v4` 封顶后） | `1/3` | 仅作辅助因子融合，不宜独立担纲 |
| `r03_03_hot_hand` | `gemini-decision-2` | `0.583` | `0.546` | `-48.2 bps` | `+0.79%` | `1/3` | 短期胜率有一定区分度但尾险偏弱 |
| `r03_04_denoised_joint` | `gemini-decision-2` | `0.504` | `0.475` | `-39.1 bps` | `+15.59%`（跳过 74%~87%） | `3/3` | **伪赢家**：多问稀释注意力，AUC=0.50 靠空仓躲跌 |
| `r03_05_dual_debate` | `gemini-decision-2` | `0.543` | `0.516` | `+12.4 bps` | `-7.66%` | `0/3` | 淘汰 |
| `llm_v1_single` | `gemini-3.1-flash-lite` | `0.508` | **`0.386`** | `-37.3 bps` | `-2.63%` | `0/3` | **惨败**：高阶生成模型未校准反指大亏，被 `gemini-decision-2` 碾压 `+0.313` AUC！ |

## 三、核心架构洞察与 Round 4 进化方向

1. **注意力聚焦定律**：在 `gemini-decision-2` 上，**越聚焦单一核心量化问题（如 `tail_loss_risk` 0..4 打分），AUC 越高（`0.699`）**；同一请求塞入 3-4 个问题反而导致注意力分散（`AUC→0.50`）。
2. **专用 Decisions API 全面碾压通用生成模型**：`gemini-decision-2`（校准概率、0 输出 token、~500ms 延迟）全面碾压 `gemini-3.1-flash-lite`（`BigLossAUC 0.699 vs 0.386`）。
3. **Round 4 正在后台验证**（`task-4914`）：`r04_01_vol_carry_score`、`r04_02_quant_hint_score`（注入 `Q:` 分档）、`r04_03_add_penalty_score`（非对称加仓重罚）、`r04_04_edge_vol_pair`（黄金双问），以及 `r03_01_vol_avoid` 在全新未见新数据窗 **`WF_B`（`E1_elite,E2_high_pf_agg`, `437` Ep）** 上的跨窗口稳健性检验！
