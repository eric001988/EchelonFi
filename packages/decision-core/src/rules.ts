import type { DecisionFeatures, RuleVerdict, UserLimits } from './types.js';

/** 资金费绝对值达到该水平视为极端拥挤，硬风控否决 */
export const EXTREME_FUNDING_ABS = 0.0015;

/**
 * 统一规则层：只做硬风控否决（作为用户限制的一部分），不产生任何软评分或替代仓位。
 * 1. 币种不在用户/系统可交易列表
 * 2. 锦鲤在 t 时刻已被降级/淘汰（仅当调用方掌握真实状态时传入）
 * 3. 资金费处于极端水平
 */
export function evaluateRules(f: DecisionFeatures, limits: UserLimits): RuleVerdict {
  const vetoReasons: string[] = [];
  if (limits.allowedCoins && !limits.allowedCoins.has(f.signal.coin)) {
    vetoReasons.push(`币种 ${f.signal.coin} 不在可交易列表内`);
  }
  if (limits.whaleStatus === 'demoted' || limits.whaleStatus === 'eliminated') {
    vetoReasons.push(`锦鲤状态为 ${limits.whaleStatus}`);
  }
  if (f.market.fundingRate !== null && Math.abs(f.market.fundingRate) >= EXTREME_FUNDING_ABS) {
    vetoReasons.push(`资金费率达到极端水平 (${(f.market.fundingRate * 100).toFixed(4)}%)`);
  }
  return { hardVeto: vetoReasons.length > 0, vetoReasons };
}
