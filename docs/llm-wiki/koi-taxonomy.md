---
doc_id: "wiki-koi-taxonomy"
doc_type: "koi_profile"
title: "锦鲤风格分类谱系与可跟单评分规范"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  tables: ["radar.trader_candidates", "radar.filter_rulesets", "radar.whales"]
tags: ["koi-taxonomy", "style-tag", "copyability", "pit-safe"]
anonymized_verified: false
---

# 锦鲤风格分类谱系与可跟单评分规范

本页定义 EchelonFi 锦鲤雷达 V2 与决策机器人 V2 100% 对齐的 6 类确定性风格谱系（`style_tag`）、双口径净可跟单期望值与 S/A/B 分层标准。返回 [总索引](./index.md) | 参见 [反作弊识别图谱](./anti-hedge-patterns.md)。

## 锦鲤候选池与规则集实时状态（自动编译）

<!-- AUTO:BEGIN -->
> 自动编译快照时间：`2026-12-21T01:48:59.533Z`

- **版本化规则集数（`radar.filter_rulesets`）**：`4`
- **历史排行榜对照基线（`radar.whales`）**：`71` 条（零破坏完整保留）
- **每日不可变候选快照天次**：`3` 天（最新快照 `66569` 人）

| 当前静态风格标签分布 (`style_tag`，仅供实盘展示) | 地址数 |
| :--- | ---: |
| `unclassified` | 68275 |
| `unknown` | 31 |
| `multi_asset_rotator` | 26 |
| `single_asset_specialist` | 18 |
| `mean_reversion_swing` | 6 |
| `trend_swing` | 5 |
<!-- AUTO:END -->

## 一、6 枚举确定性风格谱系（严格 PIT 可重算）

严禁使用随机 K-Means（防止样本池变动引入前视泄露）；任意历史时刻 `asOfMs` 仅基于 `closeTimeMs < asOfMs` 的完结轮次与 `close_time_ms <= openTimeMs` 的已收盘 1h/4h K 线，按确定性优先树输出 `styleTagPit`：

| 优先级 | `style_tag` 枚举 | 确定性判定条件 | 下游决策 V2 战术联动 |
| :---: | :--- | :--- | :--- |
| 0 | `unknown` | 完结轮次 `< 5` 或本地 K 线匹配率 `< 50%` | 样本不足，禁止激活高确信 `1.25x` 放大 |
| 1 | `single_asset_specialist` | 币种集中度 $\text{HHI} \ge 0.72$ **OR** 主币占比 $w_{\text{top1}} \ge 0.85$ | 熟悉单一主力标的盘感；跨去非主币开仓时显著降权 |
| 2 | `breakout_momentum` | 突破开仓占比 $R_{\text{brk}} \ge 0.45$ **AND** 顺势占比 $R_{\text{trend}} \ge 0.55$ | 突破追动量型；低 ADX 震荡市强联动 `chop-whipsaw-filter` |
| 3 | `trend_swing` | 顺势占比 $R_{\text{trend}} \ge 0.60$ **AND** 中位持仓 $T_{\text{med}} \ge 120\text{ min}$ | 顺势主浪波段型；多周期共振时为 `trend-resonance` 最佳搭档 |
| 4 | `mean_reversion_swing` | 反转占比 $R_{\text{rev}} \ge 0.45$ **AND** $R_{\text{trend}} < 0.50$ | 左侧反转抄底摸顶型；极端单边势强联动 `martingale-knife-guard` |
| 5 | `multi_asset_rotator` | 交易币种数 $K_{\text{coin}} \ge 5$ **AND** $\text{HHI} \le 0.35$ | 多币热点轮动型；重点联动 `portfolio-concentration-guard` 防撞车 |
| 6 | `trend_swing` / `unknown` 兜底 | $R_{\text{trend}} \ge 0.50$ 归 `trend_swing`，否则 `unknown` | 全特征空间完备覆盖，无未定义分支 |

## 二、双口径净可跟单期望与五维评分

1. **四层真实摩擦模型**：交易所吃单费（主永续 `9.0 bps` 双向 / HIP-3 `18.0 bps` 双向）+ 分档流动性滑点（Tier 1 `BTC/ETH/SOL` `5 bps` → Tier 4 HIP-3 `40 bps`）+ 零前视 `15s/30s` 波动率延迟漂移 + 真实方向性资金费。
2. **双口径并行落盘**：
   - **`raw` 口径**：不含平台 Builder Fee，反映策略客观可跟单边际；
   - **`all-in` 口径**：含平台 Builder Fee（默认 `5 bps/边`，双向 `10 bps`），与决策 V2 回测 100% 统一口径，作为 A/S 级白名单硬准入标准。
3. **五维复合评分（0–100）**：净可跟单期望与延迟韧性（35%）+ 含浮亏风险调整质量（25%）+ 收益一致性与抗运气度（15%）+ 执行友好度与本地 K 线覆盖率（15%）+ 近期状态稳健度（10%）。
4. **分级硬门槛**：S 级（`>= 78` 且 `all-in 15s >= 12 bps`、`MDD_MtM <= 15%`）、A 级（`62..77.99` 且 `all-in 15s >= 3 bps`、`MDD_MtM <= 22%`）、B 级观察池（`45..61.99` 且 `raw 15s > 0`）、其余淘汰。

## 人工与 AI 洞见评注

- 回测与 Walk-Forward 评估中绝对禁止读取 PG 静态 `style_tag` 或当前白名单等级，必须在每个样本窗口截断点独立重算，杜绝未来信息渗透。
- **Phase 4 Walk-Forward 实证补充（详见 [锦鲤雷达 V2 多轮推敲复盘](./experiments/koi-radar-walkforward.md)）**：
  1. **防暴冲新号与高频磨损红线**：在真实全摩擦（吃单 + 平台服务费 + 分档滑点 + 15s 延迟）下，日均操作超过 12 次的中高频账户与观察跨度不足 14~18 天的短期暴冲新号在样本外显著负期望，需由最小观察跨度护栏与可跟单频次上限双闸拦截；
  2. **低频大波段与趋势肥尾保护**：中位持仓超过 24 小时的 `trend_swing` 与高盈亏比 `multi_asset_rotator` 往往呈现低胜率肥尾分布与 7~12 天耐心等待期，需在严守零自强平、低马丁、剔除最大盈利单后仍严格含费净盈利的前提下给予短窗轮次、休眠天数与 Top1 集中度的结构化自适应，避免被一刀切误杀；
  3. **五维评分校准**：期望维度应采用真实永续全摩擦可达区间（45/38 bps 饱和）及纯延迟留存率（`all30 / all15`），避免对山寨与 HIP-3 标的施加双重固定摩擦惩罚，并同步结合跟单 8% 止损视角评估风险调整收益与盈亏比。
