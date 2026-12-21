export type IntelAssetClass = 'major' | 'altcoin' | 'HIP-3' | 'market_wide';

export interface AssetAliasRecord {
  assetSymbol: string;
  alias: string;
  lang: 'en' | 'zh' | 'both';
  assetClass: IntelAssetClass;
}

export interface UniverseCoinRecord {
  coin: string;
  assetClass?: string | null;
  marketType?: string | null;
  dex?: string | null;
}

export interface MatchedAssetInfo {
  assetSymbol: string;
  assetClass: Exclude<IntelAssetClass, 'market_wide'>;
}

export interface AssetMatchResult {
  matched: MatchedAssetInfo[];
  /** 用于 CH asset_tags（保持排序去重的大写/原生规范数组） */
  assetTags: string[];
  /** 主资产：无法定位单一或具体资产时为 'MARKET' */
  primaryAsset: string;
  /** 资产大类：无明确资产时为 'market_wide' */
  assetClass: IntelAssetClass;
}

const MAJOR_SYMBOLS = new Set(['BTC', 'ETH', 'SOL']);

/** 容易与英文普通词碰撞的短 Ticker（仅在全大写显式交易上下文 $SYM / (SYM) / SYMUSDT 中匹配） */
const AMBIGUOUS_EN_WORDS = new Set([
  'AI', 'IN', 'ON', 'AT', 'OR', 'IT', 'IS', 'TO', 'UP', 'DO', 'GO', 'ME', 'NO', 'SO',
  'MY', 'US', 'BY', 'AS', 'IF', 'OF', 'AN', 'AM', 'BE', 'WE', 'HE', 'OP', 'AR', 'OM',
  'IM', 'ST', 'TR', 'OK', 'VS', 'ID', 'ALL', 'ADD', 'BIG', 'BUY', 'CAT', 'DOG', 'END',
  'GAS', 'LOW', 'MAX', 'MED', 'MIN', 'NET', 'NEW', 'NOT', 'NOW', 'OIL', 'ONE', 'OUT',
  'PRO', 'RAW', 'RED', 'RUN', 'SET', 'SKY', 'SUN', 'TOP', 'TWO', 'WIN', 'YES', 'OPEN',
  'HIGH', 'HOLD', 'LINE', 'LINK', 'LIST', 'LONG', 'LOSS', 'MAIN', 'MASK', 'MEME', 'MINT',
  'MODE', 'MORE', 'MOVE', 'NEAR', 'NONE', 'NOTE', 'ONLY', 'PLAY', 'PUMP', 'PURE', 'RATE',
  'REAL', 'RISK', 'ROSE', 'SAFE', 'SAND', 'SELL', 'SIDE', 'SIZE', 'STAR', 'TIME', 'TRUE',
  'TYPE', 'UNIT', 'USER', 'VERY', 'WELL', 'ZERO', 'ATOM', 'BAND', 'BEAM', 'BIO', 'BLAST',
  'BLUR', 'CAKE', 'CLOUD', 'COIN', 'CORE', 'CYBER', 'DATA', 'DEEP', 'DRIFT', 'EDGE',
  'EVEN', 'FAST', 'FETCH', 'FLAT', 'FLOW', 'FULL', 'GOLD', 'GRASS', 'HALF', 'ICE', 'INFO',
  'JUST', 'LAYER', 'LESS', 'LIT', 'MAGIC', 'MANA', 'META', 'OCEAN', 'PEOPLE', 'PIXEL',
  'PRIME', 'PROOF', 'RAY', 'REEF', 'RENDER', 'RUNE', 'SHORT', 'SILVER', 'STORY', 'SUPER',
  'TURBO', 'VIRTUAL', 'WAVES', 'WORLD', 'ENA', 'TON', 'UNI', 'SUI', 'ZK', 'CL', 'EUR',
  'JPY', 'GBP', 'AUD', 'CAD', 'CHF', 'CNY', 'HKD', 'USD', 'COIN', 'HOOD', 'COST', 'UBER',
]);

