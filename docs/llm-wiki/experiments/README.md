---
doc_id: "wiki-experiments-readme"
doc_type: "experiment"
title: "多轮研究实验复盘目录（匿名规范）"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  ch_dataset_rows: 1712
  tables: ["research.experiment_rounds", "echelonfi.v_model_decision_dataset"]
tags: ["experiments", "walk-forward", "oos", "anonymized"]
anonymized_verified: true
---

# 多轮研究实验复盘目录

本目录与研究实验治理表一一对应，记录每一轮样本外筛选检验、决策 Skill 调优实验以及最终封存盲测验收的量化对比与防泄露审计结论。返回 [总索引](../index.md)。

## 本地研究实验与数据集实时摘要（自动编译）

<!-- AUTO:BEGIN -->
- 当前登记实验轮次总数：7
- 离线模型决策样本行数：1712

| 数据集切分 | 运行状态 | 轮次数 |
| :--- | :--- | ---: |
| `sealed_holdout` | `completed` | 2 |
| `validation` | `completed` | 5 |
<!-- AUTO:END -->

## 三段铁板隔离与防过拟合纪律

1. **三段固定时序切分**：严格划分为发现期（四十二天）、验证期（二十八天）与封存盲测期（二十天）；后两段合计四十八天完整享有三周期已收盘行情覆盖，发现期在无十五分钟线区间平滑降级。
2. **封存盲测一次性物理锁**：同一实验类型与同一盲测时间窗口在标记已消耗后，由数据库局部唯一索引物理阻断二次重复运行，杜绝反复偷看盲测集调参。
3. **融合超参冻结纪律**：多轮调优期间冻结核心仓位融合权重与六档切点，每轮只做单变量 Skill 规则或指令块修订，并强制同窗配对对比全摩擦盲跟基线。
4. **未来扰动不变性审计门禁**：每轮正式运行前随机抽检决策时点并篡改未来行情与情报数据，确认特征快照与匿名输入哈希逐字节完全一致后方可放行。

## 人工与 AI 洞见评注

- 所有实验复盘页必须保持匿名化脱敏，仅呈现相对收益率、回撤降幅、盈亏比、错杀率与漏拦率等结构化指标，不记录具体日期与真实标的名称。
- 已沉淀核心匿名实验复盘档案：
  1. [锦鲤雷达筛选规则样本外滚动检验](./koi-radar-walkforward.md)
  2. [锦鲤采集漏斗与筛选器十路赛马横评与终版融合复盘](./koi-arena-10-summary.md)
  3. [快速决策助手十路赛马终版融合（v3.0.0-arena-fusion）与执行层滑点护栏验证复盘](./decision-arena-10-summary.md)
  4. [五人独立终审评审团总裁决与封存盲测归因复盘（v3.0.0-arena-fusion）](./final-panel-review-v3.md)
