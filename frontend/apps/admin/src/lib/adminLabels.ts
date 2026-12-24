// 管理后台自然中文词典与可视化参数表单 Schema（面向业务管理者，避免直接暴露英文 key 与裸 JSON）。

const RADAR_REASON_MAP: Record<string, string> = {
  inactive_below_20_trades_7d: "近 7 天交易不足 20 笔（不活跃）",
  l2_inactive_low_days_or_vlm: "近 14 天活跃天数或成交额过低",
  blind_sim_not_consistently_profitable: "盲跟模拟收益未持续为正",
  account_value_below_min: "账户权益低于最低门槛",
  l2_mm_high_maker_ratio: "挂单占比过高（疑似做市商）",
  spot_perp_or_delta_neutral_hedge: "疑似现货/合约对冲或中性套利",
  funding_fee_dominated_arbitrage: "收益主要靠吃资金费（非趋势交易）",
  closed_trades_below_min: "已平仓交易笔数不足",
  l2_equity_below_min: "初筛账户权益低于门槛",
  l2_volume_below_min: "初筛成交额低于门槛",
  l2_mediocre_zero_edge_noise: "无明显盈亏优势（普通混子）",
  l2_mm_negative_fee_rebate: "享有负费率返佣（疑似机构做市）",
  high_martingale_add_ratio: "高频马丁扛单加仓（爆仓风险高）",
  deep_floating_loss: "当前存在深度浮亏扛单",
  notional_90d_below_min: "近 90 天名义成交额不足",
  market_maker_rebate_fingerprint: "疑似做市商返佣账户",
  wash_trading_rapid_flip: "疑似刷量高频反手对倒",
  demoted_blind_sim_degraded: "近期盲跟模拟表现退化（已降级）",
};

const DISCOVERY_SOURCE_MAP: Record<string, string> = {
  hl_leaderboard: "Hyperliquid 官方榜单",
  trades_slice_funnel: "全网大额成交实时捕获",
  hl_vaults: "Hyperliquid 官方金库",
  manual: "人工导入地址",
  leaderboard: "官方榜单",
  fills_crawl: "成交采集发现",
};

const BACKFILL_STATUS_MAP: Record<string, string> = {
  discovered: "待初筛",
  l2_pruned: "初筛淘汰",
  l2_passed: "初筛通过（待回补）",
  backfilled: "已回补",
};

const ANTI_CHEAT_STATUS_MAP: Record<string, string> = {
  passed: "校验通过",
  pending: "待评估",
  rejected: "已淘汰",
  rejected_inactive: "不活跃淘汰",
  rejected_mm: "疑似做市商",
  rejected_arb_hedge: "套利/对冲淘汰",
  rejected_floating_loss: "深度浮亏淘汰",
  rejected_lucky_sparse: "样本过少淘汰",
  rejected_mediocre_noise: "无优势淘汰",
};

const STAGE_LABEL_MAP: Record<string, string> = {
  backfilled: "深度评审",
  l2_pruned: "初筛阶段",
  l2: "初筛",
  L2: "初筛",
  L3: "反作弊",
  L4: "模拟回测",
};

const POOL_EVENT_TYPE_MAP: Record<string, string> = {
  entered: "新入选",
  promoted: "新晋入选",
  reinstated: "重新入选",
  demoted: "表现退化降级",
  eliminated: "移出名单",
  direction_changed: "跟单方向切换",
};

const WHALE_STATUS_MAP: Record<string, string> = {
  whitelisted: "在榜观察",
  active: "在榜活跃",
  candidate: "候选待评",
  demoted: "已降级",
  eliminated: "已淘汰",
};

const FOLLOW_DIRECTION_MAP: Record<string, string> = {
  forward: "正向跟单（锦鲤）",
  reverse: "反向跟单（明灯）",
  none: "无方向",
};

const RULESET_NAME_MAP: Record<string, string> = {
  default_radar_ruleset: "默认锦鲤雷达筛选规则",
};

const RULESET_WEIGHT_MAP: Record<string, string> = {
  win_rate: "历史胜率权重",
  profit_factor: "盈亏比权重",
  drawdown: "最大回撤控制权重",
  retention: "收益留存稳定性权重",
  expectancy: "单笔期望收益权重",
};