/** 非币种高频金融/监管缩写 */
const NON_ASSET_ACRONYMS = new Set([
  'USD', 'EUR', 'GBP', 'JPY', 'CNY', 'HKD', 'CHF', 'AUD', 'CAD',
  'SEC', 'CFTC', 'FED', 'FOMC', 'CPI', 'PPI', 'GDP', 'NFP', 'ETF', 'ETP',
  'DOJ', 'IRS', 'FINRA', 'FCA', 'MAS', 'SFC', 'ESMA', 'ECB', 'BOJ', 'PBOC',
  'VIP', 'API', 'NFT', 'DAO', 'DEX', 'CEX', 'OTC', 'KYC', 'AML', 'TVL',
  'APR', 'APY', 'ROI', 'PNL', 'ATH', 'ATL', 'UTC', 'GMT', 'EST', 'PST',
  'CEO', 'CFO', 'CTO', 'COO', 'IPO', 'ICO', 'IEO', 'IDO', 'TGE', 'MM',
  'EU', 'US', 'UK', 'JP', 'KR', 'HK', 'SG', 'UAE', 'CMS', 'RSS', 'XML',
  'AI', 'L1', 'L2', 'L3', 'RWA', 'DEFI', 'WEB3', 'PERP', 'SPOT', 'NEWS',
]);

