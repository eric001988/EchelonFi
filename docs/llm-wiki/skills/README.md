---
doc_id: "wiki-skills-readme"
doc_type: "skill"
title: "决策 Skill 知识档案目录（匿名规范）"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  tables: ["decision.prompt_skills"]
tags: ["skills", "decision-v2", "prompt-assembler", "anonymized"]
anonymized_verified: true
---

# 决策 Skill 知识档案目录

本目录沉淀决策机器人版本二的全部正交决策 Skill 档案、确定性触发边界、互斥冲突规则与验证集增量 Alpha 复盘。返回 [总索引](../index.md)。

## Skill 注册库实时摘要（自动编译）

<!-- AUTO:BEGIN -->
- 当前注册库总模板版本数：44

| 生命周期状态 | 版本数 |
| :--- | ---: |
| `active` | 8 |
| `validation` | 36 |

| 策略类别 | 版本数 |
| :--- | ---: |
| `portfolio_risk` | 6 |
| `koi_state` | 6 |
| `crowding` | 6 |
| `regime_filter` | 6 |
| `sizing` | 5 |
| `trend` | 5 |
| `anti_martingale` | 5 |
| `macro_news` | 5 |
<!-- AUTO:END -->

## 核心正交 Skill 规划矩阵

| 序号 | Skill 标识 | 所属类别 | 核心决策职责与保护目标 |
| :---: | :--- | :--- | :--- |
| 1 | `martingale-knife-guard` | `anti_martingale` | 拦截逆势摊平加仓与极端单边接飞刀风险 |
| 2 | `news-macro-shock` | `macro_news` | 识别高严重度匿名宏观或系统性冲击窗口，抑制盲目逆风追单 |
| 3 | `portfolio-concentration-guard` | `portfolio_risk` | 控制组合级同向敞口撞车与日内回撤熔断余量 |
| 4 | `chop-whipsaw-filter` | `regime_filter` | 过滤低趋势强度震荡市的假突破反复止损 |
| 5 | `funding-crowded-squeeze` | `crowding` | 评估高分位拥挤资金费率与反向挤仓风险 |
| 6 | `koi-cold-streak-brake` | `koi_state` | 当交易者处于连亏冷手期或偏离擅长风格时及时降权刹车 |
| 7 | `trend-resonance` | `trend` | 确认多周期顺势共振与相对基准强弱优势，护航主浪信号 |
| 8 | `high-conviction-sizing` | `sizing` | 在多重硬护栏满足时评估顺势轻度增仓倍数（最高 `1.25x`） |

## 匿名化与版本治理红线

- 单个 Skill 档案页正文严禁包含任何钱包地址、真实合约代码、绝对价格、具体年份、英文月份或新闻链接。
- 任意同一标识在数据库中最多只允许存在一个活跃版本，每次路由命中上限为三个正交 Skill，超出按优先级升序截断并自动消解互斥项。
- 决策动作枚举全链路严格锁定为跟单、减仓与跳过三档，高确信放大仅通过仓位倍数大于一倍并附带高确信依据表达。

## 人工与 AI 洞见评注

- 经过验证期多轮真实决策模型实战打磨（`v2.0.0` 基线至 `v2.3.0` 候选）以及十路独立策略流派横向赛马终版融合（`v3.0.0-arena-fusion`，每次最多命中两个互斥核心模板、精炼至 `561–760` 词元、三档全绿通过晋级闸门，详见 [十路赛马终版融合验证复盘](../experiments/decision-arena-10-summary.md)），八套核心正交 Skill 均已沉淀独立匿名档案页：
  1. [martingale-knife-guard（马丁摊平与逆势接飞刀拦截器）](./martingale-knife-guard.md)
  2. [news-macro-shock（宏观与行业突发事件风控器）](./news-macro-shock.md)
  3. [portfolio-concentration-guard（组合级同向防撞车与熔断保护器）](./portfolio-concentration-guard.md)
  4. [chop-whipsaw-filter（低趋势强度死水震荡与伪趋势顶过滤器）](./chop-whipsaw-filter.md)
  5. [funding-crowded-squeeze（资金费拥挤与高波幅过热追单评估器）](./funding-crowded-squeeze.md)
  6. [koi-cold-streak-brake（锦鲤状态失调与真实失血刹车器）](./koi-cold-streak-brake.md)
  7. [trend-resonance（多周期顺势共振与主浪护航器）](./trend-resonance.md)
  8. [high-conviction-sizing（高确信双周期强趋势增仓评估器）](./high-conviction-sizing.md)