const SERVICE_NAME_MAP: Record<string, string> = {
  gateway: "统一网关服务",
  postgres: "主业务数据库",
  valkey: "实时缓存与心跳",
  clickhouse: "行情分析数据库",
  nats: "内部消息总线",
  "account-vault": "账户与密钥金库",
  "copy-engine": "智能跟单引擎",
  "radar-worker": "锦鲤雷达评估",
  "whale-ingest": "巨鲸成交监听",
  "outbox-relay": "可靠消息投递",
  "trade-collector": "行情与交易采集",
  "decision-worker": "AI 决策助手",
  "intel-scraper": "市场情报抓取",
  "audit-logger": "审计日志落盘",
  "backtest-service": "历史回测服务",
  "ai-research-service": "AI 研究中心",
  "worker-bundle": "后台任务集合",
  "research-bundle": "研究服务集合",
};

const INFRA_SERVICES = new Set(["gateway", "postgres", "valkey", "clickhouse", "nats"]);

const TASK_STATE_MAP: Record<string, string> = {
  running: "运行中",
  idle: "空闲等待",
  backoff: "限流退避中",
  throttled: "限流退避中",
  degraded: "异常降级",
  error: "执行出错",
  failed: "执行失败",
  completed: "已完成",
  pending: "排队中",
  queued: "排队中",
  ok: "正常",
  healthy: "健康",
};

const SYNC_TASK_TYPE_MAP: Record<string, string> = {
  hl_candles: "合约 K 线行情",
  hl_funding: "全网资金费率",
  hl_position_snapshots: "交易者持仓快照",
  hl_trader_fills: "交易者历史成交",
  hl_trader_funding: "交易者资金费收支",
  hl_trader_ledger: "交易者账本流水",
  hl_trades_slice: "全量成交切片",
  whale_signal_ingest: "巨鲸成交信号监听",
};

const NATS_STREAM_MAP: Record<string, string> = {
  EXEC_FAST: "极速跟单通道",
  CMD_WORK: "后台任务指令通道",
  EVT_DOMAIN: "业务事件广播通道",
  AUDIT_LOG: "安全审计日志通道",
  DLQ_EVENTS: "异常死信回收通道",
};

const CLICKHOUSE_TABLE_MAP: Record<string, string> = {
  trader_fills: "交易者历史成交明细",
  market_trades_slice: "全网成交切片",
  candles: "合约 K 线行情",
  trader_ledger_updates: "交易者资金账本流水",
  trader_funding_payments: "交易者资金费收支",
  funding_rates: "全网资金费率历史",
  trader_position_snapshots: "交易者持仓快照",
  intel_asset_category_events: "市场情报分类事件",
  intel_macro_indices: "宏观情绪指数",
  user_operation_logs: "用户操作审计日志",
  goose_db_version: "数据库结构变更记录",
};

const INTEL_SOURCE_NAME_MAP: Record<string, string> = {
  alternative_fng: "恐惧贪婪指数",
  binance_cms: "币安官方公告",
  blockworks_rss: "Blockworks 资讯",
  coindesk_rss: "CoinDesk 资讯",
  cointelegraph_rss: "Cointelegraph 资讯",
  decrypt_rss: "Decrypt 资讯",
  dlnews_rss: "DL News 资讯",
  odaily_rss: "星球日报快讯",
  panews_rss: "PANews 快讯",
  theblock_rss: "The Block 资讯",
  wublock_rss: "吴说区块链快讯",
};

const INTEL_SOURCE_CATEGORY_MAP: Record<string, string> = {
  macro_index: "宏观情绪指数",
  exchange_announcement: "交易所公告",
  global_media: "海外行业媒体",
  zh_flash: "中文快讯媒体",
  general: "综合资讯",
};

const INTEL_CATEGORY_MAP: Record<string, string> = {
  etf_or_institutional_flow: "ETF 与机构资金流",
  exchange_or_protocol_hack: "交易所或协议被盗",
  liquidation_cascade: "连环爆仓清算",
  macro_rate_cpi: "宏观利率与通胀",
  market_structure_other: "其他市场结构变化",
  none: "无重大风险事件",
  regulatory_enforcement: "监管政策与执法",
  stablecoin_depeg: "稳定币脱锚风险",
};

