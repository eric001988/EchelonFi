import { formatPrice, formatSize } from '@nktkas/hyperliquid/utils';
import type { OrderSide, PerpAssetSpec, SubscriptionDto } from '../types.js';

/** 决策模型允许的高确信度最大仓位缩放倍数（仍严格受用户硬上限截断） */
export const MAX_DECISION_SIZE_MULTIPLIER = 1.25;

/**
 * 向下截断到指定小数位，保证绝不因四舍五入超过可用保证金或最大杠杆上限
 */
export function floorToDecimals(value: number, decimals: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const factor = 10 ** decimals;
  // 加极小 epsilon 消除 IEEE-754 浮点乘法误差（如 0.14 * 100 = 13.999999999999998）
  const floored = Math.floor(value * factor + 1e-12) / factor;
  return floored < 1 / factor ? 0 : floored;
}

export interface OpenOrderSizingInput {
  subscription: Pick<
    SubscriptionDto,
    | 'copyMode'
    | 'fixedMarginUsdc'
    | 'proportionalRatio'
    | 'maxLeverage'
    | 'maxSingleMarginRatio'
  >;
  asset: PerpAssetSpec;
  refPx: number;
  whaleSz: number;
  whaleLeverage?: number;
  whaleAccountValueUsdc?: number;
  followerAccountEquityUsdc?: number;
  followerWithdrawableUsdc?: number;
  decisionSizeMultiplier: number;
  minOrderNotionalUsdc: number;
}

export interface OpenOrderSizingResult {
  executable: boolean;
  skipReason?: string;
  effectiveLeverage: number;
  usedMarginUsdc: number;
  notionalUsdc: number;
  sz: number;
  szStr: string;
}

/**
 * 计算开仓/加仓订单规模：固定金额/比例模式 + 最大杠杆截断 + 单笔保证金比例截断 + 币种精度向下取整
 */
export function calculateOpenSizing(input: OpenOrderSizingInput): OpenOrderSizingResult {
  const { subscription, asset, refPx, decisionSizeMultiplier, minOrderNotionalUsdc } = input;

  if (!Number.isFinite(refPx) || refPx <= 0) {
    return {
      executable: false,
      skipReason: '参考成交价无效',
      effectiveLeverage: 1,
      usedMarginUsdc: 0,
      notionalUsdc: 0,
      sz: 0,
      szStr: '0',
    };
  }

  if (decisionSizeMultiplier <= 0) {
    return {
      executable: false,
      skipReason: '决策系数为 0，跳过开仓',
      effectiveLeverage: 1,
      usedMarginUsdc: 0,
      notionalUsdc: 0,
      sz: 0,
      szStr: '0',
    };
  }

  // 最大杠杆截断：不超过订阅上限与币种协议上限
  const rawLeverage = input.whaleLeverage
    ? Math.min(subscription.maxLeverage, asset.maxLeverage, input.whaleLeverage)
    : Math.min(subscription.maxLeverage, asset.maxLeverage);
  const effectiveLeverage = Math.max(1, Math.floor(rawLeverage));

  // 允许高确信度放大至最多 1.25x，最终严格受用户 maxSingleMarginRatio / 可用保证金 / maxLeverage 硬上限截断
  const clampedMultiplier = Math.min(
    MAX_DECISION_SIZE_MULTIPLIER,
    Math.max(0, decisionSizeMultiplier),
  );

  let targetNotionalUsdc = 0;
  if (subscription.copyMode === 'fixed_amount') {
    const fixedMargin = Number(subscription.fixedMarginUsdc);
    targetNotionalUsdc = fixedMargin * effectiveLeverage;
  } else {
    const whaleNotional = input.whaleSz * refPx;
    if (
      input.whaleAccountValueUsdc &&
      input.whaleAccountValueUsdc > 0 &&
      input.followerAccountEquityUsdc &&
      input.followerAccountEquityUsdc > 0
    ) {
      targetNotionalUsdc =
        whaleNotional *
        (input.followerAccountEquityUsdc / input.whaleAccountValueUsdc) *
        subscription.proportionalRatio;
    } else {
      targetNotionalUsdc = Number(subscription.fixedMarginUsdc) * effectiveLeverage;
    }
  }

  // 叠加决策缩放系数（高确信度最多 1.25x，随后由用户风控红线硬截断）
  targetNotionalUsdc *= clampedMultiplier;

  // 单笔保证金比例上限截断
  if (input.followerAccountEquityUsdc && input.followerAccountEquityUsdc > 0) {
    const maxMarginByRatio = input.followerAccountEquityUsdc * subscription.maxSingleMarginRatio;
    const maxNotionalByRatio = maxMarginByRatio * effectiveLeverage;
    targetNotionalUsdc = Math.min(targetNotionalUsdc, maxNotionalByRatio);
  }

  // 可用保证金上限截断（留 2% 给手续费与滑点缓冲）
  if (input.followerWithdrawableUsdc !== undefined) {
    if (input.followerWithdrawableUsdc <= 0) {
      return {
        executable: false,
        skipReason: '可用保证金不足（<= 0 USDC）',
        effectiveLeverage,
        usedMarginUsdc: 0,
        notionalUsdc: 0,
        sz: 0,
        szStr: '0',
      };
    }
    const maxNotionalByAvailable =
      input.followerWithdrawableUsdc * 0.98 * effectiveLeverage;
    targetNotionalUsdc = Math.min(targetNotionalUsdc, maxNotionalByAvailable);
  }

  const rawSz = targetNotionalUsdc / refPx;
  const flooredSz = floorToDecimals(rawSz, asset.szDecimals);
  const actualNotional = flooredSz * refPx;

  if (flooredSz <= 0 || actualNotional < minOrderNotionalUsdc) {
    return {
      executable: false,
      skipReason: `下单名义价值 ${actualNotional.toFixed(2)} USDC 低于最小阈值 ${minOrderNotionalUsdc} USDC`,
      effectiveLeverage,
      usedMarginUsdc: actualNotional / effectiveLeverage,
      notionalUsdc: actualNotional,
      sz: 0,
      szStr: '0',
    };
  }

  return {
    executable: true,
    effectiveLeverage,
    usedMarginUsdc: actualNotional / effectiveLeverage,
    notionalUsdc: actualNotional,
    sz: flooredSz,
    szStr: formatSize(flooredSz, asset.szDecimals),
  };
}

