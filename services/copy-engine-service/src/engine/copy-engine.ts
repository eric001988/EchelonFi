import crypto from 'node:crypto';
import { formatSize } from '@nktkas/hyperliquid/utils';
import {
  REDIS_STREAMS,
  type CreateSubscriptionRequest,
  type EvaluateRequest,
  type ExecutionReportEvent,
  type NetworkMode,
  type UpdateSubscriptionRequest,
  type WhaleFillEvent,
} from '@echelonfi/contracts';
import {
  AppError,
  recordUserOperationLog,
  type OperationLogWarnFn,
  type UserOperationLogInput,
} from '@echelonfi/service-kit';
import type { CopyEngineConfig } from '../config.js';
import type { AccountSignerProvider } from '../clients/account-client.js';
import type { DecisionEvaluator, DecisionOutcome } from '../clients/decision-client.js';
import type { ExecutionAdapter } from '../clients/execution-adapter.js';
import { generateCloid } from '../clients/execution-adapter.js';
import { WhaleSignalClassifier } from '../domain/signal-classifier.js';
import {
  MAX_DECISION_SIZE_MULTIPLIER,
  calculateOpenSizing,
  calculateProtectedLimitPrice,
  calculateReduceOrCloseSize,
  calculateStopLossPrices,
  floorToDecimals,
} from '../domain/sizing.js';
import type { EngineRepository } from '../repository/engine-repository.js';
import type {
  AccountChainSnapshot,
  ClassifiedSignal,
  FollowerPositionState,
  OrderDto,
  PerpAssetSpec,
  SignalDto,
  SubscriptionDto,
} from '../types.js';

export interface StreamPublisher {
  publishExecutionReport(event: ExecutionReportEvent): Promise<void>;
}

export interface EngineLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export type UserOperationLogRecorder = (
  input: UserOperationLogInput,
) => Promise<boolean> | boolean;

export interface ProcessFillResult {
  classified: ClassifiedSignal | null;
  signal: SignalDto | null;
  duplicateSignal: boolean;
  executedSubscriptionIds: string[];
  generatedOrders: OrderDto[];
}

export interface StopSubscriptionResult {
  subscription: SubscriptionDto;
  canceledOrderCount: number;
  closedOrders: OrderDto[];
}

/**
 * 历史回放上下文：决策时刻取历史时刻 asOfMs，定价只用该笔历史成交价，
 * 不读取任何当前行情（allMids）或锦鲤当前账户状态，也不受实盘信号年龄限制。
 */
export interface HistoricalReplayContext {
  decisionAsOfMs: number;
}

/**
 * 提案 1 执行层默认防接飞刀反向极端插针下限（200 bps = 2.0%）：
 * 仅作用于开仓/加仓（reduce/close/flip-close 永久豁免直通）。
 */
export const DEFAULT_ANTI_KNIFE_REVERSAL_BPS = 200;

export interface OpenSlippageGuardResult {
  allowed: boolean;
  reason: 'ok' | 'adverse_open_slippage_exceeded' | 'anti_knife_extreme_reversal';
  /** 有符号不利偏移比（正=不利追高/追空，负=有利回踩/反弹） */
  adverseDriftRatio: number;
  /** 最终生效的单边不利追高上限（bps）= min(modelBandBps, userMaxOpenSlippageBps) */
  effectiveMaxOpenSlippageBps: number;
  antiKnifeFloorBps: number;
}

/**
 * 计算单边不利追高上限：严格受 min(modelBand, userMaxOpenSlippage) 约束。
 */
export function resolveEffectiveOpenSlippageBps(
  userMaxOpenSlippageBps: number,
  decisionOutcome: Pick<DecisionOutcome, 'called' | 'degraded' | 'riskLevel' | 'maxOpenSlippageBps'>,
): number {
  const userCap = Math.max(0, userMaxOpenSlippageBps);
  if (!decisionOutcome.called || decisionOutcome.degraded) {
    return userCap;
  }
  let modelBandBps: number;
  if (
    decisionOutcome.maxOpenSlippageBps !== undefined &&
    Number.isFinite(decisionOutcome.maxOpenSlippageBps) &&
    decisionOutcome.maxOpenSlippageBps >= 0
  ) {
    modelBandBps = decisionOutcome.maxOpenSlippageBps;
  } else if (decisionOutcome.riskLevel >= 4) {
    modelBandBps = 30;
  } else if (decisionOutcome.riskLevel === 3) {
    modelBandBps = 50;
  } else {
    modelBandBps = 80;
  }
  return Math.min(modelBandBps, userCap);
}

/**
 * 提案 1 开仓/加仓单边滑点护栏 + 防接飞刀反向插针下限（多空完全对称）：
 * - 不利方向超出 effectiveMaxOpenSlippageBps -> 拦截追高/追空；
 * - 有利方向回踩/反弹在 (-antiKnifeFloorBps, 0] 内 -> 放行（不再被 Math.abs 误拦）；
 * - 反向极端插针跌穿/拉穿 -antiKnifeFloorBps（默认 -2%）-> 拒接飞刀拦截。
 */
export function evaluateOpenSlippageGuard(params: {
  whalePx: number;
  liveMid: number;
  isBuy: boolean;
  effectiveMaxOpenSlippageBps: number;
  antiKnifeFloorBps?: number;
}): OpenSlippageGuardResult {
  const { whalePx, liveMid, isBuy, effectiveMaxOpenSlippageBps } = params;
  const antiKnifeFloorBps = Math.max(0, params.antiKnifeFloorBps ?? DEFAULT_ANTI_KNIFE_REVERSAL_BPS);
  const adverseDriftRatio = isBuy
    ? (liveMid - whalePx) / whalePx
    : (whalePx - liveMid) / whalePx;

  if (adverseDriftRatio > effectiveMaxOpenSlippageBps / 10_000) {
    return {
      allowed: false,
      reason: 'adverse_open_slippage_exceeded',
      adverseDriftRatio,
      effectiveMaxOpenSlippageBps,
      antiKnifeFloorBps,
    };
  }
  if (adverseDriftRatio < -antiKnifeFloorBps / 10_000) {
    return {
      allowed: false,
      reason: 'anti_knife_extreme_reversal',
      adverseDriftRatio,
      effectiveMaxOpenSlippageBps,
      antiKnifeFloorBps,
    };
  }
  return {
    allowed: true,
    reason: 'ok',
    adverseDriftRatio,
    effectiveMaxOpenSlippageBps,
    antiKnifeFloorBps,
  };
}

function roundPortfolioMetric(v: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(v * factor) / factor;
}

