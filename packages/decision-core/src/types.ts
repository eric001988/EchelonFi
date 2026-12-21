/** 用户风险偏好档位 */
export type RiskPreference = 'conservative' | 'balanced' | 'aggressive';

/** 锦鲤成交（按时点数据源返回，timeMs < asOfMs） */
export interface PitFill {
  timeMs: number;
  coin: string;
  side: 'B' | 'A';
  px: number;
  sz: number;
  /** 该笔成交已实现盈亏（平仓成交时刻即可观测；开仓成交为 0） */
  closedPnl: number;
}

/** 已收盘 K 线（closeMs <= asOfMs） */
export interface PitCandle {
  openMs: number;
  closeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** 资金费结算记录（timeMs <= asOfMs） */
export interface PitFunding {
  timeMs: number;
  rate: number;
}

/**
 * 按时点数据源：所有方法只能返回在 asOfMs 时刻已可观测的数据。
 * buildDecisionFeatures 会再用 enforcePointInTime 强制过滤一次，实现方遗漏时也不会泄露未来数据。
 */
export interface PointInTimeSource {
  /** 锦鲤成交：fromMs <= timeMs < asOfMs，按时间升序 */
  whaleFills(whale: `0x${string}`, fromMs: number, asOfMs: number): Promise<PitFill[]>;
  /** 最近 count 根已收盘的 1h K 线：closeMs <= asOfMs，按时间升序 */
  closedCandles(coin: string, interval: '1h', count: number, asOfMs: number): Promise<PitCandle[]>;
  /** timeMs <= asOfMs 的最近一条资金费结算 */
  fundingAt(coin: string, asOfMs: number): Promise<PitFunding | null>;
  /** 可选：该锦鲤在数据源中的已知最早覆盖时间（不晚于 asOfMs），用于准确计算 tradesPerDay 分母 */
  whaleDataStartMs?(whale: `0x${string}`, fromMs: number, asOfMs: number): number | null;
}

/** 同步版按时点数据源（供同步回测与单测零异步开销调用） */
export interface SyncPointInTimeSource {
  whaleFillsSync(whale: `0x${string}`, fromMs: number, asOfMs: number): PitFill[];
  closedCandlesSync(coin: string, interval: '1h', count: number, asOfMs: number): PitCandle[];
  fundingAtSync(coin: string, asOfMs: number): PitFunding | null;
  whaleDataStartMs?(whale: `0x${string}`, fromMs: number, asOfMs: number): number | null;
}

/** createArrayPitSource 返回的混合数据源：同时支持异步与同步调用，内部预排序 + 二分查找 */
export interface ArrayPitSource extends PointInTimeSource, SyncPointInTimeSource {}

export interface DecisionSignalInput {
  whale: `0x${string}`;
  coin: string;
  side: 'buy' | 'sell';
  action: 'open' | 'add';
  whalePx: number;
  whaleSz: number;
  whaleLeverage?: number | null;
  /** 决策时刻 t */
  asOfMs: number;
}

export type MarketRegime = 'uptrend' | 'downtrend' | 'chop' | 'extreme' | 'unknown';

export interface DecisionFeatures {
  asOfMs: number;
  koi: {
    lookbackDays: number;
    fillCount: number;
    /** 回看期成交数达到数据源上限，画像可能不完整 */
    fillsTruncated: boolean;
    tradesPerDay: number;
    closedTradeCount: number;
    winRate: number | null;
    profitFactor: number | null;
    /** 由按时点画像确定性推导，不读取 radar 当前 tier */
    tierPit: 'S' | 'A' | 'B' | 'unknown';
    lastFillTimeMs: number | null;
  };
  market: {
    interval: '1h';
    closedBarCount: number;
    lastBarCloseMs: number | null;
    ret6h: number | null;
    vol24h: number | null;
    regime: MarketRegime;
    fundingRate: number | null;
    fundingTimeMs: number | null;
  };
  signal: {
    /** 仅供硬风控（币种可交易）使用，不写入提示词 */
    coin: string;
    side: 'buy' | 'sell';
    action: 'open' | 'add';
    whaleLeverage: number | null;
    /** 本笔名义额 ÷ 回看期该锦鲤成交名义额中位数 */
    relSize: number | null;
  };
  /** 数据源获取失败的说明（对应特征为 null，不做臆测填充） */
  dataErrors: string[];
}

export type WhalePoolStatus = 'candidate' | 'whitelisted' | 'demoted' | 'eliminated';

/** 用户自己设置的限制标准中与「是否允许开仓」相关的部分 */
export interface UserLimits {
  riskPreference: RiskPreference;
  /** 可交易币种（null/undefined 表示不限制） */
  allowedCoins?: ReadonlySet<string> | null;
  /** 锦鲤池在 t 时刻的真实状态（实盘可观测时才传，回测不传） */
  whaleStatus?: WhalePoolStatus | null;
}

export interface RuleVerdict {
  hardVeto: boolean;
  vetoReasons: string[];
}

export type ModelStatus = 'ok' | 'no_api_key' | 'error' | 'parse_error' | 'hang_guard';

export interface ModelVerdict {
  status: ModelStatus;
  model: string;
  followProbability: number | null;
  suggestedSizeMultiplier: number | null;
  riskScore1To5: number | null;
  marketRegime: string | null;
  errorMessage: string | null;
  latencyMs: number;
  rawAnswers: Record<string, unknown> | null;
}

export type DecisionBasis = 'hard_veto' | 'model_unavailable' | 'model_below_threshold' | 'model';

export interface CombinedDecision {
  action: 'follow' | 'reduce' | 'skip';
  sizeMultiplier: number;
  basis: DecisionBasis;
  threshold: number;
}
