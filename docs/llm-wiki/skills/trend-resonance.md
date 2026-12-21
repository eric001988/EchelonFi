---
doc_id: "skill-trend-resonance"
doc_type: "skill"
title: "Skill 档案：多周期顺势共振与主浪护航器（trend-resonance）"
version: "2.3.0"
status: "active"
updated_at: "2026-12-19T10:55:00.000Z"
generated_by: "human_and_ai"
source_refs:
  skill_id: "trend-resonance"
  pg_round_code: "P4-SKILL-D3-V220-VAL"
  dataset_split: "validation"
  assembler_version: "v2.3.0"
  tables: ["decision.prompt_skills", "echelonfi.v_model_decision_dataset"]
metrics_summary:
  priority: 70
  d2_marginal_alpha_usdc: 0.24
  d3_marginal_alpha_usdc: 1.07
tags: ["skills", "trend", "alpha-engine", "pyramid-escort", "anonymized"]
anonymized_verified: true
---

# Skill 档案：多周期顺势共振与主浪护航器（`trend-resonance`）

- **所属类别**：`trend`（正向趋势主浪护航引擎）
- **优先级与互斥**：优先级 `70`；互斥模板为 `chop-whipsaw-filter`、`martingale-knife-guard`
- **演进版本**：`v2.0.0` → `v2.1.0` → `v2.3.0`
- **返回目录**：[决策 Skill 知识档案目录](./README.md)

## 一、第一性原理与护航职责

在经过预筛选的优质交易者组合中，多周期共振（`strong_aligned` 与 `pullback_in_htf_trend`）叠加建设性交易意图（首次开仓 `initial_open`、盈利金字塔加仓 `winning_pyramid_add` 与平价分批建仓 `breakeven_scale_add`）是绝对超额收益的核心引擎。

由于语言模型在面对复杂风险特征时天然具有「宁可少赚、不敢重仓」的保守偏置，本模板的职责是在所有高危红牌（反马丁、黑天鹅、死水震荡、伪趋势顶）均已出清的前提下，为标准顺势主浪与丰厚浮盈垫金字塔加仓给出明确的正向置信度锚定，避免优质信号在最终融合中被风险偏好阈值误压至半仓或跳过。

## 二、触发条件与提示词演进（`v2.0.0` → `v2.3.0`）

| 演进维度 | 基线（`v2.0.0`） | 首次精修（`v2.1.0`） | 第四轮精修（`v2.3.0`） | 演进依据 |
| :--- | :--- | :--- | :--- | :--- |
| 触发边界 | `mtfAlignment ∈ {strong_aligned, pullback_in_htf_trend}` 且建设性意图 | 保持纯正交触发边界，由优先级更高的 `chop-whipsaw-filter` 抢先剥离伪强趋势顶 | 保持不变 | 职责清晰解耦，避免在顺势模板内堆叠复杂负向条件 |
| 置信度与风险校准 | 未明确 `EXPANSION` 波动与风险等级定位，模型常把顺势扩波误判为高风险 `risk_severity >= 4` | 明确指出健康追涨偏离（`-0.8` 至 `+1.8` 倍波幅）配四小时 `ADX >= 18` 时，给出 `follow_edge >= 0.72`、`trap_risk <= 0.18`、`risk_severity <= 2` 与 `75%-100%` 仓位，并阐明顺势 `EXPANSION` 波动是燃料而非风险 | **新增强趋势盈利金字塔专属护航条款**：当 `WINNING_PYRAMID_ADD` 已具备 `>= +3%` 浮盈垫且一小时与四小时 `ADX >= 30` 时，即便均线偏离度较高仍应果断跟单（`75%-100%`、`trap_risk <= 0.20`）；同时在反例中将 `>= +2.2` 波幅追高禁令明确限定于新鲜或平价开仓 | 解决第三轮复盘中两笔强趋势深浮盈金字塔加仓因旧反例措辞宽泛而被过度吓阻的问题 |

## 三、验证集多轮实测演进

| 轮次 | 版本 | 命中次数 | 平均倍数 | 盲跟净盈亏（计价单位） | 模型净盈亏（计价单位） | 边际超额收益（计价单位） |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| Round D1 | `v2.0.0` | 67 | `0.15x` | `-49.70` | `-25.63` | `+24.07`（注：含伪趋势顶混合大亏） |
| Round D2 | `v2.1.0` | 65 | `0.32x` | `+47.18` | `+47.41` | **`+0.24`**（纯顺势正盈利且跑赢盲跟） |
| Round D3 | `v2.2.0` | 68 | `0.34x` | `+49.67` | `+50.74` | **`+1.07`**（纯顺势持续扩大正向超额） |

- 伪强趋势顶被剥离后，`trend-resonance` 所护航样本的盲跟净收益由负转正，且模型净收益连续两轮跑赢纯顺势盲跟，真正做到「留其精华、去其糟粕」。

## 四、十路赛马终版融合演进（`v3.0.0-arena-fusion`）

- **结构升级**：优先级固定为 `60`，确立多空对称条件支撑阻力平反规则（顺大趋势宽带扩张突破视为延续燃料而非阻力天花板），并在单独命中时严格锁死标准盈亏比评分上限防止触发冻结融合公式的暗门误放大，保障顺势主浪稳定维持标准满配。
- **验证窗口实测（轮次 `V3-ARENA-FUSION-VAL28D`，五倍均衡档）**：命中 `118` 次，真实模型原始预期倍数稳定落在 `1.04–1.07`（零误溢放大、零过度跳过，部分信号终端呈半仓或四分之一仓系确定性组合硬封顶保护），详见 [十路赛马终版融合验证复盘](../experiments/decision-arena-10-summary.md)。
