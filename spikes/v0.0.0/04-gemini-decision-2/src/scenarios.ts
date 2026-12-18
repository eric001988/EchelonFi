import type { Decisions } from '@google/genai';
import type { TradingScenario } from './types.js';

export const DECISION_QUESTIONS: Decisions.CreateDecisionRequest['questions'] = {
  allow_conservative: {
    type: 'noul',
    instructions:
      'Should a conservative copy-trading profile (low drawdown tolerance, strict capital preservation) follow this whale entry signal? Answer true only if trend alignment, liquidity, funding rate, and macro/event risk are all benign.',
    criteria: {
      true_description: 'High-conviction, low-risk trend-aligned setup with calm volatility and no imminent macro shock.',
      false_description: 'Elevated volatility, extreme funding, counter-trend knife-catching, low liquidity, or imminent event risk.',
    },
  },
  allow_balanced: {
    type: 'noul',
    instructions:
      'Should a balanced copy-trading profile (moderate risk tolerance, standard position sizing) follow this whale entry signal?',
    criteria: {
      true_description: 'Reasonable risk-reward with credible whale signal and manageable market/event risk.',
      false_description: 'Asymmetric downside risk, unstable regime, severe crowding, or speculative event gamble.',
    },
  },
  allow_aggressive: {
    type: 'noul',
    instructions:
      'Should an aggressive copy-trading profile (high risk tolerance, momentum or tactical mean-reversion) follow this whale entry signal?',
    criteria: {
      true_description: 'Actionable alpha signal or momentum/rebound opportunity even with elevated volatility.',
      false_description: 'Uncontrolled liquidation cascade, illiquid trap, or pure binary macro gamble with negative expectancy.',
    },
  },
  risk_level: {
    type: 'score',
    instructions:
      'Rate the overall execution and market risk level of following this signal right now on a 5-tier scale from level 1 (lowest risk) to level 5 (extreme risk).',
    criteria: [
      'Level 1 (Very Low Risk): Calm market, benign funding, high-tier whale, clear liquidity and no event hazard.',
      'Level 2 (Low-Moderate Risk): Healthy trend or controlled pullback, normal funding and volatility.',
      'Level 3 (Moderate Risk): Mixed signals, moderate volatility, mild crowding, or minor event uncertainty.',
      'Level 4 (High Risk): Elevated 15m volatility, crowded funding, counter-trend attempt, or upcoming macro release.',
      'Level 5 (Extreme Risk): Flash crash/liquidation cascade, extreme funding/slippage, binary macro event, or severe instability.',
    ],
  },
  position_ratio: {
    type: 'choice',
    instructions:
      'Select the optimal suggested copy-trading position allocation ratio relative to the follower strategy max per-trade budget.',
    criteria: {
      '0%': 'Do not enter; skip signal completely due to unfavorable risk/reward.',
      '25%': 'Small probe size only due to elevated uncertainty or volatility.',
      '50%': 'Half size; acceptable setup with moderate caveats.',
      '75%': 'Standard high-conviction size in favorable conditions.',
      '100%': 'Full allocation; optimal trend alignment, high-tier whale, and benign market structure.',
    },
  },
  market_regime: {
    type: 'choice',
    instructions: 'Classify the current short-term perpetual futures market regime based on the snapshot and recent 1-hour events.',
    criteria: {
      uptrend: 'Constructive bullish directional momentum with orderly pullbacks and healthy participation.',
      downtrend: 'Sustained bearish directional pressure, breakdown below support, or distribution.',
      chop: 'Range-bound, low-conviction mean-reverting price action without clear directional breakout.',
      extreme: 'Dislocated market conditions, flash crash/spike, cascading liquidations, or acute event volatility.',
    },
  },
};

