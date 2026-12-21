import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AnonymizationLeakError,
  assertPromptAnonymized,
  DEFAULT_COMMON_WORD_TICKER_ALLOWLIST,
  scanAnonymizationLeaks,
} from '../src/index.js';

const FULL_DYNAMIC_HL_TICKERS = [
  'BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'BNB', 'SUI', 'ADA', 'LTC',
  'AVAX', 'LINK', 'AAVE', 'UNI', 'ARB', 'NEAR', 'ATOM', 'PEPE', 'WIF',
  'FARTCOIN', 'ZEREBRO', 'KAITO', 'kPEPE', 'PENGU', 'TRUMP', 'MOODENG',
  'FLOW', 'MOVE', 'RENDER', 'VIRTUAL', 'SUPER', 'LAYER', 'NOT', 'ONE',
  // 与常见英文短词碰撞的短 Ticker（必须在普通英文中零误杀，仅带交易修饰符时拦截）
  'AI', 'IN', 'ON', 'AT', 'OR', 'IT', 'IS', 'TO', 'UP', 'DO', 'GO',
  'ME', 'NO', 'SO', 'MY', 'US', 'BY', 'AS', 'IF', 'OF', 'AN', 'AM',
  'BE', 'WE', 'HE', 'OP', 'AR', 'OM', 'IM', 'ST', 'TR', 'M', 'K', 'S', 'A', 'B',
  'ALL', 'HIGH', 'LOW', 'LONG', 'SHORT',
  // HIP-3 合约
  'xyz:NVDA', 'xyz:TSLA', 'xyz:AMD', 'para:AAPL', 'flx:SILVER', 'km:GOLD',
];

const CLEAN_V2_PROMPT = [
  '=== [1] SIGNAL & TRADER ACTION SEMANTICS (anonymized, point-in-time) ===',
  'Action: ADD LONG | AssetClass: altcoin perpetual | TraderLev: 5x | RelSize: 1.45x median (P78)',
  'Intent: WINNING_PYRAMID_ADD | ExistingPosUPnL: +3.2% | AdverseMove: 0.00 ATR | AddIndexInRound: #1 | PosExpansion: 1.50x',
  'ChaseExtension(vs 1h EMA20): +0.85 ATR (healthy) | LastTradeAge: 42min ago',
  '',
  '=== [2] TRADER POINT-IN-TIME SPECIALIZED PROFILE (past 30d, closed RTs before t only) ===',
  'Tier(PIT): A | Style(PIT): trend_swing | Overall: 19 RTs, 0.9/d, HoldMed 9.2h, WR 57.9%, NetPF 2.04, Payoff 1.48',
  'Same AssetClass(altcoin): 12 RTs, WR 66.7%, NetPF 2.35',
  'Same Side(LONG): 11 RTs, WR 63.6%, NetPF 2.18',
  'Same Regime(trend): 14 RTs, WR 64.3%, NetPF 2.41',
  'RecentForm: Last5=[W,L,W,W,W], Streak=+3, Recent30dDD=-3.1%, AccountUPnL=+4.8%',
  '',
  '=== [3] MULTI-TIMEFRAME CLOSED MARKET STRUCTURE (strictly closed bars <= t) ===',
  'MTF_Alignment: PULLBACK_IN_HTF_TREND',
  '15m(2h): -0.6% (EMA -12bps, ADX 19, ATR 0.45%) | 1h(6h): +2.4% (EMA +48bps, ADX 29, ATR 1.10%) | 4h(24h): +6.2% (EMA +115bps, ADX 34, ATR 2.30%)',
  'RelStrengthVsBenchmark: +1.8% (4h), +4.9% (24h) [outperforming]',
  'VolState: NORMAL (volP62, bbWidthP58) | RangePos: 24h=0.72, 7d=0.81 [NEAR_FAVORABLE_SR]',
  'Funding(hourly): +0.0090% (ann +79%, 7d P54, flat) [NEUTRAL] | DataLag: 15m=6m, 1h=21m, 4h=141m',
  '',
  '=== [4] ANONYMIZED MACRO & SECTOR INTEL (strictly effective_available_at_ms <= t) ===',
  'IntelCoverage: FULL_RSS_AND_MACRO | MacroShock6h: 0/4 | Target/SectorShock6h: 0/4 | DominantEvent6h: none',
  'Sentiment: 6h=+0.22, 24h=+0.18 (stable) | NewsBurstZ: +0.3σ | IntelBiasForSignal: NEUTRAL',
  'MarketFearGreed: 55-60 (neutral, flat)',
  '',
  '=== [5] FOLLOWER PORTFOLIO & RISK BUDGET (objective risk state; profile threshold applied post-model) ===',
  'MarginUsed: 24% | SameDirExposure: 16% | SameAssetSameDir: 0% | OpenPositions: 2',
  'DailyPnL(incl.UPnL): +1.4% | CircuitBreakerHeadroom: 100% left | MaxAllowedMult: 1.25x (hard-capped by margin limit)',
  '',
  '=== [6] ACTIVE DECISION SKILLS ===',
  '[SKILL: trend-resonance] Do NOT over-trigger near 7d S/R when capital flow and adverse move are mild; this may indicate a healthy pullback. Allow 1.25x or +2.4% target without AI bias.',
].join('\n');