/**
 * 计算减仓/平仓数量：按鲸鱼减仓比例同步减仓，或全部平仓
 */
export function calculateReduceOrCloseSize(params: {
  followerPosSzi: number;
  whalePrevPos: number;
  whaleFillSz: number;
  isFullClose: boolean;
  szDecimals: number;
}): { sz: number; szStr: string; side: OrderSide } | null {
  const absFollowerPos = Math.abs(params.followerPosSzi);
  if (absFollowerPos <= 0) return null;

  const side: OrderSide = params.followerPosSzi > 0 ? 'sell' : 'buy';

  if (params.isFullClose) {
    const cleanSz = floorToDecimals(absFollowerPos, params.szDecimals);
    if (cleanSz <= 0) return null;
    return { sz: cleanSz, szStr: formatSize(cleanSz, params.szDecimals), side };
  }

  const absWhalePrev = Math.abs(params.whalePrevPos);
  const ratio = absWhalePrev > 0 ? Math.min(1, params.whaleFillSz / absWhalePrev) : 1;
  const targetSz = ratio >= 0.999 ? absFollowerPos : absFollowerPos * ratio;
  const cleanSz = floorToDecimals(targetSz, params.szDecimals);

  if (cleanSz <= 0) return null;
  return { sz: cleanSz, szStr: formatSize(cleanSz, params.szDecimals), side };
}

/**
 * 计算带滑点保护上限的 IOC 限价单价格（使用 HL perp 价格精度规则格式化）
 */
export function calculateProtectedLimitPrice(params: {
  refPx: number;
  isBuy: boolean;
  slippageBps: number;
  szDecimals: number;
}): { px: number; pxStr: string } {
  const factorBps = params.isBuy
    ? 10_000 + params.slippageBps
    : Math.max(100, 10_000 - params.slippageBps);
  const rawPx = Number(((params.refPx * factorBps) / 10_000).toPrecision(12));
  const pxStr = formatPrice(rawPx, params.szDecimals, 'perp');
  return { px: Number(pxStr), pxStr };
}

/**
 * 计算 HL 原生触发止损单（Stop Market, reduceOnly=true）的触发价与保护限价
 */
export function calculateStopLossPrices(params: {
  entryPx: number;
  /** 开仓方向是否为多仓（true=多仓止损卖，false=空仓止损买） */
  isLongPosition: boolean;
  stopLossPct: number;
  limitSlippageBps: number;
  szDecimals: number;
}): {
  isBuyStop: boolean;
  triggerPx: number;
  triggerPxStr: string;
  limitPx: number;
  limitPxStr: string;
} {
  const isBuyStop = !params.isLongPosition;
  const rawTrigger = Number(
    (params.isLongPosition
      ? params.entryPx * (1 - params.stopLossPct)
      : params.entryPx * (1 + params.stopLossPct)
    ).toPrecision(12),
  );

  const limitFactorBps = isBuyStop
    ? 10_000 + params.limitSlippageBps
    : Math.max(100, 10_000 - params.limitSlippageBps);
  const rawLimit = Number(((rawTrigger * limitFactorBps) / 10_000).toPrecision(12));

  const triggerPxStr = formatPrice(rawTrigger, params.szDecimals, 'perp');
  const limitPxStr = formatPrice(rawLimit, params.szDecimals, 'perp');

  return {
    isBuyStop,
    triggerPx: Number(triggerPxStr),
    triggerPxStr,
    limitPx: Number(limitPxStr),
    limitPxStr,
  };
}