const IMPACT_SCOPE_MAP: Record<string, string> = {
  market_wide: "影响全市场",
  major_only: "仅影响主流币种",
  single_asset_isolated: "仅影响单个币种",
};

const LANGUAGE_MAP: Record<string, string> = {
  zh: "中文",
  en: "英文",
};

const OPERATOR_NAME_MAP: Record<string, string> = {
  migration_seed: "系统初始预置",
  system: "系统自动",
  admin: "管理员",
};

const CANDLE_UNIT_MAP: Record<string, string> = {
  pair: "组",
};

export function formatRadarReason(code: string): string {
  const key = code.trim();
  if (!key) return "—";
  return RADAR_REASON_MAP[key] ?? key;
}

export function formatDiscoverySource(code: string): string {
  const key = code.trim();
  if (!key) return "未知来源";
  return DISCOVERY_SOURCE_MAP[key] ?? key;
}

export function formatBackfillStatus(code: string): string {
  const key = code.trim();
  if (!key) return "—";
  return BACKFILL_STATUS_MAP[key] ?? key;
}

export function formatAntiCheatStatus(code: string): string {
  const key = code.trim();
  if (!key) return "—";
  return ANTI_CHEAT_STATUS_MAP[key] ?? key;
}

export function formatStageLabel(stage: string): string {
  const key = stage.trim();
  if (!key) return "筛选";
  return STAGE_LABEL_MAP[key] ?? key;
}

export function formatPoolEventType(code: string): string {
  const key = code.trim();
  if (!key) return "状态变更";
  return POOL_EVENT_TYPE_MAP[key] ?? key;
}

export function formatWhaleStatus(code: string): string {
  const key = code.trim();
  if (!key) return "—";
  return WHALE_STATUS_MAP[key] ?? key;
}

export function formatFollowDirection(code: string): string {
  const key = code.trim();
  if (!key) return "—";
  return FOLLOW_DIRECTION_MAP[key] ?? key;
}

export function formatRulesetName(name: string): string {
  const key = name.trim();
  if (!key) return "未命名筛选规则";
  return RULESET_NAME_MAP[key] ?? key;
}

export function formatRulesetWeightKey(key: string): string {
  return RULESET_WEIGHT_MAP[key.trim()] ?? key;
}

export function formatServiceName(svc: string): string {
  const key = svc.trim();
  if (!key) return "未知服务";
  return SERVICE_NAME_MAP[key] ?? key;
}

export function isInfraService(svc: string): boolean {
  return INFRA_SERVICES.has(svc.trim());
}

export function formatTaskState(state: string): string {
  const key = state.trim().toLowerCase();
  return TASK_STATE_MAP[key] ?? state;
}

export function formatSyncTaskType(taskType: string): string {
  const key = taskType.trim();
  return SYNC_TASK_TYPE_MAP[key] ?? key;
}

const NATS_CONSUMER_MAP: Record<string, string> = {
  "gateway-stream-default": "网关实时推送订阅",
  "audit-logger": "审计日志写入任务",
  "copy-engine-urgent": "极速减仓与止损监听",
  "copy-engine-open": "开仓与加仓信号监听",
  "decision-worker-eval": "AI 决策评估任务",
  "decision-worker-config": "AI 决策参数热更新监听",
  "radar-worker-cmd": "雷达重算指令监听",
  "radar-worker-cfg": "雷达参数热更新监听",
  "intel-scraper-cmd": "市场情报抓取指令监听",
};

export function formatNatsConsumer(name: string): string {
  const key = name.trim();
  return NATS_CONSUMER_MAP[key] ?? key;
}

export function formatNatsStream(name: string): string {
  const key = name.trim();
  return NATS_STREAM_MAP[key] ?? key;
}

export function formatClickHouseTable(table: string): string {
  const key = table.trim();
  return CLICKHOUSE_TABLE_MAP[key] ?? key;
}

export function formatIntelSourceName(key: string): string {
  const k = key.trim();
  return INTEL_SOURCE_NAME_MAP[k] ?? k;
}

