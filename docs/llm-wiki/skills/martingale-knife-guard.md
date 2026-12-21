---
doc_id: "skill-martingale-knife-guard"
doc_type: "skill"
title: "Skill 档案：马丁摊平与逆势接飞刀拦截器（martingale-knife-guard）"
version: "2.3.0"
status: "active"
updated_at: "2026-12-19T10:55:00.000Z"
generated_by: "human_and_ai"
source_refs:
  skill_id: "martingale-knife-guard"
  pg_round_code: "P4-SKILL-D3-V220-VAL"
  dataset_split: "validation"
  assembler_version: "v2.3.0"
  tables: ["decision.prompt_skills", "echelonfi.v_model_decision_dataset"]
metrics_summary:
  priority: 10
  vw_tnr_contribution: "core_blowup_guard"
tags: ["skills", "anti_martingale", "defensive-red-card", "anonymized"]
anonymized_verified: true
---

# Skill 档案：马丁摊平与逆势接飞刀拦截器（`martingale-knife-guard`）

- **所属类别**：`anti_martingale`（最高优先级防守红牌）
- **优先级与互斥**：优先级 `10`（全库最高）；互斥模板为 `high-conviction-sizing`、`trend-resonance`
- **演进版本**：`v2.0.0` → `v2.1.0` → 固化纳入 `v2.3.0` 候选全套
- **返回目录**：[决策 Skill 知识档案目录](./README.md)

## 一、第一性原理与风控职责

高净值交易者在永续合约中经常具备远超普通跟单者的保证金缓冲深度，能够在浮亏状态下逆势分批摊平扛单等待反弹。然而跟单侧带有固定八个百分点的单笔硬止损与十五秒成交延迟，任何深水马丁摊平对跟单者而言都是极度非对称的「小概率暴雷归零」结构。

本模板作为全库第一顺位防守红牌，核心使命是无条件拦截真实水下加仓摊平与高波幅逆势凌空接飞刀，绝不因交易者历史胜率高而网开一面。

## 二、触发条件与提示词演进（`v2.0.0` → `v2.3.0`）

| 演进维度 | 基线版本（`v2.0.0`） | 精修候选版本（`v2.3.0`） | 修订依据（验证集实证） |
| :--- | :--- | :--- | :--- |
| 水下加仓门槛 | `pyramidAddCount >= 2` 且 `unrealizedPnlAtSignalPct < 0` | `pyramidAddCount >= 2` 且 `unrealizedPnlAtSignalPct <= -0.015` | 基线将平价建仓期 `-0.01%` 至 `-0.8%` 的正常微滑点误判为马丁摊平（见 [基线错杀案例](../cases/d1-baseline-attribution-cases.md) `FN-05`），放宽至 `-1.5%` 后完全消除平价建仓误杀 |
| 逆势接飞刀分支 | `chaseExtensionAtr1h <= -2.2` 且 `counter_htf_trend` | 追加 `breakoutState != near_favorable_sr` 豁免条件 | 豁免七日关键支撑或阻力位上的首次轻仓试探，仅拦截凌空接飞刀 |
| 指令语境与反例 | 宽泛警告一切亏损加仓 | 显式区分 `LOSING_MARTINGALE_ADD`（`<= -2.0%` 或扩容 `>= 1.5x` 必给高陷阱风险并跳过）与建仓期微滑点补单 | 保证模型对真深亏摊平零妥协（平均倍数稳定为 `0.00x`） |

## 三、验证集实测归因与纪律坚守

- **拦截执行力**：在验证期连续多轮真实模型实战中，命中该模板的全部二十三笔深水摊平信号均被精准压制为 `0.00x`（平均陷阱概率大于 `0.94`，平均风险等级大于 `4.6/5`），实现零漏拦。
- **反生存者偏差说明**：验证期靶场中存在一例连续八层浮亏超七个百分点后侥幸反弹盈利的深水马丁样本，导致本模板单看静态边际超额收益呈现账面负值，但该样本同时砸出超二十三个百分点的组合最大回撤。若为迎合单次侥幸反弹而放松反马丁红线，样本外必然遭遇爆仓级尾部风险；因此本模板的拦截红线在全流程中坚决不动摇。
- **下游协同印证**：多路独立交易者筛选研究均独立证伪了该扛单样本属于反弹幻觉高危账户并予以剔除，与本模板在决策层的硬拦截高度一致。

## 四、十路赛马终版融合演进（`v3.0.0-arena-fusion`）

- **结构升级**：优先级固定为 `10`（最高防守红牌），与 `portfolio-concentration-guard`、`trend-resonance`、`high-conviction-sizing` 严格互斥；以 `unrealizedPnlAtSignalPct <= -1.0%` 精准界定真实浮亏马丁红线，豁免浅浮亏与盈利金字塔加仓，同时保留逆大周期趋势空中接飞刀拦截。
- **验证窗口实测（轮次 `V3-ARENA-FUSION-VAL28D`，五倍均衡档）**：命中 `47` 次，平均倍数 `0.00x`，拦截亏损单净贡献边际超额 **`+54.89`** 计价单位，详见 [十路赛马终版融合验证复盘](../experiments/decision-arena-10-summary.md)。
