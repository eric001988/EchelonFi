import type {
  ExecutionDto,
  NetworkMode,
  OrderDto,
  SignalDto,
  SubscriptionDto,
  WhaleFillEvent,
} from '@echelonfi/contracts';

export type SignalType = SignalDto['signalType'];
export type OrderSide = OrderDto['side'];
export type OrderStatus = OrderDto['status'];
export type OrderType = OrderDto['orderType'];

/** 币种精度与最大杠杆元数据 */
export interface PerpAssetSpec {
  coin: string;
  assetIndex: number;
  szDecimals: number;
  maxLeverage: number;
}

/** 持仓递推结果 */
export interface ClassifiedSignal {
  network: NetworkMode;
  whaleAddress: `0x${string}`;
  coin: string;
  signalType: SignalType;
  side: OrderSide;
  whalePx: string;
  whaleSz: string;
  prevPos: number;
  nextPos: number;
  sourceTid: number;
  signalTimeMs: number;
  rawPayload: Record<string, unknown>;
}

/** 内存中的跟单账户持仓状态 */
export interface FollowerPositionState {
  subscriptionId: string;
  copyAccountAddress: `0x${string}`;
  coin: string;
  /** 正数为多仓，负数为空仓 */
  szi: number;
  entryPx: number;
  activeStopLossOid: number | null;
  updatedAtMs: number;
}

/** 跟单账户资金与持仓快照（来自 HL clearinghouseState 或模拟账本） */
export interface AccountChainSnapshot {
  address: `0x${string}`;
  accountValueUsdc: number;
  withdrawableUsdc: number;
  /** 可选：账户总占用保证金（USDC，来自 HL marginSummary.totalMarginUsed） */
  totalMarginUsedUsdc?: number;
  positions: Array<{
    coin: string;
    szi: number;
    entryPx: number;
    leverageValue: number;
    /** 可选：单仓占用保证金（USDC，来自 HL position.marginUsed） */
    marginUsedUsdc?: number;
    /** 可选：单仓当前名义价值（USDC，来自 HL position.positionValue） */
    positionValueUsdc?: number;
    /** 可选：单仓未实现盈亏（USDC，来自 HL position.unrealizedPnl） */
    unrealizedPnlUsdc?: number;
  }>;
  timeMs: number;
}

/** 止损/普通挂单快照 */
export interface OpenOrderSnapshot {
  oid: number;
  coin: string;
  side: 'B' | 'A';
  sz: number;
  limitPx: number;
  triggerPx?: number;
  isTrigger: boolean;
  reduceOnly: boolean;
  cloid?: string;
}

/** 内部保存信号的输入 */
export interface InsertSignalInput {
  network: NetworkMode;
  whaleAddress: `0x${string}`;
  coin: string;
  signalType: SignalType;
  side: OrderSide;
  whalePx: string;
  whaleSz: string;
  sourceTid: number;
  signalTimeMs: number;
  rawPayload: Record<string, unknown>;
}

/** 内部创建订单的输入 */
export interface CreateOrderInput {
  subscriptionId: string;
  signalId: string;
  copyAccountAddress: `0x${string}`;
  cloid: string;
  hlOid: number | null;
  coin: string;
  side: OrderSide;
  orderType: OrderType;
  reduceOnly: boolean;
  limitPx: string;
  sz: string;
  status: OrderStatus;
  errorMessage: string | null;
}

/** 内部创建成交回报的输入 */
export interface CreateExecutionInput {
  orderId: string;
  subscriptionId: string;
  copyAccountAddress: `0x${string}`;
  coin: string;
  side: OrderSide;
  px: string;
  sz: string;
  feeUsdc: string;
  builderFeeUsdc: string;
  hlTid: number | null;
  executedAt?: string;
}

/** 历史回放使用的行情定价模式（禁止使用当前 allMids） */
export type ReplayMarketDataMode = 'historical_fill_px';

/** 历史回放逐笔对照条目 */
export interface ReplayComparisonItem {
  tid: number;
  coin: string;
  fillTimeMs: number;
  whaleSide: 'B' | 'A';
  whalePx: string;
  whaleSz: string;
  /** 本笔回放使用的参考定价（历史成交价，禁止使用当前 allMids） */
  refPx: string;
  expectedDir?: string;
  classifiedSignalType: SignalType;
  dirMatched: boolean | null;
  decisionCalled: boolean;
  /** 发起历史决策时传入的决策时刻 asOfMs；未调用决策时为 null */
  decisionAsOfMs: number | null;
  decisionAction: 'follow' | 'reduce' | 'skip' | 'bypassed_close';
  decisionDegraded: boolean;
  orders: Array<{
    leg: 'single' | 'flip_close' | 'flip_open' | 'stop_loss';
    orderType: OrderType;
    side: OrderSide;
    sz: string;
    limitPx: string;
    reduceOnly: boolean;
    status: OrderStatus;
    filledSz: string;
    avgPx: string;
    builderFeeUsdc: string;
  }>;
  skippedReason?: string;
}

/** 历史回放输入（兼容 ReplaySignalsRequest，同时支持直接传入历史成交序列） */
export interface ReplayRunInput {
  network: NetworkMode;
  whaleAddress: `0x${string}`;
  startTimeMs: number;
  endTimeMs: number;
  dryRun: boolean;
  /** 可选：直接提供历史成交序列（若未提供则从 HL userFillsByTime 拉取） */
  fills?: WhaleFillEvent[];
  /** 可选：回放使用的模拟保证金（USDC） */
  fixedMarginUsdc?: string;
  /** 可选：最大杠杆 */
  maxLeverage?: number;
  /** 可选：止损百分比 */
  stopLossPct?: number;
  /** 可选：初始鲸鱼持仓（不传则按 0 开始递推） */
  initialWhalePositions?: Record<string, number>;
  /** 可选：是否启用决策影子调用 */
  decisionEnabled?: boolean;
}

export interface ReplayRunResult {
  replayId: string;
  network: NetworkMode;
  whaleAddress: `0x${string}`;
  processedSignals: number;
  generatedOrders: number;
  matchedActions: number;
  reconciliationDiffUsdc: string;
  /** 历史回放强制 dryRun，恒为 true（不得真实下单） */
  dryRun: boolean;
  /** 回放定价数据源模式：仅使用历史成交价，不读取当前 allMids / 实时账户状态 */
  marketDataMode: ReplayMarketDataMode;
  /** 回放模拟决策延迟（毫秒）：decisionAsOfMs = fillTimeMs + decisionLatencyMs */
  decisionLatencyMs: number;
  completedAt: string;
  items: ReplayComparisonItem[];
}

export type { SubscriptionDto, SignalDto, OrderDto, ExecutionDto };