export function formatIntelSourceCategory(cat: string): string {
  const k = cat.trim();
  return INTEL_SOURCE_CATEGORY_MAP[k] ?? k;
}

export function formatIntelCategory(cat: string): string {
  const k = cat.trim();
  return INTEL_CATEGORY_MAP[k] ?? k;
}

export function formatImpactScope(scope: string): string {
  const k = scope.trim();
  return IMPACT_SCOPE_MAP[k] ?? k;
}

export function formatLanguageLabel(lang: string): string {
  const k = lang.trim().toLowerCase();
  return LANGUAGE_MAP[k] ?? lang;
}

export function formatOperatorName(name: string): string {
  const k = name.trim();
  if (!k) return "—";
  return OPERATOR_NAME_MAP[k] ?? k;
}

export function formatPipelineUnit(unit: string): string {
  const k = unit.trim();
  return CANDLE_UNIT_MAP[k] ?? k;
}

export function formatAbstactionMode(mode: string): string {
  const k = mode.trim();
  if (!k) return "未获取";
  if (k === "default") return "标准账户模式（符合要求）";
  if (k === "unifiedAccount") return "统一账户模式（不符合收款要求）";
  return k;
}

// ============================================================
// 运行时热配置可视化中文表单 Schema
// ============================================================

export type ConfigFieldKind = "boolean" | "number" | "stringList" | "multiSelect" | "text";

export interface ConfigFieldOption {
  readonly value: string;
  readonly label: string;
}

export interface ConfigFieldSchema {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly kind: ConfigFieldKind;
  readonly unit?: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly options?: readonly ConfigFieldOption[];
  readonly placeholder?: string;
}

export interface RuntimeConfigSchemaMeta {
  readonly title: string;
  readonly summary: string;
  readonly fields: readonly ConfigFieldSchema[];
}

export const FALLBACK_CANDLE_SOURCE_OPTIONS: readonly ConfigFieldOption[] = [
  { value: "binance_futures", label: "币安合约（Binance Futures）" },
  { value: "bybit_linear", label: "Bybit 正向永续" },
  { value: "okx_swap", label: "OKX 永续合约" },
];