describe('anonymizer 单源匿名化防泄露安检门', () => {
  it('规范 6 段完整匿名化 Prompt + 相对倍率/百分比 + 普通英文短词白名单应严格零误报', () => {
    const leaks = scanAnonymizationLeaks(CLEAN_V2_PROMPT, {
      dynamicTickers: FULL_DYNAMIC_HL_TICKERS,
    });
    assert.deepEqual(leaks, []);
    assert.doesNotThrow(() =>
      assertPromptAnonymized(CLEAN_V2_PROMPT, { dynamicTickers: FULL_DYNAMIC_HL_TICKERS }),
    );

    // 显式验证任务要求的全部常见短词在正常英文句子中不被误杀
    const normalSentence =
      'AI is on it in at or to up do go me no so my us by as if of an am be we he op ar om im st tr M K S A B; sizing 1.25x and +2.4% gain near 7d support may work well.';
    assert.deepEqual(
      scanAnonymizationLeaks(normalSentence, { dynamicTickers: FULL_DYNAMIC_HL_TICKERS }),
      [],
    );
    for (const w of ['AI', 'IN', 'ON', 'AT', 'OP', 'AR', 'OM', 'IM', 'ST', 'TR', 'M', 'K', 'S', 'A', 'B']) {
      assert.ok(DEFAULT_COMMON_WORD_TICKER_ALLOWLIST.has(w), `白名单应包含 ${w}`);
    }
  });

  it('精准拦截 EVM 地址与截断地址指纹', () => {
    const full = scanAnonymizationLeaks('Trader 0x513b8629fe1234567890abcdef12345678904ff1 entered');
    assert.ok(full.some((l) => l.kind === 'evm_address'));

    const truncated = scanAnonymizationLeaks('Whale 0xAbCdEf01 opened position');
    assert.ok(truncated.some((l) => l.kind === 'evm_address' && l.match === '0xAbCdEf01'));
  });

  it('精准拦截动态注入的 HL 永续与 HIP-3 Ticker，并区分白名单交易修饰形态', () => {
    // 动态注入非内置冷门币
    const dynamicHits = scanAnonymizationLeaks('Signal on ZEREBRO and kpepe with flx:SILVER', {
      dynamicTickers: ['ZEREBRO', 'kPEPE', 'flx:SILVER'],
    });
    assert.ok(dynamicHits.some((l) => l.kind === 'ticker' && l.match.toUpperCase() === 'ZEREBRO'));
    assert.ok(dynamicHits.some((l) => l.kind === 'ticker' && l.match.toUpperCase() === 'KPEPE'));
    assert.ok(dynamicHits.some((l) => l.kind === 'hip3_prefix' && l.match === 'flx:SILVER'));

    // 常规内置币种与交易对后缀
    const perpHits = scanAnonymizationLeaks('Going long BTCUSDT and eth-perp and xyz:NVDA');
    assert.ok(perpHits.some((l) => l.kind === 'ticker' && l.match === 'BTCUSDT'));
    assert.ok(perpHits.some((l) => l.kind === 'ticker' && l.match === 'eth-perp'));
    assert.ok(perpHits.some((l) => l.kind === 'hip3_prefix' && l.match === 'xyz:NVDA'));

    // 边界保护：普通英文单词内嵌 ticker 子串不得误伤
    const boundarySafe = scanAnonymizationLeaks(
      'absolute method arbitrage uniform suitable solution ethereal',
      { dynamicTickers: ['SOL', 'ETH', 'ARB', 'UNI', 'SUI'] },
    );
    assert.deepEqual(boundarySafe, []);

    // 白名单短词带交易符号/后缀必须拦截
    const allowDecorated = scanAnonymizationLeaks('Watch $AI and ON-PERP and OP/USD breakout', {
      dynamicTickers: FULL_DYNAMIC_HL_TICKERS,
    });
    assert.ok(allowDecorated.some((l) => l.kind === 'ticker' && l.match === '$AI'));
    assert.ok(allowDecorated.some((l) => l.kind === 'ticker' && l.match === 'ON-PERP'));
    assert.ok(allowDecorated.some((l) => l.kind === 'ticker' && l.match === 'OP/USD'));

    // 半白名单（NEAR/LINK/FLOW）全大写或带交易符号必须拦截，小写普通英文不误杀
    assert.deepEqual(
      scanAnonymizationLeaks('price near support with smooth flow and link', {
        dynamicTickers: FULL_DYNAMIC_HL_TICKERS,
      }),
      [],
    );
    const upperSemi = scanAnonymizationLeaks('Breakout on NEAR and LINK and $flow', {
      dynamicTickers: FULL_DYNAMIC_HL_TICKERS,
    });
    assert.ok(upperSemi.some((l) => l.kind === 'ticker' && l.match === 'NEAR'));
    assert.ok(upperSemi.some((l) => l.kind === 'ticker' && l.match === 'LINK'));
    assert.ok(upperSemi.some((l) => l.kind === 'ticker' && l.match === '$flow'));
  });

  it('精准拦截 ISO 日期、4 位年份与英文月份全称/缩写，但不误杀小写情态动词 may', () => {
    const iso = scanAnonymizationLeaks('Snapshot on 2026-12-19 and 2025/03/15');
    assert.equal(iso.filter((l) => l.kind === 'iso_date').length, 2);

    const years = scanAnonymizationLeaks('Cycle peaked in 2021 and resumed in 1999 and 2026');
    assert.deepEqual(
      years.filter((l) => l.kind === 'year').map((l) => l.match),
      ['2021', '1999', '2026'],
    );

    const months = scanAnonymizationLeaks(
      'Events across Jan, February, Mar, Apr, May, Jun, July, Aug, Sept, Oct, Nov, December and may 15',
    );
    const monthMatches = months.filter((l) => l.kind === 'month_name').map((l) => l.match);
    assert.equal(monthMatches.length, 13);

    // 小写情态动词 may 不得误报
    assert.deepEqual(scanAnonymizationLeaks('This signal may fade under chop conditions'), []);
  });

  it('精准拦截绝对美元/币价与信号原价字面量，放行百分比与倍率', () => {
    const priceLeaks = scanAnonymizationLeaks(
      'Entry $1234, target 95,000, mark 88123.45, notional 500 USDC, kept 1.25x and +2.4%',
    );
    const priceMatches = priceLeaks.filter((l) => l.kind === 'absolute_price').map((l) => l.match);
    assert.ok(priceMatches.includes('$1234'));
    assert.ok(priceMatches.includes('95,000'));
    assert.ok(priceMatches.includes('88123.45'));
    assert.ok(priceMatches.some((m) => m.includes('500 USDC')));
    assert.ok(!priceMatches.some((m) => m.includes('1.25x') || m.includes('2.4%')));

    // 当前信号精确价格字面量检测（>=4 位有效数字）
    const whalePxLeak = scanAnonymizationLeaks('Current level 173.45 looks strong', {
      signalWhalePx: 173.45,
    });
    assert.ok(whalePxLeak.some((l) => l.kind === 'absolute_price' && l.match === '173.45'));

    // 小价山寨币（0.13426 / 0.004567）绝不能生成 "0.13"/"0.00" 误杀 Prompt 中的相对指标，但精确原价仍须拦截
    assert.deepEqual(
      scanAnonymizationLeaks('AdverseMove: 0.00 ATR | RangePos: 24h=0.13 | Sentiment: +0.13', {
        signalWhalePx: 0.13426,
      }),
      [],
    );
    assert.deepEqual(
      scanAnonymizationLeaks('AdverseMove: 0.00 ATR | RangePos: 24h=0.13', {
        signalWhalePx: 0.004567,
      }),
      [],
    );
    assert.ok(
      scanAnonymizationLeaks('Entry near 0.13426 breakout', { signalWhalePx: 0.13426 }).some(
        (l) => l.kind === 'absolute_price' && l.match === '0.13426',
      ),
    );
  });

  it('精准拦截 URL、媒体实体与长引号新闻标题，且 assertPromptAnonymized 抛 AnonymizationLeakError', () => {
    const text =
      'Source https://coindesk.com/news/123 via CoinDesk and Binance: "Major exchange halts withdrawals after suspected protocol exploit"';
    const leaks = scanAnonymizationLeaks(text);
    assert.ok(leaks.some((l) => l.kind === 'url'));
    assert.ok(leaks.some((l) => l.kind === 'media_entity'));
    assert.ok(leaks.some((l) => l.kind === 'quoted_headline'));

    assert.throws(
      () => assertPromptAnonymized(text, { context: 'unit-test' }),
      (err: unknown) => {
        assert.ok(err instanceof AnonymizationLeakError);
        assert.ok(err.leaks.length >= 3);
        assert.ok(err.message.includes('unit-test'));
        return true;
      },
    );
  });
});