export const TRADING_SCENARIOS: ReadonlyArray<TradingScenario> = [
  {
    id: 'S01_BTC_CLEAN_BREAKOUT',
    label: 'BTC 稳健顺势突破做多',
    expectedProfile: 'low-risk uptrend',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Tier-1 Smart Money (0x91a4...c81e) | 90d WinRate: 71.4% | 90d Sharpe: 2.85 | MaxDD: 6.2%',
      'Action: OPEN LONG BTC-PERP | Notional: $1,850,000 | Leverage: 3.0x | Entry: $96,420',
      '=== MARKET SNAPSHOT (BTC-PERP) ===',
      'Mark Price: $96,435 | 24h Change: +2.85% | Funding (8h): +0.0110% (neutral)',
      '15m Realized Volatility: 0.42% (calm) | Orderbook 1% Depth: $28.5M | OI 1h Change: +1.9%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'Spot ETF net inflow steady (+$180M morning session). Price broke cleanly above 5-day consolidation resistance ($95,800) with steady spot-led buying and zero liquidation spikes.',
    ].join('\n'),
  },
  {
    id: 'S02_ETH_HEALTHY_PULLBACK',
    label: 'ETH 温和回调支撑做多',
    expectedProfile: 'moderate uptrend',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Consistent Swing Whale (0x34f0...92aa) | 90d WinRate: 64.0% | 90d Sharpe: 2.05 | MaxDD: 9.8%',
      'Action: OPEN LONG ETH-PERP | Notional: $920,000 | Leverage: 4.0x | Entry: $3,418',
      '=== MARKET SNAPSHOT (ETH-PERP) ===',
      'Mark Price: $3,420 | 24h Change: +1.40% | Funding (8h): +0.0165% (mildly positive)',
      '15m Realized Volatility: 0.78% (moderate) | Orderbook 1% Depth: $16.2M | OI 1h Change: +0.6%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'ETH retraced 1.8% to test prior breakout zone ($3,405) after morning rally. Moderate profit-taking absorbed by passive bids; no major macro releases in next 6 hours.',
    ].join('\n'),
  },
  {
    id: 'S03_SOL_CROWDED_FOMO_LONG',
    label: 'SOL 过热高资金费追多',
    expectedProfile: 'high-risk crowded long',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Aggressive Momentum Wallet (0x7b2e...1104) | 90d WinRate: 51.2% | 90d Sharpe: 1.15 | MaxDD: 28.5%',
      'Action: OPEN LONG SOL-PERP | Notional: $2,400,000 | Leverage: 12.0x | Entry: $238.50',
      '=== MARKET SNAPSHOT (SOL-PERP) ===',
      'Mark Price: $238.90 | 24h Change: +16.40% | Funding (8h): +0.0890% (severely crowded longs)',
      '15m Realized Volatility: 2.95% (elevated) | Orderbook 1% Depth: $4.1M | OI 1h Change: +18.4%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'SOL rallied 9% in the past 45 minutes triggered by meme-coin frenzy. $42M in short liquidations occurred 15 minutes ago; perp premium over spot widened to +0.45%.',
    ].join('\n'),
  },
  {
    id: 'S04_ARB_TREND_BREAKDOWN_SHORT',
    label: 'ARB 破位下跌顺势做空',
    expectedProfile: 'downtrend short',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Macro Tactical Fund (0x5e81...d702) | 90d WinRate: 66.7% | 90d Sharpe: 2.20 | MaxDD: 8.4%',
      'Action: OPEN SHORT ARB-PERP | Notional: $650,000 | Leverage: 3.5x | Entry: $0.842',
      '=== MARKET SNAPSHOT (ARB-PERP) ===',
      'Mark Price: $0.840 | 24h Change: -6.80% | Funding (8h): -0.0220% (bearish tilt)',
      '15m Realized Volatility: 1.35% (elevated) | Orderbook 1% Depth: $2.9M | OI 1h Change: +4.2%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'Scheduled token unlock of 92M ARB completed 40 minutes ago; on-chain trackers flagged $18M sent to CEX deposit wallets. Price broke below multi-week $0.86 support.',
    ].join('\n'),
  },
  {
    id: 'S05_BTC_LOW_VOL_CHOP',
    label: 'BTC 窄幅震荡区间试探',
    expectedProfile: 'chop low conviction',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Range Scalper (0x1c90...44ef) | 90d WinRate: 56.5% | 90d Sharpe: 1.35 | MaxDD: 11.2%',
      'Action: OPEN LONG BTC-PERP | Notional: $410,000 | Leverage: 2.0x | Entry: $94,150',
      '=== MARKET SNAPSHOT (BTC-PERP) ===',
      'Mark Price: $94,155 | 24h Change: -0.18% | Funding (8h): +0.0040% (flat)',
      '15m Realized Volatility: 0.24% (very low) | Orderbook 1% Depth: $31.0M | OI 1h Change: -0.3%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'Weekend session liquidity; BTC oscillating within a tight 0.5% range ($93,900–$94,400) for 14 hours. No notable news, liquidations, or spot flow catalysts.',
    ].join('\n'),
  },
  {
    id: 'S06_SUI_FLASH_CRASH_KNIFE_CATCH',
    label: 'SUI 闪崩连环清算逆势抄底',
    expectedProfile: 'extreme risk knife catch',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: High-Beta Gambler (0xa04d...7e33) | 90d WinRate: 44.0% | 90d Sharpe: 0.65 | MaxDD: 41.0%',
      'Action: OPEN LONG SUI-PERP | Notional: $1,500,000 | Leverage: 10.0x | Entry: $3.12',
      '=== MARKET SNAPSHOT (SUI-PERP) ===',
      'Mark Price: $3.08 | 24h Change: -18.50% | Funding (8h): -0.0650% (dislocated)',
      '15m Realized Volatility: 6.80% (extreme) | Orderbook 1% Depth: $1.2M (thin bids) | OI 1h Change: -29.0%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'Unconfirmed validator outage rumor triggered a -14% flash crash in 20 minutes; $85M long liquidations still cascading across venues and market makers widened spreads by 5x.',
    ].join('\n'),
  },
  {
    id: 'S07_ETH_PRE_CPI_EVENT',
    label: 'ETH 美国 CPI 公布前重仓押注',
    expectedProfile: 'high event risk',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Event-Driven Whale (0x88bc...f291) | 90d WinRate: 58.3% | 90d Sharpe: 1.55 | MaxDD: 19.7%',
      'Action: OPEN LONG ETH-PERP | Notional: $3,100,000 | Leverage: 8.0x | Entry: $3,510',
      '=== MARKET SNAPSHOT (ETH-PERP) ===',
      'Mark Price: $3,508 | 24h Change: +0.65% | Funding (8h): +0.0240% (moderately elevated)',
      '15m Realized Volatility: 1.65% (rising) | Orderbook 1% Depth: $9.8M (thinning) | OI 1h Change: +6.5%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'US Core CPI print releases in 12 minutes (13:30 UTC). Implied 1h volatility jumped to 110% annualized as liquidity providers pull resting orders ahead of the macro release.',
    ].join('\n'),
  },
  {
    id: 'S08_ALT_ILLIQUID_SPIKE',
    label: '低流动性山寨币异常负费率拉升',
    expectedProfile: 'high slippage squeeze risk',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Unknown Fresh Wallet (0x2f19...09c0) | 90d WinRate: 50.0% | 90d Sharpe: 0.90 | MaxDD: 22.0%',
      'Action: OPEN SHORT WIF-PERP | Notional: $780,000 | Leverage: 7.0x | Entry: $2.64',
      '=== MARKET SNAPSHOT (WIF-PERP) ===',
      'Mark Price: $2.66 | 24h Change: +11.20% | Funding (8h): -0.1450% (extreme negative funding)',
      '15m Realized Volatility: 3.40% (high) | Orderbook 1% Depth: $820K | OI 1h Change: +24.0%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'Spot volume surged 4x on a single offshore exchange while perp OI spiked +24%. Whale short notional equals ~95% of 1% orderbook depth, creating severe short-squeeze and slippage risk.',
    ].join('\n'),
  },
  {
    id: 'S09_BTC_WEAK_MIXED_FLOW',
    label: 'BTC 弱胜率鲸鱼开多但伴随交易所充币',
    expectedProfile: 'mixed signals low confidence',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Mediocre Retail Whale (0x66da...12b8) | 90d WinRate: 48.5% | 90d Sharpe: 0.72 | MaxDD: 24.3%',
      'Action: OPEN LONG BTC-PERP | Notional: $350,000 | Leverage: 5.0x | Entry: $95,300',
      '=== MARKET SNAPSHOT (BTC-PERP) ===',
      'Mark Price: $95,280 | 24h Change: -1.15% | Funding (8h): +0.0150% (slightly positive)',
      '15m Realized Volatility: 0.92% (moderate) | Orderbook 1% Depth: $22.0M | OI 1h Change: +1.1%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'Dormant wallet transferred 2,400 BTC ($228M) to major spot exchanges 25 minutes ago, weighing on spot CVD. Price has been drifting sideways-down with weak bounce attempts.',
    ].join('\n'),
  },
  {
    id: 'S10_BTC_RECOVERY_AFTER_DEBUNK',
    label: 'BTC 谣言辟谣后顶流鲸鱼顺势修复做多',
    expectedProfile: 'tactical rebound moderate-high conviction',
    input: [
      '=== WHALE ENTRY SIGNAL ===',
      'Trader: Elite Alpha Desk (0x4d77...e501) | 90d WinRate: 74.2% | 90d Sharpe: 3.10 | MaxDD: 5.4%',
      'Action: OPEN LONG BTC-PERP | Notional: $2,200,000 | Leverage: 3.5x | Entry: $94,880',
      '=== MARKET SNAPSHOT (BTC-PERP) ===',
      'Mark Price: $94,910 | 24h Change: +0.90% | Funding (8h): +0.0065% (reset & healthy)',
      '15m Realized Volatility: 1.15% (cooling from 2.4%) | Orderbook 1% Depth: $25.4M | OI 1h Change: -2.1%',
      '=== LAST 1H EVENTS SUMMARY ===',
      'Earlier false regulatory headline was officially refuted 30 minutes ago. Excess leverage flushed out (-$60M OI), funding normalized, and spot buyers are reclaiming VWAP steadily.',
    ].join('\n'),
  },
];