export const RUNTIME_CONFIG_SCHEMAS: Record<string, RuntimeConfigSchemaMeta> = {
  "collector.traders.runtime": {
    title: "交易者数据同步设置",
    summary: "控制交易者成交、资金费、账本和持仓快照的自动发现门槛、同步节奏与并发数。",
    fields: [
      {
        key: "enabled",
        label: "开启自动同步",
        description: "关闭后将暂停后台自动拉取交易者历史数据。",
        kind: "boolean",
      },
      {
        key: "concurrency",
        label: "并发抓取线程数",
        description: "同时请求接口的交易者数量，过高可能触发平台限流。",
        kind: "number",
        unit: "个并发",
        min: 1,
        max: 32,
        step: 1,
      },
      {
        key: "sync_interval_sec",
        label: "同步轮询周期",
        description: "每轮同步任务之间的等待间隔。",
        kind: "number",
        unit: "秒",
        min: 5,
        max: 3600,
        step: 1,
      },
      {
        key: "traders_per_cycle",
        label: "每轮同步交易者数",
        description: "单个周期内最多轮转更新的交易者地址数量。",
        kind: "number",
        unit: "个地址",
        min: 1,
        max: 500,
        step: 1,
      },
      {
        key: "snapshot_interval_sec",
        label: "持仓快照采集间隔",
        description: "更新交易者当前实时持仓状态的间隔时间。",
        kind: "number",
        unit: "秒",
        min: 30,
        max: 86400,
        step: 10,
      },
      {
        key: "backfill_days",
        label: "历史数据回补天数",
        description: "新入选候选地址向前追溯拉取的历史数据窗口。",
        kind: "number",
        unit: "天",
        min: 7,
        max: 365,
        step: 1,
      },
      {
        key: "discover_limit",
        label: "单轮自动发现上限",
        description: "每次扫描最多新增录入的候选交易者地址数。",
        kind: "number",
        unit: "个地址",
        min: 10,
        max: 10000,
        step: 10,
      },
      {
        key: "discover_min_fills_24h",
        label: "自动发现活跃门槛",
        description: "过去 24 小时成交至少达到该笔数才会进入候选池。",
        kind: "number",
        unit: "笔",
        min: 1,
        max: 1000,
        step: 1,
      },
      {
        key: "write_batch_rows",
        label: "批量入库条数",
        description: "每次集中写入分析数据库的数据行批次大小。",
        kind: "number",
        unit: "条/批",
        min: 10,
        max: 5000,
        step: 10,
      },
    ],
  },
  "collector.candles.runtime": {
    title: "K 线行情采集设置",
    summary: "管理合约 K 线拉取并发度、历史回补窗口、备用交易所数据源以及出口代理池。",
    fields: [
      {
        key: "candle_concurrency",
        label: "K 线并发抓取数",
        description: "同时拉取行情 K 线的币种任务数。",
        kind: "number",
        unit: "个并发",
        min: 1,
        max: 32,
        step: 1,
      },
      {
        key: "history_backfill_days",
        label: "历史 K 线回补天数",
        description: "新币种首次回补拉取的历史时间跨度。",
        kind: "number",
        unit: "天",
        min: 7,
        max: 365,
        step: 1,
      },
      {
        key: "history_backfill_coins_per_cycle",
        label: "每轮回补币种数",
        description: "单个采集周期最多执行的币种回补数量。",
        kind: "number",
        unit: "个币种",
        min: 1,
        max: 200,
        step: 1,
      },
      {
        key: "candle_write_batch_rows",
        label: "批量入库条数",
        description: "每次写入 K 线数据表的批次行数。",
        kind: "number",
        unit: "条/批",
        min: 10,
        max: 5000,
        step: 10,
      },
      {
        key: "fallback_max_diff_pct",
        label: "备用源最大允许价差",
        description: "启用第三方备用行情源时允许与主站的价格偏差上限。",
        kind: "number",
        unit: "%",
        min: 0.001,
        max: 5,
        step: 0.005,
      },
      {
        key: "fallback_candle_sources",
        label: "备用行情数据源",
        description: "主行情接口限流或缺失时自动尝试的交易所。",
        kind: "multiSelect",
        options: FALLBACK_CANDLE_SOURCE_OPTIONS,
      },
      {
        key: "http_proxy_cooldown_sec",
        label: "代理限流冷却时间",
        description: "单个代理节点遇限流后的暂停使用时长。",
        kind: "number",
        unit: "秒",
        min: 5,
        max: 3600,
        step: 5,
      },
      {
        key: "http_proxy_pool",
        label: "出口代理地址池",
        description: "可选；留空表示直接访问。遇频繁限流时可逐条添加代理地址。",
        kind: "stringList",
        placeholder: "例如：http://127.0.0.1:7890",
      },
    ],
  },
  "collector.funding.runtime": {
    title: "全网资金费率采集设置",
    summary: "控制全市场永续合约资金费率的同步开关、轮询频率、回补天数与并发度。",
    fields: [
      {
        key: "enabled",
        label: "开启自动同步",
        description: "关闭后停止定期更新全网资金费率历史。",
        kind: "boolean",
      },
      {
        key: "concurrency",
        label: "并发抓取数",
        description: "同时拉取资金费率的币种任务数。",
        kind: "number",
        unit: "个并发",
        min: 1,
        max: 32,
        step: 1,
      },
      {
        key: "sync_interval_sec",
        label: "同步轮询周期",
        description: "每隔多久扫描一次最新资金费率。",
        kind: "number",
        unit: "秒",
        min: 30,
        max: 86400,
        step: 10,
      },
      {
        key: "coins_per_cycle",
        label: "每轮同步币种数",
        description: "单轮任务最多处理的合约币种数。",
        kind: "number",
        unit: "个币种",
        min: 1,
        max: 500,
        step: 1,
      },
      {
        key: "backfill_days",
        label: "历史回补天数",
        description: "首次或漏补时向前拉取的资金费率天数。",
        kind: "number",
        unit: "天",
        min: 7,
        max: 365,
        step: 1,
      },
      {
        key: "write_batch_rows",
        label: "批量入库条数",
        description: "每次写入分析数据库的数据行批次大小。",
        kind: "number",
        unit: "条/批",
        min: 10,
        max: 2000,
        step: 10,
      },
    ],
  },
  "collector.intel.runtime": {
    title: "市场情报抓取设置",
    summary: "控制多源资讯与公告采集的并发数量及可选代理节点冷却时间。",
    fields: [
      {
        key: "concurrency",
        label: "并发抓取数",
        description: "同时抓取多个新闻资讯源的并发任务数。",
        kind: "number",
        unit: "个并发",
        min: 1,
        max: 32,
        step: 1,
      },
      {
        key: "http_proxy_cooldown_sec",
        label: "代理限流冷却时间",
        description: "代理地址遭遇站点拦截或限流后的冷却时长。",
        kind: "number",
        unit: "秒",
        min: 5,
        max: 3600,
        step: 5,
      },
      {
        key: "http_proxy_pool",
        label: "出口代理地址池",
        description: "可选；留空表示直接抓取。如遇海外站点访问受限可逐条添加。",
        kind: "stringList",
        placeholder: "例如：http://127.0.0.1:7890",
      },
    ],
  },
  "radar.runtime": {
    title: "锦鲤雷达筛选设置",
    summary: "控制锦鲤/明灯候选池的定期重算频率、历史回看周期与单轮最大评审人数。",
    fields: [
      {
        key: "lookback_days",
        label: "历史表现回看天数",
        description: "评估交易者胜率与盲跟盈利能力时参考的历史时间窗口。",
        kind: "number",
        unit: "天",
        min: 7,
        max: 365,
        step: 1,
      },
      {
        key: "rescore_interval_sec",
        label: "定期重算间隔",
        description: "后台自动复算与刷新在榜名单的周期。",
        kind: "number",
        unit: "秒",
        min: 15,
        max: 86400,
        step: 5,
      },
      {
        key: "max_candidates_per_run",
        label: "单轮最大评估人数",
        description: "每一轮自动筛选最多评审的候选交易者数量。",
        kind: "number",
        unit: "人",
        min: 10,
        max: 10000,
        step: 10,
      },
    ],
  },
};

