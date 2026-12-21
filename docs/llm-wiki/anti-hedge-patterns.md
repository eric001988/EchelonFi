---
doc_id: "wiki-anti-hedge-patterns"
doc_type: "anti_cheat"
title: "反作弊、反对冲与反浮亏识别图谱"
version: "2.0.0"
status: "active"
updated_at: "2026-12-21T01:48:59.533Z"
generated_by: "wiki-compiler"
source_refs:
  ch_dataset_rows: 1331268
  tables: ["radar.trader_candidates", "echelonfi.hl_trader_position_snapshots", "echelonfi.hl_trader_fills", "echelonfi.hl_trader_funding_payments"]
tags: ["anti-cheat", "anti-hedge", "market-maker", "floating-loss", "koi-radar-v2"]
anonymized_verified: false
---

# 反作弊、反对冲与反浮亏识别图谱

本图谱基于 EchelonFi 本地数据中心真实链上数据与 Phase 1 协议实测沉淀，系统刻画导致跟单失效的四大伪收益模式、数学判定阈值与防误杀保护边界。返回 [总索引](./index.md) | 参见 [锦鲤风格分类谱系](./koi-taxonomy.md)。

## 本地候选池反作弊与切片实时统计（自动编译）

<!-- AUTO:BEGIN -->
> 自动编译快照时间：`2026-12-21T01:48:59.533Z`

- **本地交易者成交明细统计**：共 `1331268` 笔（覆盖 `1037` 个地址），其中负返佣成交（`fee < 0`）`8608` 笔（占比 `0.65%`），确认自身强平（`is_self_liquidation = 1`）`4073` 笔。
- **每日不可变候选池快照**：已沉淀 `3` 天，最新一日记录 `66569` 个候选地址。

| 三级漏斗回溯状态 (`backfill_status`) | 候选地址数 |
| :--- | ---: |
| `excluded_pre_filter` | 46171 |
| `discovered` | 19326 |
| `l2_pruned` | 1805 |
| `backfilled` | 1008 |
| `failed` | 51 |

| 反作弊判定状态 (`anti_cheat_status`) | 候选地址数 |
| :--- | ---: |
| `pending` | 68275 |
| `rejected_floating_loss` | 70 |
| `rejected_arb_hedge` | 6 |
| `rejected_mm` | 3 |
| `passed` | 3 |
| `rejected_lucky_sparse` | 2 |
| `rejected_inactive` | 1 |
| `rejected_price_coverage` | 1 |

| 账户抽象模式 (`account_abstraction`) | 快照条数 | 去重地址数 |
| :--- | ---: | ---: |
| `unifiedAccount` | 9627 | 2509 |
| `portfolioMargin` | 894 | 200 |
| `disabled` | 322 | 101 |
| `unknown` | 112 | 54 |
<!-- AUTO:END -->

## 一、检测器 A：对冲与资金费率套利（`rejected_arb_hedge`）

1. **A1 站内期现套利（现货多 + 永续空）**：
   - 计算非稳定币现货与永续空头同标的名义重合率 $R_{\text{spot-hedge}}$（空头名义 $\ge \$10{,}000$）；硬淘汰红线：$R_{\text{spot-hedge}} \ge 0.35$。
2. **A2 永续多空镜像 Delta-Neutral**：
   - 计算永续净敞口比率 $R_\Delta = |\sum \text{sgn}(q_i)|V_i|| / \sum |V_i|$；当持仓币种 $\ge 2$ 且总名义 $\ge \$50{,}000$，持续 $\ge 60\%$ 快照（或单快照且持仓 $\ge 4$ 仓）满足 $R_\Delta \le 0.25$ 时硬淘汰。
3. **A3 资金费率主导套利**：
   - 净资金费 $F_{\text{net}} > \$500$、资金费贡献占比 $S_{\text{fund}} = F_{\text{net}} / \max(|P_{\text{real}}| + |F_{\text{net}}|, 1) \ge 0.45$ 且 $P_{\text{real}} \le F_{\text{net}}$ 时硬淘汰；趋势空头顺带收少量资金费绝不误杀。
4. **A4 极低换手长期锁仓收费**：
   - $F_{\text{net}} > \$500$ 且完结轮次 `< 5` 且 30d 换手率 `< 2.0`。
5. **跨平台隐蔽对冲识别上限声明**：单边公开链上数据无法 100% 确证外部交易所对冲，采用 4 项间接行为侧面指纹（长期单一方向持仓 `>7d`、深浮亏不减仓反频充保证金、交易毛利近零靠正资金费、高比例被动挂单或固定周期 TWAP）进行软降权与预警。

