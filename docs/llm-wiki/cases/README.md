---
doc_id: "wiki-cases-readme"
doc_type: "case_study"
title: "错杀（FN）与漏拦（FP）匿名案例库"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  ch_dataset_rows: 1712
  tables: ["echelonfi.v_model_decision_dataset"]
tags: ["cases", "error-attribution", "fn-fp", "anonymized"]
anonymized_verified: true
---

# 错杀（FN）与漏拦（FP）匿名案例库

本目录用于从离线事后归因视图中自动抽取高影响错杀（漏掉大赢家）与漏拦（误跟大亏损陷阱）匿名卡片，为下一轮 Skill 规则迭代提供客观反例证据。返回 [总索引](../index.md)。

## 事后归因分布实时摘要（自动编译）

<!-- AUTO:BEGIN -->
- 当前归因样本总数：1712

| 归因标签 | 样本数 | 占比 |
| :--- | ---: | ---: |
| `pending` | 929 | 54.3% |
| `false_negative_missed_winner` | 330 | 19.3% |
| `good_skip` | 260 | 15.2% |
| `good_follow` | 100 | 5.8% |
| `false_positive_missed_trap` | 54 | 3.2% |
| `neutral` | 33 | 1.9% |
| `good_boost` | 6 | 0.4% |
<!-- AUTO:END -->

## 八类确定性事后归因标签体系

- **正向贡献类**：`true_positive_follow`（正确跟单盈利）、`size_boost_win`（高确信放大并盈利）、`true_negative_block`（成功拦截大亏陷阱）、`size_cut_saved`（主动减仓减少亏损）。
- **负向待改进类**：`false_negative_missed_winner`（误拦截高盈利主浪）、`size_cut_missed`（过度减仓少赚）、`false_positive_bad_follow`（漏拦高亏信号）、`size_boost_loss`（错误放大导致额外亏损）。
- **中性与待定类**：`neutral`（收益接近零或未达显著阈值）、`pending`（尚未满归因观察窗口或尚未平仓）。

## 匿名卡片硬性脱敏规范

- 每张案例卡片仅保留脱敏编号、资产大类、交易行为意图枚举、多周期相对趋势特征、匿名情绪严重度与事后相对收益率。
- 严禁出现真实交易者地址、具体合约符号、绝对成交价、绝对日期、四位年份、英文月份或新闻原文片段。

## 人工与 AI 洞见评注

- 已沉淀多轮验证期真实决策模型逐笔归因匿名案例集，完整覆盖基线错杀/漏拦根因与精修攻防逆转对照：
  - [基线轮次典型错杀与漏拦匿名归因案例集（Round D1）](./d1-baseline-attribution-cases.md)
  - [多轮精修攻防逆转与关键 Skill 生效匿名案例集（Round D2–D4）](./d2-d4-refinement-cases.md)