export function getRuntimeConfigMeta(namespace: string): RuntimeConfigSchemaMeta {
  const found = RUNTIME_CONFIG_SCHEMAS[namespace];
  if (found) return found;
  return {
    title: "通用系统参数设置",
    summary: "当前参数组暂无专属说明，以下为自动识别的中文表单项。",
    fields: [],
  };
}

function formatFieldValue(val: unknown, field?: ConfigFieldSchema): string {
  if (typeof val === "boolean") return val ? "开启" : "关闭";
  if (Array.isArray(val)) {
    if (val.length === 0) return "空";
    if (field?.options) {
      const optMap = new Map(field.options.map((o) => [o.value, o.label]));
      return val.map((item) => optMap.get(String(item)) ?? String(item)).join("、");
    }
    return val.map((item) => String(item)).join("、");
  }
  if (val === undefined || val === null || val === "") return "空";
  return `${String(val)}${field?.unit ? ` ${field.unit}` : ""}`;
}

export function summarizeRuntimeConfigChanges(
  namespace: string,
  beforeJson: string,
  afterJson: string,
): string {
  try {
    const before = JSON.parse(beforeJson) as Record<string, unknown>;
    const after = JSON.parse(afterJson) as Record<string, unknown>;
    const meta = getRuntimeConfigMeta(namespace);
    const fieldMap = new Map(meta.fields.map((f) => [f.key, f]));
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
    const diffs: string[] = [];
    for (const k of keys) {
      if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
        const f = fieldMap.get(k);
        const label = f?.label ?? k;
        diffs.push(`${label}：${formatFieldValue(before[k], f)} → ${formatFieldValue(after[k], f)}`);
      }
    }
    return diffs.length > 0 ? diffs.join("；") : "暂无参数变化";
  } catch {
    return "参数格式异常，请检查输入";
  }
}

const SUBSCRIPTION_STATUS_MAP: Record<string, string> = {
  active: "运行中",
  paused: "已暂停",
  stopped: "已停止",
  circuit_broken: "熔断暂停",
};

