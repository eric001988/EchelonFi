import type { Decisions } from '@google/genai';
import type { DecisionFeatures, RiskPreference } from './types.js';

export const MODEL_NAME = 'gemini-decision-2';

/** 用户风险偏好对应的模型放行概率门槛（用户自己设置的限制标准） */
export const PROB_THRESHOLD: Readonly<Record<RiskPreference, number>> = {
  conservative: 0.6,
  balanced: 0.45,
  aggressive: 0.3,
};

export const POSITION_RATIO_TO_MULTIPLIER: Readonly<Record<string, number>> = {
  '0%': 0,
  '25%': 0.25,
  '50%': 0.5,
  '75%': 0.75,
  '100%': 1,
};

/**
 * 唯一的问题集（实盘与回测共用）。只询问提示词中有数据支撑的维度：
 * 锦鲤按时点画像、已收盘 K 线行情、资金费；不再要求模型评估无数据的宏观/事件风险。
 */
export const DECISION_QUESTIONS: Decisions.CreateDecisionRequest['questions'] = {
  allow_conservative: {
    type: 'noul',
    instructions:
      'Should a conservative copy-trading profile (low drawdown tolerance, strict capital preservation) follow this trader entry signal? Answer true only if the trader track record, trend alignment, volatility and funding are all favorable.',
    criteria: {
      true_description:
        'Proven trader stats (win rate, profit factor, manageable frequency), trend-aligned entry, calm volatility, benign funding.',
      false_description:
        'Weak or unknown trader stats, counter-trend entry, elevated volatility, crowded funding, or oversized position.',
    },
  },
  allow_balanced: {
    type: 'noul',
    instructions:
      'Should a balanced copy-trading profile (moderate risk tolerance, standard position sizing) follow this trader entry signal?',
    criteria: {
      true_description: 'Credible trader track record with reasonable market risk-reward.',
      false_description: 'Unfavorable trader metrics, unstable regime, crowded funding, or weak risk-reward.',
    },
  },
  allow_aggressive: {
    type: 'noul',
    instructions:
      'Should an aggressive copy-trading profile (high risk tolerance, momentum or tactical mean-reversion) follow this trader entry signal?',
    criteria: {
      true_description: 'Actionable momentum or swing entry even with elevated volatility.',
      false_description: 'Negative-expectancy high-frequency churn or a dislocated, cascading market.',
    },
  },
  risk_level: {
    type: 'score',
    instructions:
      'Rate the overall risk of following this signal right now from level 1 (lowest) to level 5 (extreme).',
    criteria: [
      'Level 1: Strong trader stats, calm trend-aligned market, benign funding.',
      'Level 2: Favorable stats, healthy volatility, normal funding.',
      'Level 3: Mixed stats or moderate volatility / mild crowding.',
      'Level 4: Weak stats, elevated volatility, crowded funding or counter-trend entry.',
      'Level 5: Very poor or unknown stats with a dislocated market or extreme funding.',
    ],
  },
  position_ratio: {
    type: 'choice',
    instructions:
      'Select the copy-trading position allocation relative to the follower per-trade budget.',
    criteria: {
      '0%': 'Do not enter; unfavorable risk/reward.',
      '25%': 'Small probe size due to elevated uncertainty.',
      '50%': 'Half size; acceptable setup with caveats.',
      '75%': 'Standard high-conviction size.',
      '100%': 'Full allocation; strong trader and favorable market.',
    },
  },
  market_regime: {
    type: 'choice',
    instructions: 'Classify the short-term market regime from the closed hourly bars.',
    criteria: {
      uptrend: 'Constructive upward momentum.',
      downtrend: 'Sustained downward pressure.',
      chop: 'Range-bound price action without clear direction.',
      extreme: 'Sharp dislocation or high-volatility shock.',
    },
  },
};

const MAJOR_COINS = new Set(['BTC', 'ETH', 'SOL']);

/** 资产匿名分类（避免把真实币种名喂给模型引发训练记忆泄露） */
export function classifyAssetClass(coin: string): 'major' | 'altcoin' | 'HIP-3' {
  const normalized = coin.trim().toUpperCase();
  if (normalized.includes(':') || normalized.includes('/')) return 'HIP-3';
  if (MAJOR_COINS.has(normalized)) return 'major';
  return 'altcoin';
}

const pct = (v: number | null, digits = 2) => (v === null ? 'N/A' : `${(v * 100).toFixed(digits)}%`);
const ageMin = (asOfMs: number, t: number | null) =>
  t === null ? 'N/A' : `${Math.max(0, Math.round((asOfMs - t) / 60_000))}min ago`;

/**
 * 唯一的提示词构造（实盘与回测共用），匿名化：
 * 仅提供资产类别（major/altcoin/HIP-3），不出现真实币种名、地址、绝对日期、绝对价格与绝对数量，时间一律为相对 t 的时长。
 */
export function buildPrompt(
  f: DecisionFeatures,
  riskPreference: RiskPreference,
): { input: string; promptInput: string } {
  const { koi, market, signal } = f;
  const assetClass = classifyAssetClass(signal.coin);
  const input = [
    '=== TRADER ENTRY SIGNAL (anonymized, point-in-time) ===',
    `Action: ${signal.action.toUpperCase()} ${signal.side === 'buy' ? 'LONG' : 'SHORT'} on a ${assetClass} perpetual asset | TraderLeverage: ${signal.whaleLeverage ?? 'unknown'}x | RelativeSize: ${signal.relSize === null ? 'N/A' : `${signal.relSize}x of trader's median trade`}`,
    `Follower Risk Preference: ${riskPreference}`,
    `=== TRADER TRACK RECORD (past ${koi.lookbackDays}d, only trades before decision time) ===`,
    `Tier: ${koi.tierPit} | TradesPerDay: ${koi.tradesPerDay} | ClosedTrades: ${koi.closedTradeCount} | WinRate: ${pct(koi.winRate, 1)} | ProfitFactor: ${koi.profitFactor ?? 'N/A'} | LastTrade: ${ageMin(f.asOfMs, koi.lastFillTimeMs)}${koi.fillsTruncated ? ' | (history truncated)' : ''}`,
    '=== MARKET (closed 1h bars only) ===',
    `Return6h: ${pct(market.ret6h)} | RealizedVol24h(per bar): ${pct(market.vol24h)} | Regime: ${market.regime} | LastClosedBar: ${ageMin(f.asOfMs, market.lastBarCloseMs)}`,
    `Funding(hourly): ${market.fundingRate === null ? 'N/A' : `${(market.fundingRate * 100).toFixed(4)}%`} | FundingSettled: ${ageMin(f.asOfMs, market.fundingTimeMs)}`,
  ].join('\n');
  const qLines = Object.entries(DECISION_QUESTIONS).map(
    ([k, q]) => `- ${k} (${q.type}): ${q.instructions}`,
  );
  return { input, promptInput: `${input}\n=== EVALUATION QUESTIONS ===\n${qLines.join('\n')}` };
}
