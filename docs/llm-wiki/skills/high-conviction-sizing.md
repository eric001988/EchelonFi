---
doc_id: "skill-high-conviction-sizing"
doc_type: "skill"
title: "Skill 档案：高确信双周期强趋势增仓评估器（high-conviction-sizing）"
version: "2.3.0"
status: "active"
updated_at: "2026-12-19T10:55:00.000Z"
generated_by: "human_and_ai"
source_refs:
  skill_id: "high-conviction-sizing"
  pg_round_code: "P4-SKILL-D3-V220-VAL"
  dataset_split: "validation"
  assembler_version: "v2.3.0"
  tables: ["decision.prompt_skills", "echelonfi.v_model_decision_dataset"]
metrics_summary:
  priority: 80
  d1_boost_alpha_usdc: -4.96
  d2_boost_alpha_usdc: 4.88
  d3_boost_alpha_usdc: 4.88
  d3_boost_win_rate_pct: 100
tags: ["skills", "sizing", "conviction-boost", "125pct-tier", "anonymized"]
anonymized_verified: true
---

# Skill 档案：高确信双周期强趋势增仓评估器（`high-conviction-sizing`）

- **所属类别**：`sizing`（稀缺高确信 `1.25x` 放大档授权器）
- **优先级与互斥**：优先级 `80`（全库最低，必须全部五大防守红牌无一触发才可激活）；互斥模板为全部五大防守红牌（`martingale-knife-guard`、`news-macro-shock`、`portfolio-concentration-guard`、`chop-whipsaw-filter`、`koi-cold-streak-brake`）
- **演进版本**：`v2.0.0` → `v2.1.0` → 固化纳入 `v2.3.0` 候选全套
- **返回目录**：[决策 Skill 知识档案目录](./README.md)

## 一、第一性原理与放大档纪律

放大仓位倍数（`1.25x`）本质上是在优质信号中提取非线性正偏度，但如果把放大档用在了大周期缺乏趋势动能的伪突破或已经重仓堆叠的二次加仓上，放大就会变成双倍踩雷。因此 `1.25x` 必须满足极高纯度的「五重净空 + 双周期强趋势 + 非追高 + 轻初始敞口 + 交易者硬战绩」联合硬门槛。

## 二、触发条件与提示词演进（`v2.0.0` → `v2.3.0`）

| 演进维度 | 基线版本（`v2.0.0`） | 精修候选版本（`v2.3.0`） | 修订依据（验证集实证） |
| :--- | :--- | :--- | :--- |
| 双周期趋势强度门槛 | **缺失**（仅要求 `mtfAlignment` 顺势） | **新增双硬门槛：`tf1h.adx14 >= 20` 且 `tf4h.adx14 >= 20`** | 基线轮次两次 `1.25x` 放大全部落在四小时 `ADX = 13` 的伪强趋势顶上，导致零胜率、净拖累 `-4.96` 计价单位（见 `FP-01`） |
| 追涨偏离与同标的敞口 | `chaseExtensionAtr1h <= 1.8`、未限初始同标的敞口 | 收紧为 `-0.6 <= chaseExtensionAtr1h <= +1.5`、**`sameAssetExistingExposurePct < 8%`** 且 `breakoutState != into_adverse_sr` | 确保只在新鲜低位或健康回踩处放大，禁止高点二次重仓再放大 |
| 交易者样本量门槛 | `overall.rtCount >= 10` | 适度放宽至 **`overall.rtCount >= 3`**（同时要求 `overall.netProfitFactor >= 1.5` 且 `streak >= 0`） | 低频波段趋势大师在三十天窗口内往往只有三至八笔完整闭环交易，旧门槛 `>= 10` 会把最顶级的低频主浪大师彻底拒之门外 |
| 动量衰减反例护栏 | 未检查短周期动量方向 | 明确要求一小时动量不可为 `fading-vs-signal`，并保留非流动性资产与小样本子切片硬封顶 `100%` | 杜绝顶部动量背离信号拿到增仓授权 |

## 三、验证集多轮实测逆转

| 轮次 | 版本 | 全局 `1.25x` 放大次数 | 放大档胜率 | 放大档净超额贡献（计价单位） | 晋级闸门 `boost_net_contribution` |
| :--- | :--- | :---: | :---: | :---: | :---: |
| Round D1 | `v2.0.0` | 2 次 | `0.0%` | **`-4.96`** | FAIL |
| Round D2 | `v2.1.0` | 2 次 | **`100.0%`** | **`+4.88`** | **PASS** |
| Round D3 | `v2.2.0` | 2 次 | **`100.0%`** | **`+4.88`** | **PASS** |

- 仅凭双周期 `ADX >= 20`、新鲜敞口 `< 8%` 与低频大师样本门槛校准三项第一性原理修正，高确信放大档即实现从 **零胜率负贡献（`-4.96`）到百分百胜率正贡献（`+4.88`）** 的彻底翻转，并连续多轮稳健通过晋级闸门校验。

## 四、十路赛马终版融合演进（`v3.0.0-arena-fusion`）

- **结构升级**：优先级固定为 `70`，严格收紧轻度增仓（`1.25x`）门禁至全新零重叠开仓（同标的存量敞口严格低于百分之一、同方向低于百分之三十）、双周期强趋势（一小时与四小时趋势强度均达 `22` 及以上）、甜点偏离带（`-0.8` 至 `+1.8` 倍小时波幅）、非冲击波动与非低流动性资产，彻底封堵重叠加仓误放大。
- **验证窗口实测（轮次 `V3-ARENA-FUSION-VAL28D`，五倍均衡档）**：精准命中 `1` 笔稀缺甜点主浪并执行 `1.25x`，实现 **百分之百胜率**，贡献正向净超额 **`+5.68`** 计价单位（三倍跨杠杆同步贡献 **`+0.71`** 计价单位），详见 [十路赛马终版融合验证复盘](../experiments/decision-arena-10-summary.md)。