const COPY_MODE_MAP: Record<string, string> = {
  fixed_amount: "固定保证金",
  fixed_margin: "固定保证金",
  proportional: "等比例跟单",
};

const RISK_PREFERENCE_MAP: Record<string, string> = {
  conservative: "稳健型",
  balanced: "均衡型",
  aggressive: "激进型",
};

const SIGNAL_KIND_MAP: Record<string, string> = {
  open: "开仓",
  add: "加仓",
  reduce: "减仓",
  close: "平仓",
  flip: "反手",
  entry: "开仓",
  flip_close: "反手平仓",
  flip_open: "反手开仓",
  stop_loss: "止损",
};

const ORDER_STATUS_MAP: Record<string, string> = {
  FILLED: "已成交",
  PARTIAL: "部分成交",
  REJECTED: "已拒单",
  CANCELED: "已撤单",
  EXPIRED_SAFE: "超时保护",
  SUBMITTING: "提交核验中",
  SUBMITTED_PENDING_VERIFY: "提交核验中",
  RECEIVED: "评估排队中",
  EVALUATING: "评估排队中",
  READY_TO_SUBMIT: "评估排队中",
  ABORTED_SUPERSEDED: "被新信号取代",
};

const ORDER_ERROR_CODE_MAP: Record<string, string> = {
  insufficient_margin: "保证金余额不足",
  min_notional: "低于最小下单名义金额",
  slippage_exceeded: "超出最大允许滑点",
  builder_fee_not_approved: "未授权平台服务费",
  decision_rejected: "AI 决策建议跳过",
  circuit_broken: "触发日内亏损熔断",
  agent_key_missing: "缺少有效交易授权密钥",
  rate_limited: "上游接口限流保护",
  network_error: "上游网络连接异常",
};

const BACKTEST_STATUS_MAP: Record<string, string> = {
  created: "排队等待",
  running: "回测运行中",
  paused: "已暂停",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已取消",
};

const DATASET_SPLIT_MAP: Record<string, string> = {
  train: "训练窗口",
  validation: "验证窗口",
  sealed_holdout: "封存留出集",
};

export function formatSubscriptionStatus(raw: string): string {
  return SUBSCRIPTION_STATUS_MAP[raw.toLowerCase()] ?? (raw || "未知状态");
}

export function formatCopyMode(raw: string): string {
  return COPY_MODE_MAP[raw.toLowerCase()] ?? (raw || "固定保证金");
}

export function formatRiskPreference(raw: string): string {
  return RISK_PREFERENCE_MAP[raw.toLowerCase()] ?? (raw || "均衡型");
}

export function formatSignalKind(raw: string): string {
  return SIGNAL_KIND_MAP[raw.toLowerCase()] ?? (raw || "交易信号");
}

export function formatTradeSide(raw: string): string {
  const s = raw.toLowerCase();
  if (s === "buy" || s === "long") return "买入开多/平空";
  if (s === "sell" || s === "short") return "卖出开空/平多";
  return raw || "—";
}

export function formatOrderStatus(raw: string): string {
  return ORDER_STATUS_MAP[raw.toUpperCase()] ?? (raw || "未知状态");
}

export function formatOrderError(code: string, message: string): string {
  const mapped = code ? ORDER_ERROR_CODE_MAP[code.toLowerCase()] : undefined;
  if (mapped) return mapped;
  if (message) return message;
  return code || "—";
}

export function formatBacktestStatus(raw: string): string {
  return BACKTEST_STATUS_MAP[raw.toLowerCase()] ?? (raw || "未知状态");
}

export function formatDatasetSplit(raw: string): string {
  return DATASET_SPLIT_MAP[raw.toLowerCase()] ?? (raw || "验证窗口");
}

export function formatDispatchStatus(raw: string): string {
  const s = raw.toLowerCase();
  if (s === "queued") return "已入队";
  if (s === "dispatched" || s === "sent") return "已派发";
  if (s === "dropped" || s === "skipped") return "已过滤";
  if (s === "failed") return "派发失败";
  return raw || "—";
}

export function formatNetworkLabel(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("testnet")) return "测试网";
  if (s.includes("mainnet")) return "正式主网";
  return raw || "未知网络";
}