/** 内置主流加密与常见 HIP-3 标的（美股/大宗/外汇）中英文别名种子表 */
export const DEFAULT_BASE_ALIASES: ReadonlyArray<{
  baseSymbol: string;
  aliases: ReadonlyArray<{ alias: string; lang: 'en' | 'zh' | 'both' }>;
  defaultClass: Exclude<IntelAssetClass, 'market_wide'>;
}> = [
  {
    baseSymbol: 'BTC',
    defaultClass: 'major',
    aliases: [
      { alias: 'Bitcoin', lang: 'en' },
      { alias: '比特币', lang: 'zh' },
      { alias: '大饼', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'ETH',
    defaultClass: 'major',
    aliases: [
      { alias: 'Ethereum', lang: 'en' },
      { alias: '以太坊', lang: 'zh' },
      { alias: '以太币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'SOL',
    defaultClass: 'major',
    aliases: [
      { alias: 'Solana', lang: 'en' },
      { alias: '索拉纳', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'HYPE',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Hyperliquid', lang: 'en' }],
  },
  {
    baseSymbol: 'XRP',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Ripple', lang: 'en' },
      { alias: '瑞波币', lang: 'zh' },
      { alias: '瑞波', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'DOGE',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Dogecoin', lang: 'en' },
      { alias: '狗狗币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'BNB',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Binance Coin', lang: 'en' },
      { alias: '币安币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'ADA',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Cardano', lang: 'en' },
      { alias: '艾达币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'LTC',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Litecoin', lang: 'en' },
      { alias: '莱特币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'AVAX',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Avalanche', lang: 'en' },
      { alias: '雪崩协议', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'LINK',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Chainlink', lang: 'en' }],
  },
  {
    baseSymbol: 'UNI',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Uniswap', lang: 'en' }],
  },
  {
    baseSymbol: 'ARB',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Arbitrum', lang: 'en' }],
  },
  {
    baseSymbol: 'OP',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Optimism', lang: 'en' }],
  },
  {
    baseSymbol: 'AAVE',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Aave', lang: 'en' }],
  },
  {
    baseSymbol: 'SUI',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Sui Network', lang: 'en' }],
  },
  {
    baseSymbol: 'PEPE',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Pepecoin', lang: 'en' },
      { alias: '佩佩币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'SHIB',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Shiba Inu', lang: 'en' },
      { alias: '柴犬币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'TRX',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Tron', lang: 'en' },
      { alias: '波场', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'DOT',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Polkadot', lang: 'en' },
      { alias: '波卡', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'TON',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Toncoin', lang: 'en' }],
  },
  {
    baseSymbol: 'ENA',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Ethena', lang: 'en' }],
  },
  {
    baseSymbol: 'WLD',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Worldcoin', lang: 'en' },
      { alias: '世界币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'TIA',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Celestia', lang: 'en' }],
  },
  {
    baseSymbol: 'XMR',
    defaultClass: 'altcoin',
    aliases: [
      { alias: 'Monero', lang: 'en' },
      { alias: '门罗币', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'ZEC',
    defaultClass: 'altcoin',
    aliases: [{ alias: 'Zcash', lang: 'en' }],
  },
  // ---------- HIP-3 热门美股 / 大宗商品 / 指数中英文别名 ----------
  {
    baseSymbol: 'NVDA',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Nvidia', lang: 'en' },
      { alias: '英伟达', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'TSLA',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Tesla', lang: 'en' },
      { alias: '特斯拉', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'AAPL',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Apple Inc', lang: 'en' },
      { alias: '苹果公司', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'MSFT',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Microsoft', lang: 'en' },
      { alias: '微软', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'AMZN',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Amazon', lang: 'en' },
      { alias: '亚马逊', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'GOOGL',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Alphabet', lang: 'en' },
      { alias: 'Google', lang: 'en' },
      { alias: '谷歌', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'META',
    defaultClass: 'HIP-3',
    aliases: [{ alias: 'Meta Platforms', lang: 'en' }],
  },
  {
    baseSymbol: 'AMD',
    defaultClass: 'HIP-3',
    aliases: [{ alias: 'Advanced Micro Devices', lang: 'en' }],
  },
  {
    baseSymbol: 'MSTR',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'MicroStrategy', lang: 'en' },
      { alias: '微策略', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'COIN',
    defaultClass: 'HIP-3',
    aliases: [{ alias: 'Coinbase', lang: 'en' }],
  },
  {
    baseSymbol: 'PLTR',
    defaultClass: 'HIP-3',
    aliases: [{ alias: 'Palantir', lang: 'en' }],
  },
  {
    baseSymbol: 'HOOD',
    defaultClass: 'HIP-3',
    aliases: [{ alias: 'Robinhood', lang: 'en' }],
  },
  {
    baseSymbol: 'GOLD',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Spot Gold', lang: 'en' },
      { alias: 'Gold Futures', lang: 'en' },
      { alias: '现货黄金', lang: 'zh' },
      { alias: '黄金价格', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'SILVER',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Spot Silver', lang: 'en' },
      { alias: '现货白银', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'CL',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Crude Oil', lang: 'en' },
      { alias: 'WTI Crude', lang: 'en' },
      { alias: '国际原油', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'US500',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'S&P 500', lang: 'en' },
      { alias: '标普500', lang: 'zh' },
    ],
  },
  {
    baseSymbol: 'XYZ100',
    defaultClass: 'HIP-3',
    aliases: [
      { alias: 'Nasdaq 100', lang: 'en' },
      { alias: '纳斯达克100', lang: 'zh' },
    ],
  },
];

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeAssetClass(
  symbol: string,
  hint?: string | null,
  marketType?: string | null,
): Exclude<IntelAssetClass, 'market_wide'> {
  if (hint === 'major' || hint === 'altcoin' || hint === 'HIP-3') {
    return hint;
  }
  if (symbol.includes(':') || marketType === 'hip3_perp') {
    return 'HIP-3';
  }
  if (MAJOR_SYMBOLS.has(symbol.toUpperCase())) {
    return 'major';
  }
  return 'altcoin';
}

/** 提取 HL 币种的基础大写 Ticker（kPEPE -> PEPE，xyz:NVDA -> NVDA） */
export function extractBaseTicker(symbol: string): string {
  const trimmed = symbol.trim();
  const afterDex = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1) : trimmed;
  if (/^k[A-Z0-9]+$/.test(afterDex)) {
    return afterDex.slice(1).toUpperCase();
  }
  return afterDex.toUpperCase();
}

/**
 * 根据 371+ 永续宇宙行自动构建全量资产别名种子（优先映射至实际在交易的原生/HIP-3 标的如 xyz:NVDA、kPEPE）
 */
export function buildSeedAliasesFromUniverse(
  universeCoins: readonly UniverseCoinRecord[],
): AssetAliasRecord[] {
  const records = new Map<string, AssetAliasRecord>();
  const add = (rec: AssetAliasRecord): void => {
    const key = `${rec.assetSymbol}::${rec.alias.toLowerCase()}`;
    if (!records.has(key)) {
      records.set(key, rec);
    }
  };

  // 为每个基础大写符号找到优先代表标的（原生永续优先；HIP-3 按 xyz 优先）
  const baseToPreferred = new Map<
    string,
    { symbol: string; assetClass: Exclude<IntelAssetClass, 'market_wide'> }
  >();

  for (const row of universeCoins) {
    const coin = row.coin.trim();
    if (!coin || coin.startsWith('@')) continue;
    const assetClass = normalizeAssetClass(coin, row.assetClass, row.marketType);
    const base = extractBaseTicker(coin);

    // 1) 每个宇宙币种自身符号（及去 k 前缀基础符号）直接作为别名
    add({ assetSymbol: coin, alias: coin, lang: 'both', assetClass });
    if (base && base !== coin) {
      add({ assetSymbol: coin, alias: base, lang: 'both', assetClass });
    }

    const prev = baseToPreferred.get(base);
    const isBetter =
      !prev ||
      (prev.assetClass === 'HIP-3' && assetClass !== 'HIP-3') ||
      (prev.assetClass === 'HIP-3' &&
        assetClass === 'HIP-3' &&
        coin.toLowerCase().startsWith('xyz:') &&
        !prev.symbol.toLowerCase().startsWith('xyz:'));
    if (isBetter) {
      baseToPreferred.set(base, { symbol: coin, assetClass });
    }
  }

  // 2) 将内置中英文别名表挂载到实际存在的宇宙标的（若宇宙中暂无该标的则按默认符号挂载）
  for (const seed of DEFAULT_BASE_ALIASES) {
    const preferred = baseToPreferred.get(seed.baseSymbol);
    const targetSymbol =
      preferred?.symbol ??
      (seed.defaultClass === 'HIP-3' ? `xyz:${seed.baseSymbol}` : seed.baseSymbol);
    const targetClass = preferred?.assetClass ?? seed.defaultClass;
    add({ assetSymbol: targetSymbol, alias: seed.baseSymbol, lang: 'both', assetClass: targetClass });
    for (const a of seed.aliases) {
      add({
        assetSymbol: targetSymbol,
        alias: a.alias,
        lang: a.lang,
        assetClass: targetClass,
      });
    }
  }

  return [...records.values()];
}

interface CompiledAliasRule {
  assetSymbol: string;
  assetClass: Exclude<IntelAssetClass, 'market_wide'>;
  regex: RegExp;
}

export interface CompiledAssetMatcher {
  readonly aliasCount: number;
  matchText: (text: string, fallbackTags?: readonly string[]) => AssetMatchResult;
}

/**
 * 编译高性能确定性资产别名匹配器（供工作线程与主线程零状态复用）
 */
export function compileAssetAliasMatcher(
  aliases: readonly AssetAliasRecord[],
): CompiledAssetMatcher {
  const phraseRules: CompiledAliasRule[] = [];
  const exactUpperTickers = new Map<
    string,
    { assetSymbol: string; assetClass: Exclude<IntelAssetClass, 'market_wide'> }
  >();
  const ambiguousTickers = new Map<
    string,
    { assetSymbol: string; assetClass: Exclude<IntelAssetClass, 'market_wide'> }
  >();
  const hip3ExactSymbols = new Map<
    string,
    { assetSymbol: string; assetClass: Exclude<IntelAssetClass, 'market_wide'> }
  >();

  const upsertPreferred = (
    map: Map<string, { assetSymbol: string; assetClass: Exclude<IntelAssetClass, 'market_wide'> }>,
    key: string,
    symbol: string,
    assetClass: Exclude<IntelAssetClass, 'market_wide'>,
  ) => {
    const prev = map.get(key);
    if (
      !prev ||
      (prev.assetClass === 'HIP-3' && assetClass !== 'HIP-3') ||
      (prev.assetClass === 'HIP-3' &&
        assetClass === 'HIP-3' &&
        symbol.toLowerCase().startsWith('xyz:') &&
        !prev.assetSymbol.toLowerCase().startsWith('xyz:'))
    ) {
      map.set(key, { assetSymbol: symbol, assetClass });
    }
  };

  for (const item of aliases) {
    const alias = item.alias.trim();
    const symbol = item.assetSymbol.trim();
    if (!alias || !symbol) continue;
    const assetClass = normalizeAssetClass(symbol, item.assetClass);

    if (alias.includes(':')) {
      hip3ExactSymbols.set(alias.toLowerCase(), { assetSymbol: symbol, assetClass: 'HIP-3' });
      continue;
    }

    // 含中文字符或多词英文全称（如 Bitcoin / 英伟达 / Spot Gold）
    const hasCjk = /[\u4e00-\u9fff]/.test(alias);
    const isAsciiTicker = /^[A-Za-z0-9_-]{1,12}$/.test(alias);

    if (hasCjk) {
      phraseRules.push({
        assetSymbol: symbol,
        assetClass,
        regex: new RegExp(escapeRegex(alias)),
      });
    } else if (!isAsciiTicker) {
      phraseRules.push({
        assetSymbol: symbol,
        assetClass,
        regex: new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(alias)}(?![A-Za-z0-9_])`, 'i'),
      });
    } else {
      const upper = alias.toUpperCase();
      if (NON_ASSET_ACRONYMS.has(upper) || /^\d+$/.test(upper)) continue;
      // 长度 >= 4 且非全大写的专有英文名（如 Bitcoin, Ethereum, Solana, Nvidia, Tesla, Hyperliquid）
      if (alias.length >= 4 && /[a-z]/.test(alias) && !AMBIGUOUS_EN_WORDS.has(upper)) {
        phraseRules.push({
          assetSymbol: symbol,
          assetClass,
          regex: new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(alias)}(?![A-Za-z0-9_])`, 'i'),
        });
      } else if (AMBIGUOUS_EN_WORDS.has(upper) || upper.length <= 2) {
        upsertPreferred(ambiguousTickers, upper, symbol, assetClass);
      } else {
        upsertPreferred(exactUpperTickers, upper, symbol, assetClass);
      }
    }
  }

  return {
    aliasCount: aliases.length,
    matchText(text: string, fallbackTags: readonly string[] = []): AssetMatchResult {
      const matchedMap = new Map<string, MatchedAssetInfo>();
      const register = (symbol: string, assetClass: Exclude<IntelAssetClass, 'market_wide'>) => {
        if (!matchedMap.has(symbol)) {
          matchedMap.set(symbol, { assetSymbol: symbol, assetClass });
        }
      };

      if (text) {
        // 1) 中文及英文专有名词/短语匹配
        for (const rule of phraseRules) {
          if (rule.regex.test(text)) {
            register(rule.assetSymbol, rule.assetClass);
          }
        }

        // 2) 显式 HIP-3 前缀标的（如 xyz:NVDA）
        for (const m of text.matchAll(/\b([a-z0-9_-]+:[A-Za-z0-9_-]+)\b/gi)) {
          const hit = hip3ExactSymbols.get(m[1]!.toLowerCase());
          if (hit) register(hit.assetSymbol, hit.assetClass);
        }

        // 3) 显式交易上下文：$SYM、(SYM)、SYMUSDT、SYM-PERP（允许命中单/双字母及歧义短词）
        const explicitTokens = new Set<string>();
        for (const m of text.matchAll(/\$([A-Z0-9]{1,12})\b/g)) {
          explicitTokens.add(m[1]!);
        }
        for (const m of text.matchAll(
          /\b([A-Z0-9]{1,12})(?:USDT|USDC|FDUSD|PERP|-PERP|\/USDT|\/USDC)\b/g,
        )) {
          explicitTokens.add(m[1]!);
        }
        for (const m of text.matchAll(/\(([A-Z0-9]{1,12})\)/g)) {
          explicitTokens.add(m[1]!);
        }
        for (const tok of explicitTokens) {
          if (NON_ASSET_ACRONYMS.has(tok)) continue;
          const hit = exactUpperTickers.get(tok) ?? ambiguousTickers.get(tok);
          if (hit) register(hit.assetSymbol, hit.assetClass);
        }

        // 4) 全大写非歧义 Ticker 词边界匹配
        for (const m of text.matchAll(/\b([A-Z][A-Z0-9]{2,11})\b/g)) {
          const tok = m[1]!;
          const hit = exactUpperTickers.get(tok);
          if (hit) register(hit.assetSymbol, hit.assetClass);
        }
      }

      // 5) 合并 classifier 兜底提取到的标签（映射至宇宙代表符号）
      for (const rawTag of fallbackTags) {
        const tok = rawTag.trim().toUpperCase();
        if (!tok || NON_ASSET_ACRONYMS.has(tok)) continue;
        const hit = exactUpperTickers.get(tok) ?? ambiguousTickers.get(tok);
        if (hit) {
          register(hit.assetSymbol, hit.assetClass);
        } else {
          register(tok, normalizeAssetClass(tok));
        }
      }

      const matched = [...matchedMap.values()].sort((a, b) =>
        a.assetSymbol.localeCompare(b.assetSymbol),
      );

      // assetTags 同步保留规范原生标的与基础大写 Ticker（便于 has(asset_tags, ...) 双匹配）
      const tagSet = new Set<string>();
      for (const m of matched) {
        tagSet.add(m.assetSymbol);
        const base = extractBaseTicker(m.assetSymbol);
        if (base) tagSet.add(base);
      }
      const assetTags = [...tagSet].sort();

      if (matched.length === 0) {
        return {
          matched: [],
          assetTags: [],
          primaryAsset: 'MARKET',
          assetClass: 'market_wide',
        };
      }

      // 挑选主资产：若仅 1 个资产即为其本身；多个时优先主流大盘 > 非稳定币首个
      const nonStable = matched.filter(
        (m) => !['USDT', 'USDC', 'USDE', 'DAI', 'FDUSD', 'PYUSD', 'USDS'].includes(extractBaseTicker(m.assetSymbol)),
      );
      const pool = nonStable.length > 0 ? nonStable : matched;
      const majorHit = pool.find((m) => m.assetClass === 'major');
      const primary = majorHit ?? pool[0]!;

      let resolvedClass: IntelAssetClass = primary.assetClass;
      if (pool.length > 1) {
        const allMajor = pool.every((m) => m.assetClass === 'major');
        const allHip3 = pool.every((m) => m.assetClass === 'HIP-3');
        const allAlt = pool.every((m) => m.assetClass === 'altcoin');
        resolvedClass = allMajor
          ? 'major'
          : allHip3
            ? 'HIP-3'
            : allAlt
              ? 'altcoin'
              : 'market_wide';
      }

      return {
        matched,
        assetTags,
        primaryAsset: primary.assetSymbol,
        assetClass: resolvedClass,
      };
    },
  };
}
