---
doc_id: "skill-news-macro-shock"
doc_type: "skill"
title: "Skill 档案：宏观与行业突发事件风控器（news-macro-shock）"
version: "2.3.0"
status: "active"
updated_at: "2026-12-19T10:55:00.000Z"
generated_by: "human_and_ai"
source_refs:
  skill_id: "news-macro-shock"
  pg_round_code: "P4-SKILL-D3-V220-VAL"
  dataset_split: "validation"
  assembler_version: "v2.3.0"
  tables: ["decision.prompt_skills", "echelonfi.v_model_decision_dataset"]
metrics_summary:
  priority: 20
  false_trigger_eliminated: 17
tags: ["skills", "macro_news", "defensive-red-card", "anonymized"]
anonymized_verified: true
---

# Skill 档案：宏观与行业突发事件风控器（`news-macro-shock`）

- **所属类别**：`macro_news`（高危黑天鹅防守红牌）
- **优先级与互斥**：优先级 `20`；互斥模板为 `high-conviction-sizing`
- **演进版本**：`v2.0.0` → `v2.1.0` → 固化纳入 `v2.3.0` 候选全套
- **返回目录**：[决策 Skill 知识档案目录](./README.md)

## 一、第一性原理与风控职责

在宏观利率公布、交易所安全事件、稳定币脱锚、监管执法或全市场清算瀑布等真实高严重度冲击窗口内，盘口流动性骤降、双向插针剧烈，十五秒延迟跟单极易承受毁灭性滑点与扫损。本模板基于严格零前视且完全匿名化的结构化情报冲击等级，在真正高危窗口触发降权或跳过，同时避免被常规低噪新闻频繁误触。

## 二、触发条件与提示词演进（`v2.0.0` → `v2.3.0`）

| 演进维度 | 基线版本（`v2.0.0`） | 精修候选版本（`v2.3.0`） | 修订依据（验证集实证） |
| :--- | :--- | :--- | :--- |
| 触发条件 | 覆盖 `macroRiskLevel6h >= 3`、`assetOrSectorShock6h >= 3`、`newsVolumeZScore6h >= 2.5` **以及孤立的 `eventDirectionalBias = headwind`** | **移除孤立 `headwind` 触发分支**，严格收敛为三级及以上宏观/板块冲击或新闻爆发标准差大于等于 `2.5` | 基线验证期因孤立 `headwind` 误触十七笔信号，跳过十六笔全部盈利单、拦截零笔亏损单，净损失 `-14.43` 计价单位（见 `FN-03`） |
| 指令分级 | 统一按高危黑天鹅压制 | 区分三级以上逆风/双向冲击（`0%` 至 `25%`）与二级非灾难性顺势行情（温和减仓至 `50%`） | 避免把普通情绪波动渲染成系统性崩盘 |
| 顺势空单反例 | 仅笼统提及不阻断 | 明确顺势空头（`strong_aligned` 且 `tailwind` 且追涨偏离低于 `+2.0` 倍真实波幅）在利空清算潮中可保留 `50%` 至 `75%` 仓位 | 保留极端下行主浪中的顺势获利能力 |

## 三、验证集实测归因

- **基线轮次（`v2.0.0`）**：误触发十七次，跳过十六次，造成 `-14.43` 计价单位负超额收益，且覆盖的十六笔错杀单均为高质量顺势盈利单。
- **精修后（`v2.1.0` 至 `v2.3.0`）**：常规验证期低噪区间误触次数由十七次直接归零，彻底消除无谓错杀；同时保留对三级及以上真实系统性黑天鹅事件与二点五倍标准差突发舆情爆发的硬拦截护栏，保持「平时零干扰、危机必响应」的稀缺高信噪比特征。

## 四、十路赛马终版融合演进（`v3.0.0-arena-fusion`）

- **结构升级**：优先级固定为 `15`，仅在匿名媒体可用且严重度达三级及以上逆风或双向冲击、或做多遇平台黑客与稳定币脱锚尾部冲击时激活，并与顺势、降配及增仓模板严格互斥；同时通过动态全量标的词表零泄露安检门校验。
- **验证窗口实测（轮次 `V3-ARENA-FUSION-VAL28D`，五倍均衡档）**：常规低冲击验证窗口误触次数保持 `0`，在未来投毒反证测试中对历史已生效黑天鹅事件实现百分之百精准响应，详见 [十路赛马终版融合验证复盘](../experiments/decision-arena-10-summary.md)。