## 二、检测器 B：做市商与高频刷量（`rejected_mm`）

| 规则 | 核心数学指标与硬淘汰阈值 | 防误杀优秀波段大师设计 |
| :--- | :--- | :--- |
| **B1 负返佣指纹** | `fee < 0` 成交占比 $R_{\text{rebate}} \ge 0.25$ | 普通波段交易者无做市负返佣等级，误杀率接近零 |
| **B2 高频挂单做市** | $R_{\text{maker,ntl}} \ge 0.78$ **AND** `opsPerDay >= 10` | 低频限价建仓大户（`opsPerDay < 10`）100% 放行 |
| **B3 高频与截断上限** | 5s 聚合 `opsPerDay > 35` **OR** 30d 触及 10k 截断 | 消除跟单监控延迟与滑点击穿 Alpha 的高频策略 |
| **B4 极短持仓剥头皮** | 完结轮次中位持仓时长 $T_{\text{med}} < 5\text{ min}$ | 黄金波段持仓在数十分钟至数日，不误杀波段交易者 |
| **B5 动态单轮毛利底线** | $\bar{g}_{\text{ntl}} < 1.25 \times \overline{C}_{\text{base}}$ **AND** $\bar{g}_{\text{eq}} < 1.25 \times \overline{C}_{\text{base}}$ | 按账户实际币种摩擦自适应计算（主流 `BTC/ETH` 底线远低于高滑点山寨与 HIP-3），不再一刀切误杀 |
| **B6 全市场报价矩阵** | 定时快照 `open_positions_count >= 20` **AND** $R_{\text{maker,ntl}} \ge 0.50$ | 精准识别多币种做市库存矩阵 |

## 三、检测器 C：藏浮亏伪高胜率与马丁炸弹（`rejected_floating_loss`）

1. **Unified Account 零双算与双层防稀释护栏（C1）**：
   - **普通独立账户**：`effective_account_value = account_value`（绝不允许把闲置 Spot USDC 加入分母稀释永续浮亏！）；
   - **Unified / Portfolio Margin 账户**：由于持仓时 `spotUSDC.hold === clearinghouseState.marginSummary.accountValue`，必须扣除 `hold` 防双算：`effective_account_value = account_value + max(0, spot_usdc_usd - spot_usdc_hold_usd)`；
   - **三道硬红线**：① 账户级浮亏率 `<= -15%`；② 永续保证金级浮亏率 `total_unrealized_pnl / max(account_value, total_margin_used, 1) <= -25%`（且浮亏额 `>= $5,000`）或单仓逆向价格偏离 `<= -12%`；③ 伪高胜率剪刀差（胜率 `>= 85%` 且未实现浮亏 `>= 40%` 已实现毛利）。
2. **零前视分段 Fill-Implied MtM 回撤（C2）**：无历史快照时段按仓位变更事件切分子区间，严禁扫描入场所在 K 线，严禁用终态均价倒算前半段；标准化 3x 等效 $\text{MDD}_{\text{MtM}} > 30\%$ 或单轮 MAE 中位数 `> 8%` 硬淘汰。
3. **马丁格尔逆势加仓（C3）**：账户级马丁加仓占比 `>= 45%`（`totalAdds >= 4`）或深跌倍投轮次占比 `>= 20%` 硬淘汰；轻中度逆势加仓采取软扣分，并交由决策层 `martingale-knife-guard` Skill 单笔精准拦截。
4. **自身强平红线（C4）**：90d 内 `is_self_liquidation = 1`（严格验证 `lower(liquidation.liquidatedUser) == trader_address`，绝不误杀挂单吃爆仓单的对手方！）或账本 `delta_type = 'liquidation'` 次数 `>= 1` 直接淘汰。

## 四、检测器 D：单笔暴击运气号与样本稀疏（`rejected_lucky_sparse` / `rejected_inactive`）

- 最低完结闭环轮次与活跃天数门槛（42d `< 8` 轮或活跃 `< 5` 天淘汰）；
- 单笔盈利集中度 $S_{\text{top1}}$ 限制及 `ExTop1NetPnl > 0` 检验（防单笔赌命掩盖持续亏损）；
- 近 7 天活跃硬门槛与有效资金体量门槛（`$10,000`）；
- 严防冷启动幸存者偏差：通过 `radar.candidate_pool_daily_snapshots` 每日不可变记录候选池演进。

## 人工与 AI 洞见评注

- 实盘 L1 公开成交流漏斗已取消 `taker_ratio >= 0.20` 一刀切硬卡，改由 `active_minutes_24h` + `distinct_coins_24h` 联合过滤高频做市，避免误杀习惯分批扫簿或被动限价建仓的低频波段大户。