function clampPortfolioMetric(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function utcDayKey(timeMs: number): string {
  const safeMs = Number.isFinite(timeMs) && timeMs > 0 ? timeMs : Date.now();
  return new Date(safeMs).toISOString().slice(0, 10);
}

/**
 * 基于跟单账户实时快照与订阅配置组装 decision-service V2/V3 所需的 portfolioContext：
 * - 与回测模拟器口径 100% 同构（占比小数口径，单日熔断距离严格按 dailyMaxLossPct 计算）；
 * - 默认将 userMaxAllowedMultiplier 锁死 1.0x（可通过 COPY_ENGINE_MAX_DECISION_MULTIPLIER 显式放开至 <= 1.25x），
 *   且 conservative 档位永远硬锁 1.0x。
 */
export function buildLivePortfolioContext(params: {
  accountSnap: AccountChainSnapshot | undefined;
  sub: Pick<SubscriptionDto, 'riskPreference' | 'dailyMaxLossPct'>;
  coin: string;
  isBuy: boolean;
  dayStartEquityUsdc?: number;
  maxDecisionMultiplier?: number;
}): NonNullable<EvaluateRequest['portfolioContext']> {
  const { accountSnap, sub, coin, isBuy } = params;
  const targetCoinUpper = coin.toUpperCase();
  const hasSnap = accountSnap !== undefined;
  const rawEquity = hasSnap && Number.isFinite(accountSnap.accountValueUsdc) ? accountSnap.accountValueUsdc : 0;
  const equityNow = Math.max(0, rawEquity);

  const activePositions = (accountSnap?.positions ?? []).filter(
    (p) => Number.isFinite(p.szi) && Math.abs(p.szi) > 1e-12,
  );

  let sumPosMargin = 0;
  let sameDirMargin = 0;
  let sameAssetSameDirMargin = 0;

  for (const pos of activePositions) {
    let posMargin: number;
    if (
      pos.marginUsedUsdc !== undefined &&
      Number.isFinite(pos.marginUsedUsdc) &&
      pos.marginUsedUsdc >= 0
    ) {
      posMargin = pos.marginUsedUsdc;
    } else {
      const notional =
        pos.positionValueUsdc !== undefined &&
        Number.isFinite(pos.positionValueUsdc) &&
        pos.positionValueUsdc > 0
          ? pos.positionValueUsdc
          : Math.abs(pos.szi) * (Number.isFinite(pos.entryPx) && pos.entryPx > 0 ? pos.entryPx : 0);
      const lev =
        Number.isFinite(pos.leverageValue) && pos.leverageValue > 0 ? pos.leverageValue : 1;
      posMargin = notional / lev;
    }

    sumPosMargin += posMargin;
    const isSameDir = isBuy ? pos.szi > 0 : pos.szi < 0;
    if (isSameDir) {
      sameDirMargin += posMargin;
      if (pos.coin.toUpperCase() === targetCoinUpper) {
        sameAssetSameDirMargin += posMargin;
      }
    }
  }

  const totalMarginUsdc =
    accountSnap?.totalMarginUsedUsdc !== undefined &&
    Number.isFinite(accountSnap.totalMarginUsedUsdc) &&
    accountSnap.totalMarginUsedUsdc >= 0
      ? accountSnap.totalMarginUsedUsdc
      : sumPosMargin;

  const totalMarginUtilizationPct =
    equityNow > 0 ? roundPortfolioMetric(clampPortfolioMetric(totalMarginUsdc / equityNow, 0, 5)) : 0;
  const sameDirectionExposurePct =
    equityNow > 0 ? roundPortfolioMetric(clampPortfolioMetric(sameDirMargin / equityNow, 0, 5)) : 0;
  const sameAssetExistingExposurePct =
    equityNow > 0
      ? roundPortfolioMetric(clampPortfolioMetric(sameAssetSameDirMargin / equityNow, 0, 5))
      : 0;

  const dayStartEq =
    params.dayStartEquityUsdc !== undefined &&
    Number.isFinite(params.dayStartEquityUsdc) &&
    params.dayStartEquityUsdc > 0
      ? params.dayStartEquityUsdc
      : equityNow;
  const dailyPnlPct =
    hasSnap && dayStartEq > 0 ? roundPortfolioMetric((equityNow - dayStartEq) / dayStartEq) : 0;

  const dailyMaxLossPct =
    Number.isFinite(sub.dailyMaxLossPct) && sub.dailyMaxLossPct > 0
      ? sub.dailyMaxLossPct
      : undefined;
  const distanceToDailyCircuitBreakerPct =
    dailyMaxLossPct !== undefined
      ? roundPortfolioMetric(
          clampPortfolioMetric((dailyMaxLossPct + Math.min(0, dailyPnlPct)) / dailyMaxLossPct, 0, 1),
        )
      : 1;

  const globalMaxMult =
    params.maxDecisionMultiplier !== undefined && Number.isFinite(params.maxDecisionMultiplier)
      ? Math.min(MAX_DECISION_SIZE_MULTIPLIER, Math.max(0.25, params.maxDecisionMultiplier))
      : 1.0;
  const userMaxAllowedMultiplier =
    sub.riskPreference === 'conservative' ? Math.min(1.0, globalMaxMult) : globalMaxMult;

  return {
    totalMarginUtilizationPct,
    sameDirectionExposurePct,
    sameAssetExistingExposurePct,
    openPositionsCount: activePositions.length,
    dailyPnlPct,
    ...(dailyMaxLossPct !== undefined ? { dailyMaxLossPct } : {}),
    distanceToDailyCircuitBreakerPct,
    userMaxAllowedMultiplier,
  };
}

/**
 * 随机洗牌（公平规则：多个跟单者之间随机排序执行，避免固定某人总是抢到最好/最差成交）
 */
function shuffleSubscriptions(items: SubscriptionDto[]): SubscriptionDto[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

/**
 * 跟单执行核心编排引擎
 */
export class CopyEngine {
  public readonly config: CopyEngineConfig;
  public readonly repo: EngineRepository;
  public readonly adapter: ExecutionAdapter;
  public readonly decisionEvaluator: DecisionEvaluator;
  public readonly classifier: WhaleSignalClassifier;
  private readonly streamPublisher?: StreamPublisher;
  private readonly accountSignerProvider?: AccountSignerProvider;
  private readonly logger: EngineLogger;
  private readonly operationLogRecorder: UserOperationLogRecorder;
  private readonly onOperationLogWarn: OperationLogWarnFn;

  private readonly followerPositions = new Map<string, FollowerPositionState>();
  private readonly assetCache = new Map<string, PerpAssetSpec>();
  private readonly lastTradeMutationAt = new Map<string, number>();
  private readonly dailyStartEquityByAccount = new Map<
    string,
    { dayKey: string; startEquityUsdc: number }
  >();

  constructor(options: {
    config: CopyEngineConfig;
    repo: EngineRepository;
    adapter: ExecutionAdapter;
    decisionEvaluator: DecisionEvaluator;
    classifier?: WhaleSignalClassifier;
    streamPublisher?: StreamPublisher;
    accountSignerProvider?: AccountSignerProvider;
    logger?: EngineLogger;
    operationLogRecorder?: UserOperationLogRecorder;
    onOperationLogWarn?: OperationLogWarnFn;
  }) {
    this.config = options.config;
    this.repo = options.repo;
    this.adapter = options.adapter;
    this.decisionEvaluator = options.decisionEvaluator;
    this.classifier = options.classifier ?? new WhaleSignalClassifier();
    this.streamPublisher = options.streamPublisher;
    this.accountSignerProvider = options.accountSignerProvider;
    this.logger = options.logger ?? {
      info: (obj, msg) => console.log(msg, JSON.stringify(obj)),
      warn: (obj, msg) => console.warn(msg, JSON.stringify(obj)),
      error: (obj, msg) => console.error(msg, JSON.stringify(obj)),
    };
    this.onOperationLogWarn =
      options.onOperationLogWarn ??
      ((message, meta) => {
        this.logger.warn(meta ?? {}, `[operation-logger] ${message}`);
      });
    this.operationLogRecorder =
      options.operationLogRecorder ??
      ((input) => recordUserOperationLog(input, { onWarn: this.onOperationLogWarn }));
  }

  /**
   * 容错异步写入用户操作日志：绝不阻塞主请求，写盘失败仅告警不阻断业务
   */
  private emitOperationLog(input: UserOperationLogInput): void {
    try {
      const res = this.operationLogRecorder(input);
      if (res && typeof (res as Promise<unknown>).then === 'function') {
        void (res as Promise<unknown>).catch((err) => {
          this.onOperationLogWarn('异步写入 user_operation_logs 失败（不阻断业务主链路）', {
            operationType: input.operationType,
            userId: input.userId,
            subscriptionId: input.subscriptionId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } catch (err) {
      this.onOperationLogWarn('触发 user_operation_logs 异常（不阻断业务主链路）', {
        operationType: input.operationType,
        userId: input.userId,
        subscriptionId: input.subscriptionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private pickSubscriptionAuditState(sub: SubscriptionDto): Record<string, unknown> {
    return {
      status: sub.status,
      whaleAddress: sub.whaleAddress,
      copyAccountId: sub.copyAccountId,
      copyMode: sub.copyMode,
      fixedMarginUsdc: sub.fixedMarginUsdc,
      proportionalRatio: sub.proportionalRatio,
      maxLeverage: sub.maxLeverage,
      maxSingleMarginRatio: sub.maxSingleMarginRatio,
      stopLossPct: sub.stopLossPct,
      takeProfitPct: sub.takeProfitPct,
      dailyMaxLossPct: sub.dailyMaxLossPct,
      riskPreference: sub.riskPreference,
      decisionEnabled: sub.decisionEnabled,
      allowEarlyReduce: sub.allowEarlyReduce,
    };
  }

  private posKey(subscriptionId: string, coin: string): string {
    return `${subscriptionId}:${coin.toUpperCase()}`;
  }

  /**
   * 解析该订阅在指定币种上的真实执行账户：
   * - 默认走订阅绑定的主账户（主资金账户直连，零子账户、零划转）；
   * - 仅当发生同币种持仓冲突并已派生隔离子账户时，通过 coinAccountRoutes[COIN] 自动路由至隔离子账户。
   */
  private resolveExecutionAccount(
    sub: SubscriptionDto,
    coin: string,
  ): { accountId: string; accountAddress: `0x${string}`; isolated: boolean } {
    const upper = coin.toUpperCase();
    const route = sub.coinAccountRoutes?.[upper];
    if (route) {
      return {
        accountId: route.accountId,
        accountAddress: route.accountAddress.toLowerCase() as `0x${string}`,
        isolated: true,
      };
    }
    return {
      accountId: sub.copyAccountId,
      accountAddress: sub.copyAccountAddress.toLowerCase() as `0x${string}`,
      isolated: false,
    };
  }

  /**
   * 检测在同一物理账户地址下，是否有其他未停止订阅已持有目标币种的未平仓位（同币种冲突）。
   */
  private findConflictingPositionOwner(
    accountAddress: string,
    coin: string,
    excludeSubId: string,
  ): FollowerPositionState | undefined {
    const lowerAddr = accountAddress.toLowerCase();
    const upperCoin = coin.toUpperCase();
    for (const pos of this.followerPositions.values()) {
      if (
        pos.subscriptionId !== excludeSubId &&
        pos.copyAccountAddress.toLowerCase() === lowerAddr &&
        pos.coin.toUpperCase() === upperCoin &&
        Math.abs(pos.szi) > 1e-12
      ) {
        return pos;
      }
    }
    return undefined;
  }

  /** 收集同用户当前所有未停止订阅正在使用的账户 ID（供冲突隔离排除已占冲突账户） */
  private async collectOccupiedAccountIdsForCoin(
    sub: SubscriptionDto,
    coin: string,
  ): Promise<string[]> {
    const upperCoin = coin.toUpperCase();
    const ids = new Set<string>([sub.copyAccountId]);
    for (const pos of this.followerPositions.values()) {
      if (pos.coin.toUpperCase() !== upperCoin || Math.abs(pos.szi) < 1e-12) continue;
      const ownerSub = await this.repo.getSubscriptionById(pos.subscriptionId);
      if (!ownerSub || ownerSub.userId !== sub.userId || ownerSub.network !== sub.network) continue;
      const execAcc = this.resolveExecutionAccount(ownerSub, coin);
      if (execAcc.accountAddress.toLowerCase() === pos.copyAccountAddress.toLowerCase()) {
        ids.add(execAcc.accountId);
      }
    }
    return [...ids];
  }

  private resolveDailyStartEquity(
    network: NetworkMode,
    copyAccountAddress: string,
    observedEquityUsdc: number | undefined,
    timeMs: number,
  ): number | undefined {
    const key = `${network}:${copyAccountAddress.toLowerCase()}`;
    const dayKey = utcDayKey(timeMs);
    const existing = this.dailyStartEquityByAccount.get(key);
    if (existing && existing.dayKey === dayKey) {
      return existing.startEquityUsdc;
    }
    if (
      observedEquityUsdc !== undefined &&
      Number.isFinite(observedEquityUsdc) &&
      observedEquityUsdc > 0
    ) {
      this.dailyStartEquityByAccount.set(key, { dayKey, startEquityUsdc: observedEquityUsdc });
      return observedEquityUsdc;
    }
    return undefined;
  }

  public getFollowerPosition(subscriptionId: string, coin: string): FollowerPositionState | undefined {
    return this.followerPositions.get(this.posKey(subscriptionId, coin));
  }

  public getAllFollowerPositions(): FollowerPositionState[] {
    return [...this.followerPositions.values()];
  }

  public setFollowerPositionForSync(state: FollowerPositionState): void {
    const key = this.posKey(state.subscriptionId, state.coin);
    if (Math.abs(state.szi) < 1e-12) {
      this.followerPositions.delete(key);
    } else {
      this.followerPositions.set(key, state);
    }
  }

  public getLastMutationTime(subscriptionId: string, coin: string): number {
    return this.lastTradeMutationAt.get(this.posKey(subscriptionId, coin)) ?? 0;
  }

  public async getAssetSpec(network: NetworkMode, coin: string): Promise<PerpAssetSpec> {
    const key = `${network}:${coin.toUpperCase()}`;
    const cached = this.assetCache.get(key);
    if (cached) return cached;
    const spec = await this.adapter.resolveAsset(network, coin);
    this.assetCache.set(key, spec);
    return spec;
  }

  private getCachedDecimals(network: NetworkMode, coin: string): number {
    const spec = this.assetCache.get(`${network}:${coin.toUpperCase()}`);
    return spec?.szDecimals ?? 5;
  }

  /**
   * 启动时同步所有活跃订阅的鲸鱼初始持仓、跟单账户持仓和挂单（重启恢复）
   */
  async bootstrap(): Promise<{ activeSubscriptions: number; syncedWhales: number }> {
    const activeSubs = await this.repo.listAllActiveSubscriptions();
    const uniqueWhales = new Map<string, { network: NetworkMode; whaleAddress: `0x${string}` }>();

    for (const sub of activeSubs) {
      const wKey = `${sub.network}:${sub.whaleAddress.toLowerCase()}`;
      if (!uniqueWhales.has(wKey)) {
        uniqueWhales.set(wKey, {
          network: sub.network,
          whaleAddress: sub.whaleAddress as `0x${string}`,
        });
      }
    }

    for (const whale of uniqueWhales.values()) {
      await this.syncWhaleSnapshot(whale.network, whale.whaleAddress);
    }

    for (const sub of activeSubs) {
      await this.syncSubscriptionAccountState(sub);
    }

    this.logger.info(
      { activeSubscriptions: activeSubs.length, syncedWhales: uniqueWhales.size },
      '跟单引擎启动持仓同步完成',
    );
    return { activeSubscriptions: activeSubs.length, syncedWhales: uniqueWhales.size };
  }

  async syncWhaleSnapshot(network: NetworkMode, whaleAddress: `0x${string}`): Promise<void> {
    const snap = await this.adapter.getWhaleSnapshot(network, whaleAddress);
    for (const pos of snap.positions) {
      await this.getAssetSpec(network, pos.coin);
    }
    this.classifier.initWhaleState(
      {
        network,
        whaleAddress,
        timeMs: snap.timeMs,
        positions: snap.positions.map((p) => ({ coin: p.coin, szi: p.szi })),
      },
      (coin) => this.getCachedDecimals(network, coin),
    );
  }

  async syncSubscriptionAccountState(sub: SubscriptionDto): Promise<void> {
    const addr = sub.copyAccountAddress as `0x${string}`;
    const [accountSnap, openOrders] = await Promise.all([
      this.adapter.getAccountSnapshot(sub.network, addr),
      this.adapter.getOpenOrders(sub.network, addr),
    ]);

    this.resolveDailyStartEquity(
      sub.network,
      addr,
      accountSnap.accountValueUsdc,
      accountSnap.timeMs > 0 ? accountSnap.timeMs : Date.now(),
    );

    const slByCoin = new Map<string, number>();
    for (const ord of openOrders) {
      if (ord.isTrigger && ord.reduceOnly) {
        slByCoin.set(ord.coin.toUpperCase(), ord.oid);
      }
    }

    // 清除旧缓存再全量重放当前真实持仓
    const prefix = `${sub.id}:`;
    for (const key of this.followerPositions.keys()) {
      if (key.startsWith(prefix)) {
        this.followerPositions.delete(key);
      }
    }

    for (const pos of accountSnap.positions) {
      if (Math.abs(pos.szi) < 1e-12) continue;
      const upperCoin = pos.coin.toUpperCase();
      this.followerPositions.set(this.posKey(sub.id, upperCoin), {
        subscriptionId: sub.id,
        copyAccountAddress: addr,
        coin: pos.coin,
        szi: pos.szi,
        entryPx: pos.entryPx,
        activeStopLossOid: slByCoin.get(upperCoin) ?? null,
        updatedAtMs: accountSnap.timeMs,
      });
    }
  }

  /**
   * 创建跟单订阅（校验单用户最多 5 个跟单上限，并初始化鲸鱼/账户持仓基线）
   */
  async createSubscription(input: CreateSubscriptionRequest): Promise<SubscriptionDto> {
    if (this.accountSignerProvider && this.config.executionMode === 'real_hl') {
      const signer = await this.accountSignerProvider.getCopyAccountSigner(input.copyAccountId);
      if (signer.copyAccountAddress.toLowerCase() !== input.copyAccountAddress.toLowerCase()) {
        throw new AppError(
          'FORBIDDEN',
          'copyAccountAddress 与 copyAccountId 绑定地址不匹配，拒绝创建订阅',
          403,
        );
      }
      if (signer.userId && signer.userId !== input.userId) {
        throw new AppError(
          'FORBIDDEN',
          '该跟单账户不属于当前用户，拒绝越权创建订阅',
          403,
        );
      }
    }

    const activeCount = await this.repo.countNonStoppedSubscriptionsByUser(
      input.userId,
      input.network,
    );
    if (activeCount >= this.config.maxSubscriptionsPerUser) {
      throw new AppError(
        'POLICY_VIOLATION',
        `单用户最多同时开启 ${this.config.maxSubscriptionsPerUser} 个跟单订阅`,
        400,
      );
    }

    const sub = await this.repo.createSubscription(input);
    const whaleAddr = sub.whaleAddress as `0x${string}`;
    if (!this.classifier.hasInitialized(sub.network, whaleAddr)) {
      await this.syncWhaleSnapshot(sub.network, whaleAddr);
    }
    await this.syncSubscriptionAccountState(sub);

    this.emitOperationLog({
      userId: sub.userId,
      copyAccountAddress: sub.copyAccountAddress,
      subscriptionId: sub.id,
      network: sub.network,
      operationType: 'subscribe_koi',
      targetEntityType: 'subscription',
      targetEntityId: sub.id,
      beforeState: { activeSubscriptionCount: activeCount },
      afterState: this.pickSubscriptionAuditState(sub),
      context: {
        whaleAddress: sub.whaleAddress,
        executionMode: this.config.executionMode,
      },
    });

    return sub;
  }

  async updateSubscription(
    id: string,
    patch: UpdateSubscriptionRequest,
  ): Promise<SubscriptionDto> {
    const before = await this.repo.getSubscriptionById(id);
    if (!before) {
      throw new AppError('NOT_FOUND', `未找到订阅 ${id}`, 404);
    }

    const updated = await this.repo.updateSubscription(id, patch);
    if (!updated) {
      throw new AppError('NOT_FOUND', `未找到订阅 ${id}`, 404);
    }

    const changedKeys = (Object.keys(patch) as Array<keyof UpdateSubscriptionRequest>).filter(
      (k) => patch[k] !== undefined && before[k] !== updated[k],
    );
    const baseLog = {
      userId: updated.userId,
      copyAccountAddress: updated.copyAccountAddress,
      subscriptionId: updated.id,
      network: updated.network,
    };
    let emitted = 0;

    if (patch.status !== undefined && patch.status !== before.status) {
      const statusOp =
        patch.status === 'paused'
          ? 'pause_sub'
          : patch.status === 'active'
            ? 'resume_sub'
            : 'unsubscribe_koi';
      this.emitOperationLog({
        ...baseLog,
        operationType: statusOp,
        targetEntityType: 'subscription',
        targetEntityId: updated.id,
        beforeState: { status: before.status },
        afterState: { status: updated.status },
        context: { whaleAddress: updated.whaleAddress, changedKeys },
      });
      emitted += 1;
    }

    const strategyChanged =
      (patch.decisionEnabled !== undefined && patch.decisionEnabled !== before.decisionEnabled) ||
      (patch.allowEarlyReduce !== undefined && patch.allowEarlyReduce !== before.allowEarlyReduce);
    if (strategyChanged) {
      this.emitOperationLog({
        ...baseLog,
        operationType: 'toggle_strategy',
        targetEntityType: 'strategy',
        targetEntityId: updated.id,
        beforeState: {
          decisionEnabled: before.decisionEnabled,
          allowEarlyReduce: before.allowEarlyReduce,
        },
        afterState: {
          decisionEnabled: updated.decisionEnabled,
          allowEarlyReduce: updated.allowEarlyReduce,
        },
        context: { whaleAddress: updated.whaleAddress, changedKeys },
      });
      emitted += 1;
    }

    const riskKeys: Array<keyof UpdateSubscriptionRequest> = [
      'copyMode',
      'fixedMarginUsdc',
      'maxLeverage',
      'stopLossPct',
      'takeProfitPct',
      'riskPreference',
    ];
    const riskChangedKeys = riskKeys.filter(
      (k) => patch[k] !== undefined && before[k] !== updated[k],
    );
    if (riskChangedKeys.length > 0) {
      const beforeRisk: Record<string, unknown> = {};
      const afterRisk: Record<string, unknown> = {};
      for (const k of riskChangedKeys) {
        beforeRisk[k] = before[k];
        afterRisk[k] = updated[k];
      }
      this.emitOperationLog({
        ...baseLog,
        operationType: 'update_risk_params',
        targetEntityType: 'subscription',
        targetEntityId: updated.id,
        beforeState: beforeRisk,
        afterState: afterRisk,
        context: { whaleAddress: updated.whaleAddress, changedKeys: riskChangedKeys },
      });
      emitted += 1;
    }

    if (emitted === 0) {
      const fallbackOp =
        patch.status === 'paused'
          ? 'pause_sub'
          : patch.status === 'active'
            ? 'resume_sub'
            : patch.status === 'stopped'
              ? 'unsubscribe_koi'
              : patch.decisionEnabled !== undefined || patch.allowEarlyReduce !== undefined
                ? 'toggle_strategy'
                : 'update_risk_params';
      this.emitOperationLog({
        ...baseLog,
        operationType: fallbackOp,
        targetEntityType: fallbackOp === 'toggle_strategy' ? 'strategy' : 'subscription',
        targetEntityId: updated.id,
        beforeState: this.pickSubscriptionAuditState(before),
        afterState: this.pickSubscriptionAuditState(updated),
        context: { whaleAddress: updated.whaleAddress, changedKeys, idempotentUpdate: true },
      });
    }

    return updated;
  }

  /**
   * 一键停止跟单并平掉当前所有仓位、撤销全部止损挂单
   */
  async stopSubscription(id: string): Promise<StopSubscriptionResult> {
    const existing = await this.repo.getSubscriptionById(id);
    if (!existing) {
      throw new AppError('NOT_FOUND', `未找到订阅 ${id}`, 404);
    }

    const stoppedSub = (await this.repo.updateSubscription(id, { status: 'stopped' }))!;
    const addr = stoppedSub.copyAccountAddress as `0x${string}`;

    // 判断主账户是否仍被同用户其他未停止订阅共享：
    // - 共享时仅平掉本订阅自己认领的持仓与本订阅独享的冲突隔离子账户，绝不误伤其他活跃锦鲤仓位！
    const userSubs = await this.repo.listSubscriptions({
      userId: stoppedSub.userId,
      network: stoppedSub.network,
      limit: 200,
      offset: 0,
    });
    const otherActiveOnPrimary = userSubs.items.filter(
      (s) =>
        s.id !== stoppedSub.id &&
        s.status !== 'stopped' &&
        s.copyAccountAddress.toLowerCase() === addr.toLowerCase(),
    );
    const isPrimaryShared = otherActiveOnPrimary.length > 0;

    let canceledOrderCount = 0;
    const closedOrders: OrderDto[] = [];
    const mids = await this.adapter.getAllMids(stoppedSub.network).catch(() => ({} as Record<string, string>));

    const closePositionOnAccount = async (params: {
      accountId: string;
      accountAddress: `0x${string}`;
      coin: string;
      szi: number;
      entryPx: number;
      reason: string;
    }) => {
      const asset = await this.getAssetSpec(stoppedSub.network, params.coin);
      const isBuyToClose = params.szi < 0;
      const closeSide = isBuyToClose ? 'buy' : 'sell';
      const refPx = Number(mids[params.coin] ?? mids[params.coin.toUpperCase()] ?? params.entryPx);
      const safeRefPx = Number.isFinite(refPx) && refPx > 0 ? refPx : params.entryPx;
      const closeCalc = calculateReduceOrCloseSize({
        followerPosSzi: params.szi,
        whalePrevPos: 1,
        whaleFillSz: 1,
        isFullClose: true,
        szDecimals: asset.szDecimals,
      });
      if (!closeCalc) return;

      const { signal } = await this.repo.insertSignalIdempotent({
        network: stoppedSub.network,
        whaleAddress: stoppedSub.whaleAddress as `0x${string}`,
        coin: params.coin,
        signalType: 'close',
        side: closeSide,
        whalePx: String(safeRefPx),
        whaleSz: closeCalc.szStr,
        sourceTid: Date.now() * 1000 + Math.floor(Math.random() * 1000),
        signalTimeMs: Date.now(),
        rawPayload: { reason: params.reason, subscriptionId: stoppedSub.id },
      });

      const protectedPx = calculateProtectedLimitPrice({
        refPx: safeRefPx,
        isBuy: isBuyToClose,
        slippageBps: this.config.closeSlippageBps,
        szDecimals: asset.szDecimals,
      });

      const execOutcome = await this.executeIocOrderAndPersist({
        sub: stoppedSub,
        signal,
        action: 'close',
        coin: params.coin,
        side: closeSide,
        limitPxStr: protectedPx.pxStr,
        szStr: closeCalc.szStr,
        reduceOnly: true,
        simFillPx: String(safeRefPx),
        execAccountOverride: {
          accountId: params.accountId,
          accountAddress: params.accountAddress,
        },
      });
      closedOrders.push(execOutcome.order);

      this.emitOperationLog({
        userId: stoppedSub.userId,
        copyAccountAddress: params.accountAddress,
        subscriptionId: stoppedSub.id,
        network: stoppedSub.network,
        operationType: 'manual_close',
        targetEntityType: 'position',
        targetEntityId: `${stoppedSub.id}:${params.coin}`,
        beforeState: {
          coin: params.coin,
          szi: params.szi,
          entryPx: params.entryPx,
        },
        afterState: {
          orderId: execOutcome.order.id,
          side: execOutcome.order.side,
          sz: execOutcome.order.sz,
          limitPx: execOutcome.order.limitPx,
          status: execOutcome.order.status,
          filledSz: execOutcome.filledSz,
        },
        context: {
          whaleAddress: stoppedSub.whaleAddress,
          reason: params.reason,
        },
      });

      this.followerPositions.delete(this.posKey(stoppedSub.id, params.coin));
    };

    // 1) 处理主账户：独占时全撤全平；共享时仅平掉归属本订阅的认领仓位与对应止损单
    let primaryOpenOrderCount = 0;
    let primaryClosedPosCount = 0;
    const [openOrders, accountSnap] = await Promise.all([
      this.adapter.getOpenOrders(stoppedSub.network, addr),
      this.adapter.getAccountSnapshot(stoppedSub.network, addr),
    ]);
    primaryOpenOrderCount = openOrders.length;

    if (!isPrimaryShared) {
      if (openOrders.length > 0) {
        await this.adapter.cancelOrders({
          network: stoppedSub.network,
          copyAccountId: stoppedSub.copyAccountId,
          copyAccountAddress: addr,
          items: openOrders.map((o) => ({ coin: o.coin, oid: o.oid })),
        });
        canceledOrderCount += openOrders.length;
      }
      const activePositions = accountSnap.positions.filter((p) => Math.abs(p.szi) >= 1e-12);
      primaryClosedPosCount = activePositions.length;
      for (const pos of activePositions) {
        await closePositionOnAccount({
          accountId: stoppedSub.copyAccountId,
          accountAddress: addr,
          coin: pos.coin,
          szi: pos.szi,
          entryPx: pos.entryPx,
          reason: 'manual_stop_subscription',
        });
      }
    } else {
      const ownedPrimaryPositions = [...this.followerPositions.values()].filter(
        (p) =>
          p.subscriptionId === stoppedSub.id &&
          p.copyAccountAddress.toLowerCase() === addr.toLowerCase() &&
          Math.abs(p.szi) >= 1e-12,
      );
      primaryClosedPosCount = ownedPrimaryPositions.length;
      for (const owned of ownedPrimaryPositions) {
        if (owned.activeStopLossOid !== null) {
          await this.adapter
            .cancelOrders({
              network: stoppedSub.network,
              copyAccountId: stoppedSub.copyAccountId,
              copyAccountAddress: addr,
              items: [{ coin: owned.coin, oid: owned.activeStopLossOid }],
            })
            .catch(() => undefined);
          canceledOrderCount += 1;
        }
        await closePositionOnAccount({
          accountId: stoppedSub.copyAccountId,
          accountAddress: addr,
          coin: owned.coin,
          szi: owned.szi,
          entryPx: owned.entryPx,
          reason: 'manual_stop_subscription_shared',
        });
      }
    }

    // 2) 处理本订阅按需派生的冲突隔离子账户（平仓 + 回收闲置资金至主资金账户）
    const routes = stoppedSub.coinAccountRoutes ?? {};
    for (const [routeCoin, route] of Object.entries(routes)) {
      const isoAddr = route.accountAddress.toLowerCase() as `0x${string}`;
      const [isoOrders, isoSnap] = await Promise.all([
        this.adapter.getOpenOrders(stoppedSub.network, isoAddr).catch(() => []),
        this.adapter.getAccountSnapshot(stoppedSub.network, isoAddr).catch(() => null),
      ]);
      const matchingOrders = isoOrders.filter((o) => o.coin.toUpperCase() === routeCoin.toUpperCase());
      if (matchingOrders.length > 0) {
        await this.adapter
          .cancelOrders({
            network: stoppedSub.network,
            copyAccountId: route.accountId,
            copyAccountAddress: isoAddr,
            items: matchingOrders.map((o) => ({ coin: o.coin, oid: o.oid })),
          })
          .catch(() => undefined);
        canceledOrderCount += matchingOrders.length;
      }
      const isoPos = isoSnap?.positions.find(
        (p) => p.coin.toUpperCase() === routeCoin.toUpperCase() && Math.abs(p.szi) >= 1e-12,
      );
      if (isoPos) {
        await closePositionOnAccount({
          accountId: route.accountId,
          accountAddress: isoAddr,
          coin: isoPos.coin,
          szi: isoPos.szi,
          entryPx: isoPos.entryPx,
          reason: 'manual_stop_subscription_isolated',
        });
      }
      if (this.accountSignerProvider?.reclaimIsolatedAccount) {
        await this.accountSignerProvider
          .reclaimIsolatedAccount({ accountId: route.accountId, userId: stoppedSub.userId })
          .catch(() => undefined);
      }
    }
    if (Object.keys(routes).length > 0) {
      await this.repo.updateSubscriptionCoinRoutes(stoppedSub.id, {});
      stoppedSub.coinAccountRoutes = {};
    }

    this.emitOperationLog({
      userId: stoppedSub.userId,
      copyAccountAddress: stoppedSub.copyAccountAddress,
      subscriptionId: stoppedSub.id,
      network: stoppedSub.network,
      operationType: 'unsubscribe_koi',
      targetEntityType: 'subscription',
      targetEntityId: stoppedSub.id,
      beforeState: {
        status: existing.status,
        openOrderCount: primaryOpenOrderCount,
        openPositionCount: primaryClosedPosCount,
      },
      afterState: {
        status: stoppedSub.status,
        canceledOrderCount,
        closedOrderCount: closedOrders.length,
        closedCoins: closedOrders.map((o) => o.coin),
        sharedPrimary: isPrimaryShared,
      },
      context: {
        whaleAddress: stoppedSub.whaleAddress,
        reason: 'manual_stop_subscription',
      },
    });

    return {
      subscription: stoppedSub,
      canceledOrderCount,
      closedOrders,
    };
  }

  /**
   * 核心入口：处理单笔鲸鱼成交事件
   */
  async processWhaleFill(
    fill: WhaleFillEvent,
    options?: {
      ignoreStateTime?: boolean;
      skipSubscribeCheck?: boolean;
      historical?: HistoricalReplayContext;
    },
  ): Promise<ProcessFillResult> {
    const subs = await this.repo.listActiveSubscriptionsByWhale(fill.network, fill.whaleAddress);
    if (subs.length === 0 && !options?.skipSubscribeCheck) {
      return {
        classified: null,
        signal: null,
        duplicateSignal: false,
        executedSubscriptionIds: [],
        generatedOrders: [],
      };
    }

    const whaleAddr = fill.whaleAddress.toLowerCase() as `0x${string}`;
    if (!this.classifier.hasInitialized(fill.network, whaleAddr)) {
      await this.syncWhaleSnapshot(fill.network, whaleAddr);
    }

    const asset = await this.getAssetSpec(fill.network, fill.coin);
    const classified = this.classifier.classifyFill(
      fill,
      (c) => (c.toUpperCase() === asset.coin.toUpperCase() ? asset.szDecimals : this.getCachedDecimals(fill.network, c)),
      { ignoreStateTime: options?.ignoreStateTime },
    );

    if (!classified) {
      return {
        classified: null,
        signal: null,
        duplicateSignal: false,
        executedSubscriptionIds: [],
        generatedOrders: [],
      };
    }

    const { signal, inserted } = await this.repo.insertSignalIdempotent({
      network: classified.network,
      whaleAddress: classified.whaleAddress,
      coin: classified.coin,
      signalType: classified.signalType,
      side: classified.side,
      whalePx: classified.whalePx,
      whaleSz: classified.whaleSz,
      sourceTid: classified.sourceTid,
      signalTimeMs: classified.signalTimeMs,
      rawPayload: classified.rawPayload,
    });

    if (!inserted) {
      return {
        classified,
        signal,
        duplicateSignal: true,
        executedSubscriptionIds: [],
        generatedOrders: [],
      };
    }

    const shuffledSubs = shuffleSubscriptions(subs);
    const executedSubscriptionIds: string[] = [];
    const generatedOrders: OrderDto[] = [];

    for (const sub of shuffledSubs) {
      const orders = await this.executeSignalForSubscription(
        sub,
        signal,
        classified,
        asset,
        options?.historical,
      );
      if (orders.length > 0) {
        executedSubscriptionIds.push(sub.id);
        generatedOrders.push(...orders);
      }
    }

    return {
      classified,
      signal,
      duplicateSignal: false,
      executedSubscriptionIds,
      generatedOrders,
    };
  }

  private async executeSignalForSubscription(
    sub: SubscriptionDto,
    signal: SignalDto,
    classified: ClassifiedSignal,
    asset: PerpAssetSpec,
    historical: HistoricalReplayContext | undefined,
  ): Promise<OrderDto[]> {
    const isDecoupled = sub.decoupledCoins.includes(classified.coin.toUpperCase());
    const orders: OrderDto[] = [];

    // ------------------------------------------------------------------------
    // 分支 1：减仓 / 平仓 —— 【硬性底线】绝不调用 decision-service，直接执行
    // ------------------------------------------------------------------------
    if (classified.signalType === 'reduce' || classified.signalType === 'close') {
      const closeOrder = await this.executeCloseOrReduceLeg({
        sub,
        signal,
        asset,
        whalePrevPos: classified.prevPos,
        whaleFillSz: Number(classified.whaleSz),
        whalePx: Number(classified.whalePx),
        isFullClose: classified.signalType === 'close',
        reportAction: classified.signalType,
        historical,
      });
      if (closeOrder) orders.push(closeOrder);
      return orders;
    }

    // ------------------------------------------------------------------------
    // 分支 2：反手（flip）—— 自动拆分为【先平仓（不调决策）】+【后开仓（调决策）】
    // ------------------------------------------------------------------------
    if (classified.signalType === 'flip') {
      const currentPos = await this.ensureFollowerPosition(sub, classified.coin);
      const newIsBuy = classified.side === 'buy';
      const hasOppositePos =
        currentPos &&
        Math.abs(currentPos.szi) > 1e-12 &&
        Math.sign(currentPos.szi) !== (newIsBuy ? 1 : -1);

      if (hasOppositePos) {
        const closeOrder = await this.executeCloseOrReduceLeg({
          sub,
          signal,
          asset,
          whalePrevPos: classified.prevPos,
          whaleFillSz: Math.abs(classified.prevPos),
          whalePx: Number(classified.whalePx),
          isFullClose: true,
          reportAction: 'close',
          historical,
        });
        if (closeOrder) {
          orders.push(closeOrder);
          const remaining = this.getFollowerPosition(sub.id, classified.coin);
          if (remaining && Math.abs(remaining.szi) > 1e-9) {
            this.logger.warn(
              { subscriptionId: sub.id, coin: classified.coin, remainingSzi: remaining.szi },
              '反手平仓段未完全平净，中止反向开仓段以防冲突',
            );
            return orders;
          }
        }
      }

      if (isDecoupled) {
        this.logger.info(
          { subscriptionId: sub.id, coin: classified.coin },
          '该币种已脱钩，反手仅执行平仓，跳过反向开仓',
        );
        return orders;
      }

      // 反手第二段：开反向新仓（按 open 走决策门控）
      const openOrders = await this.executeOpenOrAddLeg({
        sub,
        signal,
        classified,
        asset,
        action: 'open',
        isBuy: newIsBuy,
        whalePx: Number(classified.whalePx),
        whaleSz: Math.abs(classified.nextPos),
        historical,
      });
      orders.push(...openOrders);
      return orders;
    }

    // ------------------------------------------------------------------------
    // 分支 3：开仓（open）/ 加仓（add）
    // ------------------------------------------------------------------------
    if (isDecoupled && classified.signalType === 'add') {
      this.logger.info(
        { subscriptionId: sub.id, coin: classified.coin },
        '该币种已脱钩，只跟平不跟加，跳过加仓',
      );
      return orders;
    }

    const openOrders = await this.executeOpenOrAddLeg({
      sub,
      signal,
      classified,
      asset,
      action: classified.signalType,
      isBuy: classified.side === 'buy',
      whalePx: Number(classified.whalePx),
      whaleSz: Number(classified.whaleSz),
      historical,
    });
    orders.push(...openOrders);
    return orders;
  }

  private async ensureFollowerPosition(
    sub: SubscriptionDto,
    coin: string,
  ): Promise<FollowerPositionState | undefined> {
    const cached = this.getFollowerPosition(sub.id, coin);
    if (cached) return cached;

    const execAcc = this.resolveExecutionAccount(sub, coin);
    // 防止在共享账户上把其他订阅已认领的同币持仓误认成当前订阅
    if (this.findConflictingPositionOwner(execAcc.accountAddress, coin, sub.id)) {
      return undefined;
    }

    const snap = await this.adapter.getAccountSnapshot(sub.network, execAcc.accountAddress);
    const pos = snap.positions.find((p) => p.coin.toUpperCase() === coin.toUpperCase());
    if (!pos || Math.abs(pos.szi) < 1e-12) return undefined;

    const state: FollowerPositionState = {
      subscriptionId: sub.id,
      copyAccountAddress: execAcc.accountAddress,
      coin: pos.coin,
      szi: pos.szi,
      entryPx: pos.entryPx,
      activeStopLossOid: null,
      updatedAtMs: snap.timeMs,
    };
    this.setFollowerPositionForSync(state);
    return state;
  }

  /**
   * 执行减仓或平仓段（硬性隔离：此方法内部不存在任何 decisionEvaluator 引用）
   */
  private async executeCloseOrReduceLeg(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    asset: PerpAssetSpec;
    whalePrevPos: number;
    whaleFillSz: number;
    whalePx: number;
    isFullClose: boolean;
    reportAction: 'reduce' | 'close';
    historical: HistoricalReplayContext | undefined;
  }): Promise<OrderDto | null> {
    const {
      sub,
      signal,
      asset,
      whalePrevPos,
      whaleFillSz,
      whalePx,
      isFullClose,
      reportAction,
      historical,
    } = params;

    const currentPos = await this.ensureFollowerPosition(sub, signal.coin);
    if (!currentPos || Math.abs(currentPos.szi) < 1e-12) {
      return null;
    }

    const closeCalc = calculateReduceOrCloseSize({
      followerPosSzi: currentPos.szi,
      whalePrevPos,
      whaleFillSz,
      isFullClose,
      szDecimals: asset.szDecimals,
    });
    if (!closeCalc) return null;

    const execAcc = this.resolveExecutionAccount(sub, signal.coin);

    // 无论减仓或全平，先撤销旧止损单，避免平仓后孤儿止损单触发或数量不匹配
    if (currentPos.activeStopLossOid !== null) {
      try {
        await this.adapter.cancelOrders({
          network: sub.network,
          copyAccountId: execAcc.accountId,
          copyAccountAddress: execAcc.accountAddress,
          items: [{ coin: signal.coin, oid: currentPos.activeStopLossOid }],
        });
        currentPos.activeStopLossOid = null;
      } catch (err) {
        this.logger.warn(
          { subscriptionId: sub.id, oid: currentPos.activeStopLossOid, error: String(err) },
          '撤销旧止损单失败，继续优先执行平仓',
        );
      }
    }

    const isBuy = closeCalc.side === 'buy';
    // 历史回放只用该笔历史成交价定价，不读取当前盘口
    let liveMid = 0;
    if (!historical) {
      try {
        const mids = await this.adapter.getAllMids(sub.network);
        liveMid = Number(mids[signal.coin] ?? mids[signal.coin.toUpperCase()] ?? 0);
      } catch {
        liveMid = 0;
      }
    }
    const refPx = Number.isFinite(liveMid) && liveMid > 0 ? liveMid : whalePx;

    const protectedPx = calculateProtectedLimitPrice({
      refPx,
      isBuy,
      slippageBps: this.config.closeSlippageBps,
      szDecimals: asset.szDecimals,
    });

    const execOutcome = await this.executeIocOrderAndPersist({
      sub,
      signal,
      action: reportAction,
      coin: signal.coin,
      side: closeCalc.side,
      limitPxStr: protectedPx.pxStr,
      szStr: closeCalc.szStr,
      reduceOnly: true,
      simFillPx: String(refPx),
      execAccountOverride: execAcc,
    });

    const order = execOutcome.order;
    const actualFilledSz = execOutcome.filledSz;

    if ((order.status === 'filled' || order.status === 'partial') && actualFilledSz > 0) {
      const signedDelta = isBuy ? actualFilledSz : -actualFilledSz;
      const nextSzi = Number((currentPos.szi + signedDelta).toFixed(asset.szDecimals));
      const cleanNext = Math.abs(nextSzi) < 10 ** -asset.szDecimals ? 0 : nextSzi;
      this.lastTradeMutationAt.set(this.posKey(sub.id, signal.coin), Date.now());

      if (cleanNext === 0) {
        this.followerPositions.delete(this.posKey(sub.id, signal.coin));
        // 若本次平净的是按需派生的冲突隔离子账户，清除路由并在空仓后异步划回闲置资金至主资金账户
        if (execAcc.isolated) {
          const nextRoutes = { ...(sub.coinAccountRoutes ?? {}) };
          delete nextRoutes[signal.coin.toUpperCase()];
          await this.repo.updateSubscriptionCoinRoutes(sub.id, nextRoutes);
          sub.coinAccountRoutes = nextRoutes;
          if (this.accountSignerProvider?.reclaimIsolatedAccount) {
            const hasOtherOnIso = [...this.followerPositions.values()].some(
              (p) =>
                p.copyAccountAddress.toLowerCase() === execAcc.accountAddress.toLowerCase() &&
                Math.abs(p.szi) > 1e-12,
            );
            if (!hasOtherOnIso) {
              void this.accountSignerProvider
                .reclaimIsolatedAccount({ accountId: execAcc.accountId, userId: sub.userId })
                .catch((err) => {
                  this.logger.warn(
                    { subscriptionId: sub.id, accountId: execAcc.accountId, error: String(err) },
                    '冲突隔离子账户平仓后回收资金失败（可稍后重试）',
                  );
                });
            }
          }
        }
      } else {
        currentPos.szi = cleanNext;
        currentPos.updatedAtMs = Date.now();
        // 减仓或部分成交后仍有残余持仓，按真实剩余规模重挂原生止损单
        await this.attachStopLossOrder({
          sub,
          signal,
          asset,
          positionState: currentPos,
          entryPx: currentPos.entryPx > 0 ? currentPos.entryPx : refPx,
          execAccountOverride: execAcc,
        });
      }
    }

    return order;
  }

  /**
   * 执行开仓或加仓段（允许且仅在此处调用 decisionEvaluator）
   */
  private async executeOpenOrAddLeg(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    classified: ClassifiedSignal;
    asset: PerpAssetSpec;
    action: 'open' | 'add';
    isBuy: boolean;
    whalePx: number;
    whaleSz: number;
    historical: HistoricalReplayContext | undefined;
  }): Promise<OrderDto[]> {
    const { sub, signal, classified, asset, action, isBuy, whalePx, whaleSz, historical } = params;
    const generated: OrderDto[] = [];

    // 0. 陈旧信号保护：实盘开/加仓信号超过 maxSignalAgeMs 不再追单（积压 / PEL 补消费时必然出现）；
    //    减/平仓不走此分支，照常执行；历史回放按自身 asOfMs 决策，不受此限
    if (!historical) {
      const signalAgeMs = Date.now() - signal.signalTimeMs;
      if (signalAgeMs > this.config.maxSignalAgeMs) {
        this.logger.warn(
          {
            subscriptionId: sub.id,
            signalId: signal.id,
            coin: signal.coin,
            action,
            signalTimeMs: signal.signalTimeMs,
            signalAgeMs,
            maxSignalAgeMs: this.config.maxSignalAgeMs,
            reason: 'stale_signal',
          },
          '信号已陈旧（超过最大信号年龄），跳过本次开/加仓',
        );
        return generated;
      }
    }

    // 1. 决策门控（仅在开仓/加仓且订阅启用决策时调用；无延迟预算，决策不可用时 client 返回保守 skip，绝不绕过模型下单）
    let decisionOutcome: DecisionOutcome = {
      called: false,
      degraded: false,
      action: 'follow',
      sizeMultiplier: 1.0,
      riskLevel: 2,
      reason: 'decision_disabled',
      latencyMs: 0,
    };

    let cachedWhaleSnap: Awaited<ReturnType<ExecutionAdapter['getWhaleSnapshot']>> | undefined;
    let cachedAccountSnap: AccountChainSnapshot | undefined;

    if (sub.decisionEnabled) {
      const decisionAsOfMs = Math.trunc(historical ? historical.decisionAsOfMs : Date.now());

      // 并发预取跟单账户实时快照（用于真实组装 portfolioContext）与锦鲤持仓快照（仅实盘提取真实 whaleLeverage）；
      // 历史回放不读取锦鲤当前账户快照。tier / status 无真实来源，不传（禁止伪造）。
      const [prefetchedAccountSnap, prefetchedWhaleSnap] = await Promise.all([
        this.adapter
          .getAccountSnapshot(sub.network, sub.copyAccountAddress as `0x${string}`)
          .catch(() => undefined),
        !historical
          ? this.adapter
              .getWhaleSnapshot(sub.network, sub.whaleAddress as `0x${string}`)
              .catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      cachedAccountSnap = prefetchedAccountSnap;
      cachedWhaleSnap = prefetchedWhaleSnap;

      let whaleLeverage: number | undefined;
      if (!historical) {
        const whalePos = cachedWhaleSnap?.positions.find(
          (p) =>
            p.coin.toUpperCase() === signal.coin.toUpperCase() &&
            Math.sign(p.szi) === (isBuy ? 1 : -1),
        );
        if (whalePos && Number.isFinite(whalePos.leverageValue) && whalePos.leverageValue > 0) {
          whaleLeverage = whalePos.leverageValue;
        }
      }

      const dayStartEquityUsdc = this.resolveDailyStartEquity(
        sub.network,
        sub.copyAccountAddress,
        cachedAccountSnap?.accountValueUsdc,
        decisionAsOfMs,
      );
      const portfolioContext = buildLivePortfolioContext({
        accountSnap: cachedAccountSnap,
        sub,
        coin: signal.coin,
        isBuy,
        dayStartEquityUsdc,
        maxDecisionMultiplier: this.config.maxDecisionMultiplier,
      });

      const signalTimeMs =
        Number.isFinite(signal.signalTimeMs) && signal.signalTimeMs > 0
          ? Math.trunc(signal.signalTimeMs)
          : undefined;
      const tid =
        Number.isFinite(classified.sourceTid) && classified.sourceTid >= 0
          ? classified.sourceTid
          : undefined;
      const rawOid = classified.rawPayload.oid;
      const oid =
        (typeof rawOid === 'number' && Number.isFinite(rawOid)) ||
        (typeof rawOid === 'string' && rawOid.trim().length > 0)
          ? rawOid
          : undefined;
      const startPosition = Number.isFinite(classified.prevPos) ? classified.prevPos : undefined;
      const rawDir =
        typeof classified.rawPayload.dir === 'string' && classified.rawPayload.dir.trim().length > 0
          ? classified.rawPayload.dir.trim()
          : typeof classified.rawPayload.expectedDir === 'string' &&
              classified.rawPayload.expectedDir.trim().length > 0
            ? classified.rawPayload.expectedDir.trim()
            : undefined;

      decisionOutcome = await this.decisionEvaluator.evaluateOpenOrAdd({
        signalId: signal.id,
        network: sub.network,
        whaleAddress: sub.whaleAddress,
        coin: signal.coin,
        action,
        side: isBuy ? 'buy' : 'sell',
        whalePx: String(whalePx),
        whaleSz: String(whaleSz),
        ...(whaleLeverage !== undefined ? { whaleLeverage } : {}),
        riskPreference: sub.riskPreference,
        ...(signalTimeMs !== undefined ? { signalTimeMs } : {}),
        // 决策时刻 t：实盘为发起决策时的当前时刻，历史回放为历史时刻
        asOfMs: decisionAsOfMs,
        userId: sub.userId,
        subscriptionId: sub.id,
        ...(tid !== undefined ? { tid } : {}),
        ...(oid !== undefined ? { oid } : {}),
        ...(startPosition !== undefined ? { startPosition } : {}),
        ...(rawDir !== undefined ? { dir: rawDir } : {}),
        portfolioContext,
      });

      if (decisionOutcome.action === 'skip') {
        this.logger.info(
          { subscriptionId: sub.id, signalId: signal.id, coin: signal.coin, reason: decisionOutcome.reason },
          '决策服务判定跳过本次开/加仓',
        );
        return generated;
      }
    }

    // 1.5 按需冲突隔离检查：默认直连主账户（0 子账户、0 划转）；
    //     仅当同一物理账户下存在其他未停止订阅正持有该 coin 仓位时，按需派生/复用隔离子账户防止仓位抵消
    let execAcc = this.resolveExecutionAccount(sub, signal.coin);
    let activeAccountSnap = cachedAccountSnap;
    const conflictOwner =
      action === 'open' && !execAcc.isolated
        ? this.findConflictingPositionOwner(execAcc.accountAddress, signal.coin, sub.id)
        : undefined;

    if (conflictOwner) {
      if (!this.accountSignerProvider?.isolateConflictAccount) {
        this.logger.warn(
          {
            subscriptionId: sub.id,
            conflictOwnerSubscriptionId: conflictOwner.subscriptionId,
            coin: signal.coin,
          },
          '检测到同币种持仓冲突但未配置冲突隔离器，保守跳过以防仓位抵消',
        );
        return generated;
      }
      try {
        const excludeAccountIds = await this.collectOccupiedAccountIdsForCoin(sub, signal.coin);
        const neededMarginUsdc =
          sub.copyMode === 'fixed_amount' ? Math.max(10, Number(sub.fixedMarginUsdc) || 20) : 25;
        const isolated = await this.accountSignerProvider.isolateConflictAccount({
          userId: sub.userId,
          network: sub.network,
          coin: signal.coin,
          neededMarginUsdc,
          excludeAccountIds,
        });
        const upperCoin = signal.coin.toUpperCase();
        const nextRoutes: NonNullable<SubscriptionDto['coinAccountRoutes']> = {
          ...(sub.coinAccountRoutes ?? {}),
          [upperCoin]: {
            accountId: isolated.copyAccount.id,
            accountAddress: isolated.copyAccount.address,
            isolatedAt: new Date().toISOString(),
            reason: `conflict_with_sub:${conflictOwner.subscriptionId}`,
          },
        };
        await this.repo.updateSubscriptionCoinRoutes(sub.id, nextRoutes);
        sub.coinAccountRoutes = nextRoutes;
        execAcc = {
          accountId: isolated.copyAccount.id,
          accountAddress: isolated.copyAccount.address,
          isolated: true,
        };
        activeAccountSnap = undefined;
        this.logger.info(
          {
            subscriptionId: sub.id,
            conflictOwnerSubscriptionId: conflictOwner.subscriptionId,
            coin: signal.coin,
            isolatedAccountAddress: execAcc.accountAddress,
            reused: isolated.reused,
            transferredUsdc: isolated.transferredUsdc,
          },
          '检测到同币种持仓冲突，已自动按需路由至隔离子账户',
        );
      } catch (err) {
        this.logger.warn(
          {
            subscriptionId: sub.id,
            coin: signal.coin,
            err: err instanceof Error ? err.message : String(err),
          },
          '按需冲突隔离失败，保守跳过本笔开仓以防同账户抵消',
        );
        return generated;
      }
    }

    // 2. 获取实时盘口中间价、执行账户可用资金与鲸鱼账户估值
    //    历史回放：不读当前 allMids（定价用历史成交价），不读鲸鱼当前估值（按比例模式回退为固定保证金口径）；
    //    跟单账户为回放沙箱内的模拟账本
    const [mids, accountSnap, whaleSnap] = await Promise.all([
      historical
        ? Promise.resolve({} as Record<string, string>)
        : this.adapter.getAllMids(sub.network).catch(() => ({} as Record<string, string>)),
      activeAccountSnap !== undefined && execAcc.accountAddress === sub.copyAccountAddress.toLowerCase()
        ? Promise.resolve(activeAccountSnap)
        : this.adapter.getAccountSnapshot(sub.network, execAcc.accountAddress),
      sub.copyMode === 'proportional' && !historical
        ? cachedWhaleSnap !== undefined
          ? Promise.resolve(cachedWhaleSnap)
          : this.adapter.getWhaleSnapshot(sub.network, sub.whaleAddress as `0x${string}`)
        : Promise.resolve(undefined),
    ]);

    this.resolveDailyStartEquity(
      sub.network,
      execAcc.accountAddress,
      accountSnap.accountValueUsdc,
      historical ? historical.decisionAsOfMs : Date.now(),
    );

    const liveMid = Number(mids[signal.coin] ?? mids[signal.coin.toUpperCase()] ?? 0);
    const hasLiveMid = Number.isFinite(liveMid) && liveMid > 0;
    const effectiveOpenSlippageBps = resolveEffectiveOpenSlippageBps(
      this.config.openSlippageBps,
      decisionOutcome,
    );

    if (hasLiveMid && sub.network === 'mainnet' && whalePx > 0) {
      const guard = evaluateOpenSlippageGuard({
        whalePx,
        liveMid,
        isBuy,
        effectiveMaxOpenSlippageBps: effectiveOpenSlippageBps,
        antiKnifeFloorBps: DEFAULT_ANTI_KNIFE_REVERSAL_BPS,
      });
      if (!guard.allowed) {
        this.logger.info(
          {
            subscriptionId: sub.id,
            coin: signal.coin,
            isBuy,
            whalePx,
            liveMid,
            adverseDriftRatio: guard.adverseDriftRatio,
            effectiveOpenSlippageBps: guard.effectiveMaxOpenSlippageBps,
            antiKnifeFloorBps: guard.antiKnifeFloorBps,
            reason: guard.reason,
          },
          guard.reason === 'anti_knife_extreme_reversal'
            ? '当前盘口价相对鲸鱼成交价出现反向极端插针，触发防接飞刀护栏跳过开仓'
            : '当前盘口价相对鲸鱼成交价超出单边不利追高上限，跳过追高开仓',
        );
        return generated;
      }
    }

    const refPx = hasLiveMid ? liveMid : whalePx;

    // 仅当 action === 'follow' 且非 conservative 档时允许放行至 maxDecisionMultiplier（默认锁死 1.0x，显式开启上限 <= 1.25x）；
    // reduce 封顶 1.0x，conservative 档执行层强制二次硬封顶 <= 1.0x；
    // 最终下单规模在 calculateOpenSizing 中仍严格受用户 maxSingleMarginRatio / 可用余额 / maxLeverage 硬上限截断
    const effectiveMaxCap = Math.min(MAX_DECISION_SIZE_MULTIPLIER, this.config.maxDecisionMultiplier);
    const rawDecisionMultiplier =
      decisionOutcome.action === 'follow'
        ? Math.min(effectiveMaxCap, Math.max(0, decisionOutcome.sizeMultiplier))
        : Math.min(1, Math.max(0, decisionOutcome.sizeMultiplier));
    const effectiveDecisionMultiplier =
      sub.riskPreference === 'conservative'
        ? Math.min(rawDecisionMultiplier, 1.0)
        : rawDecisionMultiplier;

    const sizing = calculateOpenSizing({
      subscription: sub,
      asset,
      refPx,
      whaleSz,
      whaleAccountValueUsdc: whaleSnap?.accountValueUsdc,
      followerAccountEquityUsdc: accountSnap.accountValueUsdc,
      followerWithdrawableUsdc: accountSnap.withdrawableUsdc,
      decisionSizeMultiplier: effectiveDecisionMultiplier,
      minOrderNotionalUsdc: this.config.minOrderNotionalUsdc,
    });

    if (!sizing.executable) {
      this.logger.info(
        { subscriptionId: sub.id, coin: signal.coin, reason: sizing.skipReason },
        '仓位计算未达执行门槛，跳过下单',
      );
      return generated;
    }

    // 3. 计算带价格保护上限的 IOC 限价单价格并下单（强制附带 Builder Fee f=50）
    //    主网开/加仓 IoC 限价单严格锚定 whalePx（而非 liveMid），防止已漂移盘口叠加滑点造成双倍追高；
    //    测试网跨网价差仍以 liveMid 作为限价锚点。
    const limitAnchorPx = sub.network === 'mainnet' && whalePx > 0 ? whalePx : refPx;
    const protectedPx = calculateProtectedLimitPrice({
      refPx: limitAnchorPx,
      isBuy,
      slippageBps: effectiveOpenSlippageBps,
      szDecimals: asset.szDecimals,
    });

    const execOutcome = await this.executeIocOrderAndPersist({
      sub,
      signal,
      action,
      coin: signal.coin,
      side: isBuy ? 'buy' : 'sell',
      limitPxStr: protectedPx.pxStr,
      szStr: sizing.szStr,
      reduceOnly: false,
      leverage: sizing.effectiveLeverage,
      simFillPx: String(refPx),
      execAccountOverride: execAcc,
    });
    const iocOrder = execOutcome.order;
    generated.push(iocOrder);

    if ((iocOrder.status !== 'filled' && iocOrder.status !== 'partial') || execOutcome.filledSz <= 0) {
      return generated;
    }

    const fillPx = execOutcome.avgPx > 0 ? execOutcome.avgPx : refPx;

    // 4. 更新内存持仓（若已有旧止损单则先撤销再按最新仓位重挂原生止损单）
    const latestPos = await this.refreshPositionAfterFill(
      sub,
      signal.coin,
      isBuy,
      execOutcome.filledSz,
      fillPx,
      execAcc,
    );
    if (latestPos.activeStopLossOid !== null) {
      try {
        await this.adapter.cancelOrders({
          network: sub.network,
          copyAccountId: execAcc.accountId,
          copyAccountAddress: execAcc.accountAddress,
          items: [{ coin: signal.coin, oid: latestPos.activeStopLossOid }],
        });
        latestPos.activeStopLossOid = null;
      } catch (err) {
        this.logger.warn(
          { subscriptionId: sub.id, oid: latestPos.activeStopLossOid, error: String(err) },
          '加仓前撤旧止损单失败，将直接挂新止损单',
        );
      }
    }

    // 5. 开仓成交后立即挂 HL 原生触发止损单（Stop Market, reduceOnly: true）
    const slOrder = await this.attachStopLossOrder({
      sub,
      signal,
      asset,
      positionState: latestPos,
      entryPx: latestPos.entryPx > 0 ? latestPos.entryPx : fillPx,
      execAccountOverride: execAcc,
    });
    if (slOrder) {
      generated.push(slOrder);
    }

    return generated;
  }

  private async refreshPositionAfterFill(
    sub: SubscriptionDto,
    coin: string,
    isBuy: boolean,
    fallbackFilledSz: number,
    fallbackPx: number,
    execAccountOverride?: { accountId: string; accountAddress: `0x${string}` },
  ): Promise<FollowerPositionState> {
    const execAcc = execAccountOverride ?? this.resolveExecutionAccount(sub, coin);
    const key = this.posKey(sub.id, coin);
    const existing = this.followerPositions.get(key);
    const snap = await this.adapter.getAccountSnapshot(sub.network, execAcc.accountAddress);
    const chainPos = snap.positions.find((p) => p.coin.toUpperCase() === coin.toUpperCase());

    const szi = chainPos
      ? chainPos.szi
      : (existing?.szi ?? 0) + (isBuy ? fallbackFilledSz : -fallbackFilledSz);
    const entryPx = chainPos && chainPos.entryPx > 0 ? chainPos.entryPx : existing?.entryPx ?? fallbackPx;

    const updated: FollowerPositionState = {
      subscriptionId: sub.id,
      copyAccountAddress: execAcc.accountAddress,
      coin,
      szi,
      entryPx,
      activeStopLossOid: existing?.activeStopLossOid ?? null,
      updatedAtMs: Date.now(),
    };
    this.followerPositions.set(key, updated);
    this.lastTradeMutationAt.set(key, Date.now());
    return updated;
  }

  private async attachStopLossOrder(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    asset: PerpAssetSpec;
    positionState: FollowerPositionState;
    entryPx: number;
    execAccountOverride?: { accountId: string; accountAddress: `0x${string}` };
  }): Promise<OrderDto | null> {
    const { sub, signal, asset, positionState, entryPx } = params;
    const execAcc = params.execAccountOverride ?? this.resolveExecutionAccount(sub, signal.coin);
    const absSz = Math.abs(positionState.szi);
    if (absSz <= 0 || entryPx <= 0) return null;

    const slCalc = calculateStopLossPrices({
      entryPx,
      isLongPosition: positionState.szi > 0,
      stopLossPct: sub.stopLossPct,
      limitSlippageBps: this.config.stopLossLimitSlippageBps,
      szDecimals: asset.szDecimals,
    });

    const slSide = slCalc.isBuyStop ? 'buy' : 'sell';
    const cleanSlSz = floorToDecimals(absSz, asset.szDecimals);
    if (cleanSlSz <= 0) return null;
    const szStr = formatSize(cleanSlSz, asset.szDecimals);
    const cloid = generateCloid();

    const orderRecord = await this.repo.createOrder({
      subscriptionId: sub.id,
      signalId: signal.id,
      copyAccountAddress: execAcc.accountAddress,
      cloid,
      hlOid: null,
      coin: signal.coin,
      side: slSide,
      orderType: 'stop_loss',
      reduceOnly: true,
      limitPx: slCalc.limitPxStr,
      sz: szStr,
      status: 'pending',
      errorMessage: null,
    });

    try {
      const res = await this.adapter.placeStopLossOrder({
        network: sub.network,
        copyAccountId: execAcc.accountId,
        copyAccountAddress: execAcc.accountAddress,
        coin: signal.coin,
        isBuy: slCalc.isBuyStop,
        triggerPx: slCalc.triggerPxStr,
        limitPx: slCalc.limitPxStr,
        sz: szStr,
        reduceOnly: true,
        cloid,
      });

      const updated = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: res.status,
        hlOid: res.hlOid,
        errorMessage: res.errorMessage,
      }))!;

      if (res.hlOid !== null) {
        positionState.activeStopLossOid = res.hlOid;
      }

      await this.publishReport({
        eventId: crypto.randomUUID(),
        network: sub.network,
        subscriptionId: sub.id,
        userId: sub.userId,
        copyAccountAddress: execAcc.accountAddress,
        whaleAddress: sub.whaleAddress,
        signalId: signal.id,
        orderId: updated.id,
        cloid,
        ...(updated.hlOid !== null ? { hlOid: updated.hlOid } : {}),
        coin: signal.coin,
        action: 'stop_loss',
        side: slSide,
        status: updated.status === 'rejected' ? 'rejected' : 'submitted',
        requestedSz: szStr,
        filledSz: '0',
        ...(updated.errorMessage ? { errorMessage: updated.errorMessage } : {}),
        reportedAtMs: Date.now(),
      });

      return updated;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const updated = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: 'rejected',
        errorMessage: errMsg,
      }))!;
      this.logger.error(
        { subscriptionId: sub.id, coin: signal.coin, error: errMsg },
        '挂出原生触发止损单失败',
      );
      return updated;
    }
  }

  private async executeIocOrderAndPersist(params: {
    sub: SubscriptionDto;
    signal: SignalDto;
    action: 'open' | 'add' | 'reduce' | 'close';
    coin: string;
    side: 'buy' | 'sell';
    limitPxStr: string;
    szStr: string;
    reduceOnly: boolean;
    leverage?: number;
    simFillPx: string;
    execAccountOverride?: { accountId: string; accountAddress: `0x${string}` };
  }): Promise<{ order: OrderDto; filledSz: number; avgPx: number }> {
    const {
      sub,
      signal,
      action,
      coin,
      side,
      limitPxStr,
      szStr,
      reduceOnly,
      leverage,
      simFillPx,
    } = params;
    const execAcc = params.execAccountOverride ?? this.resolveExecutionAccount(sub, coin);
    const cloid = generateCloid();

    const orderRecord = await this.repo.createOrder({
      subscriptionId: sub.id,
      signalId: signal.id,
      copyAccountAddress: execAcc.accountAddress,
      cloid,
      hlOid: null,
      coin,
      side,
      orderType: 'ioc_limit',
      reduceOnly,
      limitPx: limitPxStr,
      sz: szStr,
      status: 'pending',
      errorMessage: null,
    });

    try {
      const execResult = await this.adapter.placeIocOrder({
        network: sub.network,
        copyAccountId: execAcc.accountId,
        copyAccountAddress: execAcc.accountAddress,
        coin,
        side,
        limitPx: limitPxStr,
        sz: szStr,
        reduceOnly,
        cloid,
        leverage,
        builder: {
          b: this.config.builderAddress,
          f: this.config.builderFeeTenthsBps,
        },
        simFillPx,
      });

      const updatedOrder = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: execResult.status,
        hlOid: execResult.hlOid,
        errorMessage: execResult.errorMessage,
      }))!;

      const filledNum = Number(execResult.filledSz);
      if (filledNum > 0) {
        await this.repo.createExecution({
          orderId: updatedOrder.id,
          subscriptionId: sub.id,
          copyAccountAddress: execAcc.accountAddress,
          coin,
          side,
          px: execResult.avgPx,
          sz: execResult.filledSz,
          feeUsdc: execResult.feeUsdc,
          builderFeeUsdc: execResult.builderFeeUsdc,
          hlTid: execResult.hlTid,
        });
      }

      const reportStatus: ExecutionReportEvent['status'] =
        execResult.status === 'filled' ||
        execResult.status === 'partial' ||
        execResult.status === 'canceled' ||
        execResult.status === 'rejected'
          ? execResult.status
          : 'submitted';

      await this.publishReport({
        eventId: crypto.randomUUID(),
        network: sub.network,
        subscriptionId: sub.id,
        userId: sub.userId,
        copyAccountAddress: execAcc.accountAddress,
        whaleAddress: sub.whaleAddress,
        signalId: signal.id,
        orderId: updatedOrder.id,
        cloid,
        ...(updatedOrder.hlOid !== null ? { hlOid: updatedOrder.hlOid } : {}),
        coin,
        action,
        side,
        status: reportStatus,
        requestedSz: szStr,
        filledSz: execResult.filledSz,
        ...(filledNum > 0 ? { avgPx: execResult.avgPx } : {}),
        feeUsdc: execResult.feeUsdc,
        builderFeeUsdc: execResult.builderFeeUsdc,
        ...(execResult.errorMessage ? { errorMessage: execResult.errorMessage } : {}),
        reportedAtMs: Date.now(),
      });

      return {
        order: updatedOrder,
        filledSz: Number.isFinite(filledNum) ? filledNum : 0,
        avgPx: Number.isFinite(Number(execResult.avgPx)) ? Number(execResult.avgPx) : 0,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const updatedOrder = (await this.repo.updateOrderStatus(orderRecord.id, {
        status: 'rejected',
        errorMessage: errMsg,
      }))!;

      await this.publishReport({
        eventId: crypto.randomUUID(),
        network: sub.network,
        subscriptionId: sub.id,
        userId: sub.userId,
        copyAccountAddress: execAcc.accountAddress,
        whaleAddress: sub.whaleAddress,
        signalId: signal.id,
        orderId: updatedOrder.id,
        cloid,
        coin,
        action,
        side,
        status: 'error',
        requestedSz: szStr,
        filledSz: '0',
        errorMessage: errMsg,
        reportedAtMs: Date.now(),
      });

      return { order: updatedOrder, filledSz: 0, avgPx: 0 };
    }
  }

  private async publishReport(event: ExecutionReportEvent): Promise<void> {
    if (!this.streamPublisher) return;
    try {
      await this.streamPublisher.publishExecutionReport(event);
    } catch (err) {
      this.logger.warn(
        { orderId: event.orderId, error: String(err) },
        '发布执行回报到 Redis Stream 失败',
      );
    }
  }
}
