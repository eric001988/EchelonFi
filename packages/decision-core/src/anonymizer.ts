/** 匿名化泄露类别 */
export type AnonymizationLeakKind =
  | 'evm_address'
  | 'ticker'
  | 'hip3_prefix'
  | 'iso_date'
  | 'year'
  | 'month_name'
  | 'absolute_price'
  | 'url'
  | 'media_entity'
  | 'quoted_headline';

/** 单条匿名化泄露命中记录 */
export interface AnonymizationLeak {
  kind: AnonymizationLeakKind;
  match: string;
  index: number;
  reason: string;
}

/** 兼容设计文档命名的类型别名 */
export type LeakViolation = AnonymizationLeak;

/** 匿名化扫描配置 */
export interface AnonymizationScanOptions {
  /** 动态注入的全量 HL 永续 + HIP-3 合约 Ticker 集合（例如来自 slice_universe_coins / meta.universe） */
  dynamicTickers?: ReadonlySet<string> | readonly string[];
  /** 与设计文档 4.5 节兼容的别名，合并入 dynamicTickers */
  universeTickers?: ReadonlySet<string> | readonly string[];
  /** 当前信号真实币种（若提供则强制纳入检测） */
  signalCoin?: string | null;
  /** 当前信号成交价（超过 4 位有效数字时额外检测裸字面量） */
  signalWhalePx?: number | null;
  /** 额外放行的普通词白名单（仅豁免无交易后缀的普通词形态） */
  allowedWords?: ReadonlySet<string> | readonly string[];
  /** 是否扫描知名媒体/交易所/机构实体名，默认 true */
  checkMediaEntities?: boolean;
  /** 是否扫描疑似长新闻标题引号串，默认 true */
  checkQuotedHeadlines?: boolean;
}

/**
 * 与普通英文短词、交易术语或技术指标高频碰撞的 Ticker 严格白名单。
 * 命中此白名单的短词不会以普通英文形态误报，仅在明确带交易修饰符（如 `$AI`、`ON-PERP`、`OP/USD`、`OPUSDT`）时拦截。
 */
export const DEFAULT_COMMON_WORD_TICKER_ALLOWLIST: ReadonlySet<string> = new Set([
  // 单字母（含 L/W/R/M/K/S/A/B/X 等常见缩写与倍率）
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
  'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
  // 常见 2 字母英文词与缩写（含任务规范列举项）
  'AI', 'IN', 'ON', 'AT', 'OR', 'IT', 'IS', 'TO', 'UP', 'DO', 'GO',
  'ME', 'NO', 'SO', 'MY', 'US', 'BY', 'AS', 'IF', 'OF', 'AN', 'AM',
  'BE', 'WE', 'HE', 'OP', 'AR', 'OM', 'IM', 'ST', 'TR', 'OK', 'VS',
  'ID', 'EV', 'WR', 'PF', 'RT', 'DD', 'SR', 'TV',
  // Prompt / 交易指标 / 通用英文高频词
  'ALL', 'ADD', 'ADX', 'ATR', 'AVG', 'BUY', 'BIG', 'CPI', 'DDX', 'EMA',
  'END', 'ETF', 'LOW', 'MAX', 'MED', 'MIN', 'MTF', 'NET', 'NEW', 'NOT',
  'ONE', 'PIT', 'PRO', 'RAW', 'RSS', 'RUN', 'SET', 'TOP', 'TWO', 'VOL',
  'WIN', 'BASE', 'BOTH', 'COPY', 'CORE', 'DATA', 'DEEP', 'EDGE', 'EVEN',
  'FAST', 'FLAT', 'FULL', 'HALF', 'HIGH', 'HOLD', 'INFO', 'JUST', 'LESS',
  'LINE', 'LIST', 'LONG', 'LOSS', 'MAIN', 'MODE', 'MORE', 'NONE', 'NOTE',
  'ONLY', 'OPEN', 'PURE', 'RATE', 'REAL', 'RISK', 'SAFE', 'SELL', 'SIDE',
  'SIZE', 'TIER', 'TIME', 'TRUE', 'TYPE', 'UNIT', 'USER', 'VERY', 'WELL',
  'ZERO', 'CLOSE', 'SHORT', 'NEVER', 'MAY',
]);

/**
 * 在普通英文小写句子中极常见（如 "near 7d S/R"、"adverse move"、"capital flow"），
 * 但全大写独立词出现（如 `NEAR`、`LINK`、`FLOW`、`MOVE`）几乎必为真实币种的半白名单。
 */
const CASE_SENSITIVE_UPPER_TICKERS: ReadonlySet<string> = new Set([
  'NEAR', 'LINK', 'FLOW', 'MOVE', 'ATOM', 'LAYER', 'SUPER', 'GAS', 'BAN',
  'RED', 'PUMP', 'PEOPLE', 'RENDER', 'VIRTUAL', 'GRASS', 'TURBO', 'PIXEL',
  'MEME', 'CAT', 'DOG', 'SUN', 'SKY', 'ICE', 'BIO', 'RUNE', 'SAND', 'MANA',
  'CAKE', 'OCEAN', 'MASK', 'BEAM', 'BLUR', 'ROSE', 'BAND', 'WAVES', 'FETCH',
  'REEF', 'MINT', 'APE', 'LIT', 'RAY', 'STAR', 'CLOUD', 'DRIFT',
  'LISTA', 'BLAST', 'CYBER', 'MAGIC', 'PRIME', 'WORLD', 'STORY', 'PROOF',
  // 371 币全量宇宙（含 HIP-3）中与正常英文小写单词碰撞的词：全大写独立词或带交易后缀仍严格拦截，小写普通英文不误报
  'STABLE', 'NOW', 'COST', 'COIN', 'OTHERS', 'PROVE', 'USUAL', 'USELESS',
  'INIT', 'ALT', 'COMP', 'DASH', 'MET', 'NIL', 'APP', 'ARM', 'BOT', 'BIRD',
  'GOLD', 'SILVER', 'COPPER', 'SNOW', 'META', 'HYPER', 'CHIP', 'BABY',
  'TREAD', 'LITE', 'ACE', 'APEX', 'ANIME', 'BANANA', 'BIGTIME', 'GOAT',
  'GRAM', 'MEGA', 'PURR', 'RESOLV', 'SAGA', 'SYRUP', 'ZEN', 'TOTAL2', 'VAR',
]);

/** 默认内置核心永续与 HIP-3 常见标的底表（与动态注入列表自动合并去重） */
const BUILTIN_CORE_TICKERS: readonly string[] = [
  'BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'BNB', 'SUI', 'ADA', 'LTC',
  'AVAX', 'LINK', 'AAVE', 'UNI', 'ARB', 'NEAR', 'ATOM', 'PEPE', 'WIF',
  'TAO', 'TON', 'APT', 'TIA', 'SEI', 'PENDLE', 'ENA', 'EIGEN', 'BERA',
  'FARTCOIN', 'PENGU', 'TRUMP', 'ZEC', 'BCH', 'DOT', 'FIL', 'INJ', 'CRV',
  'LDO', 'MKR', 'SNX', 'DYDX', 'GMX', 'WLD', 'JUP', 'PYTH', 'BONK', 'SHIB',
  'FLOKI', 'TRX', 'XLM', 'HBAR', 'POPCAT', 'MOODENG', 'VIRTUAL', 'RENDER',
  'NVDA', 'TSLA', 'AMD', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'MSTR', 'HOOD',
];

const BUILTIN_HIP3_PREFIXES: readonly string[] = ['xyz', 'para', 'hyna', 'flx', 'vntl', 'km'];

const MEDIA_ENTITIES: readonly string[] = [
  'CoinDesk', 'Cointelegraph', 'The Block', 'Decrypt', 'Blockworks', 'DL News',
  'Odaily', 'PANews', 'WuBlockchain', 'BlockBeats', 'Binance', 'Coinbase',
  'Bybit', 'OKX', 'Kraken', 'Bitget', 'FTX', 'BlackRock', 'MicroStrategy', 'Powell',
  'Alternative.me', 'DefiLlama', 'CoinGecko',
];

// 预编译静态正则
const RE_EVM_ADDRESS = /\b0x[0-9a-fA-F]{6,}\b/g;
const RE_ISO_DATE = /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g;
const RE_YEAR = /\b(199\d|20[0-3]\d)\b/g;
const RE_MONTH_UNAMBIGUOUS =
  /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/gi;
const RE_MONTH_MAY =
  /\b(?:May|MAY)\b|\bmay\s+\d{1,2}(?:st|nd|rd|th)?\b|\b\d{1,2}(?:st|nd|rd|th)?\s+may\b/g;
const RE_DOLLAR_PRICE = /\$\s?\d[\d,]*(?:\.\d+)?[kKmMbB]?\b/g;
const RE_THOUSAND_SEP_NUMBER = /(?<![A-Za-z0-9_])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![A-Za-z0-9_%xX])/g;
const RE_LARGE_BARE_PRICE =
  /(?<![A-Za-z0-9_$.+-])\d{5,}(?:\.\d+)?(?!(?:[A-Za-z0-9_%xX]|ms\b|min\b|bps\b))/g;
const RE_EXPLICIT_PRICE_CONTEXT =
  /\b(?:price|px|entry|mark|mid)\s*[:=@]\s*\d{2,}(?:\.\d+)?(?![%xX])|\b\d{2,}(?:\.\d+)?\s*(?:USD|USDC|USDT)\b/gi;
const RE_URL = /https?:\/\/[^\s<>)"']+/gi;
const RE_QUOTED_HEADLINE = /"([^"\n]{32,220})"/g;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const RE_MEDIA_ENTITY = new RegExp(
  `(?<![A-Za-z0-9_])(?:${MEDIA_ENTITIES.map(escapeRegex).join('|')})(?![A-Za-z0-9_])`,
  'gi',
);

function collectMatches(
  text: string,
  regex: RegExp,
  kind: AnonymizationLeakKind,
  reasonFor: (match: string) => string,
  out: AnonymizationLeak[],
  skipRange?: (start: number, end: number) => boolean,
): void {
  regex.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const match = m[0];
    const start = m.index;
    const end = start + match.length;
    if (match.length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    if (skipRange && skipRange(start, end)) continue;
    out.push({ kind, match, index: start, reason: reasonFor(match) });
  }
}

function normalizeTickerInputs(options?: AnonymizationScanOptions): {
  regularTickers: string[];
  upperOnlyTickers: string[];
  strictAllowTickers: string[];
  hip3Prefixes: string[];
} {
  const extraAllow = new Set<string>();
  if (options?.allowedWords) {
    for (const w of options.allowedWords) {
      const norm = w.trim().toUpperCase();
      if (norm) extraAllow.add(norm);
    }
  }

  const hip3PrefixSet = new Set<string>(BUILTIN_HIP3_PREFIXES);
  const rawTickers = new Set<string>(BUILTIN_CORE_TICKERS);

  const ingest = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('@')) return;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      const prefix = trimmed.slice(0, colonIdx).toLowerCase();
      const base = trimmed.slice(colonIdx + 1).toUpperCase();
      if (/^[a-z0-9_-]+$/.test(prefix)) hip3PrefixSet.add(prefix);
      if (base) rawTickers.add(base);
      return;
    }
    const slashIdx = trimmed.indexOf('/');
    const rawBase = slashIdx > 0 ? trimmed.slice(0, slashIdx) : trimmed;
    const kPrefixed = /^k([A-Z][A-Z0-9]{2,})$/.exec(rawBase);
    if (kPrefixed && kPrefixed[1]) rawTickers.add(kPrefixed[1]);
    const base = rawBase.toUpperCase();
    if (base) rawTickers.add(base);
  };

  if (options?.dynamicTickers) {
    for (const t of options.dynamicTickers) ingest(t);
  }
  if (options?.universeTickers) {
    for (const t of options.universeTickers) ingest(t);
  }
  if (options?.signalCoin) {
    ingest(options.signalCoin);
  }

  const regularTickers: string[] = [];
  const upperOnlyTickers: string[] = [];
  const strictAllowTickers: string[] = [];

const RE_UNIT_LIKE_TICKER = /^\d+(?:S|M|H|D|W|X|K|R|MIN|MS|BPS)$/;

  for (const ticker of rawTickers) {
    if (!/^[A-Z0-9][A-Z0-9_-]*$/.test(ticker)) continue;
    // 剔除纯数字 ticker 防止干扰常规数值
    if (/^\d+$/.test(ticker)) continue;
    if (
      DEFAULT_COMMON_WORD_TICKER_ALLOWLIST.has(ticker) ||
      extraAllow.has(ticker) ||
      RE_UNIT_LIKE_TICKER.test(ticker)
    ) {
      strictAllowTickers.push(ticker);
    } else if (CASE_SENSITIVE_UPPER_TICKERS.has(ticker)) {
      upperOnlyTickers.push(ticker);
    } else {
      regularTickers.push(ticker);
    }
  }

  // 长词优先匹配，避免子串遮蔽
  const byLenDesc = (a: string, b: string) => b.length - a.length || a.localeCompare(b);
  regularTickers.sort(byLenDesc);
  upperOnlyTickers.sort(byLenDesc);
  strictAllowTickers.sort(byLenDesc);

  return {
    regularTickers,
    upperOnlyTickers,
    strictAllowTickers,
    hip3Prefixes: [...hip3PrefixSet].sort(byLenDesc),
  };
}

/**
 * 单源匿名化防泄露扫描器（Prompt Assembler 与 `yarn wiki:verify` 唯一共用实现）。
 * 零外部状态、零系统时钟依赖，耗时 < 0.2ms。
 */
export function scanAnonymizationLeaks(
  text: string,
  options?: AnonymizationScanOptions,
): AnonymizationLeak[] {
  if (!text) return [];
  const leaks: AnonymizationLeak[] = [];

  // 1. EVM 钱包地址或截断地址指纹
  collectMatches(
    text,
    RE_EVM_ADDRESS,
    'evm_address',
    (m) => `检测到 EVM 地址或地址指纹: ${m}`,
    leaks,
  );

  // 2. URL（新闻链接/来源地址）
  collectMatches(text, RE_URL, 'url', (m) => `检测到 URL 链接: ${m}`, leaks);

  // 3. ISO / 斜杠 / 点分绝对日期（记录区间避免与 4 位年份重复上报同一片段）
  const isoDateRanges: Array<[number, number]> = [];
  collectMatches(
    text,
    RE_ISO_DATE,
    'iso_date',
    (m) => `检测到绝对日期: ${m}`,
    leaks,
  );
  for (const l of leaks) {
    if (l.kind === 'iso_date') isoDateRanges.push([l.index, l.index + l.match.length]);
  }
  const inIsoDate = (start: number, end: number) =>
    isoDateRanges.some(([s, e]) => start >= s && end <= e);

  // 4. 4 位年份 (1990-2039)
  collectMatches(
    text,
    RE_YEAR,
    'year',
    (m) => `检测到 4 位绝对年份: ${m}`,
    leaks,
    inIsoDate,
  );

  // 5. 英文月份全称与缩写
  collectMatches(
    text,
    RE_MONTH_UNAMBIGUOUS,
    'month_name',
    (m) => `检测到英文月份名称: ${m}`,
    leaks,
  );
  collectMatches(
    text,
    RE_MONTH_MAY,
    'month_name',
    (m) => `检测到英文月份名称: ${m}`,
    leaks,
  );

  // 6. 绝对美元/币价（保留 1.25x、+2.4%、bps、时间单位等相对值）
  const priceRanges: Array<[number, number]> = [];
  const inPrice = (start: number, end: number) =>
    priceRanges.some(([s, e]) => start < e && end > s);
  const recordPrice = (re: RegExp, label: string) => {
    const before = leaks.length;
    collectMatches(text, re, 'absolute_price', (m) => `${label}: ${m}`, leaks, inPrice);
    for (let i = before; i < leaks.length; i += 1) {
      const l = leaks[i]!;
      priceRanges.push([l.index, l.index + l.match.length]);
    }
  };
  recordPrice(RE_DOLLAR_PRICE, '检测到绝对美元金额/价格');
  recordPrice(RE_THOUSAND_SEP_NUMBER, '检测到千分位绝对价格/金额');
  recordPrice(RE_LARGE_BARE_PRICE, '检测到高位绝对价格/时间戳');
  recordPrice(RE_EXPLICIT_PRICE_CONTEXT, '检测到显式价格/法币报价');

  // 若传入当前信号价格且有效数字 >= 4 位，额外检测精确字面量
  if (
    options?.signalWhalePx !== undefined &&
    options.signalWhalePx !== null &&
    Number.isFinite(options.signalWhalePx) &&
    options.signalWhalePx > 0
  ) {
    const countSigDigits = (s: string) =>
      s.replace(/[^0-9]/g, '').replace(/^0+/, '').replace(/0+$/, '').length;
    const rawStr = String(options.signalWhalePx);
    if (countSigDigits(rawStr) >= 4) {
      const candidates = new Set<string>([rawStr]);
      if (rawStr.includes('.') && options.signalWhalePx >= 10) {
        const fixed2 = options.signalWhalePx.toFixed(2);
        // 仅当 toFixed(2) 仍保留 >= 4 位有效数字时才加入候选，杜绝小价币生成 "0.00"/"0.13" 误杀相对指标
        if (countSigDigits(fixed2) >= 4) {
          candidates.add(fixed2);
        }
      }
      const pxRe = new RegExp(
        `(?<![A-Za-z0-9_])(?:${[...candidates].map(escapeRegex).join('|')})(?![A-Za-z0-9_%xX])`,
        'g',
      );
      recordPrice(pxRe, '检测到当前信号真实成交价字面量');
    }
  }

  // 7. 动态全量 HL 永续 + HIP-3 合约 Ticker 与前缀
  const { regularTickers, upperOnlyTickers, strictAllowTickers, hip3Prefixes } =
    normalizeTickerInputs(options);

  if (hip3Prefixes.length > 0) {
    const hip3Re = new RegExp(
      `(?<![A-Za-z0-9_])(?:${hip3Prefixes.map(escapeRegex).join('|')}):[A-Za-z0-9_-]+`,
      'gi',
    );
    collectMatches(text, hip3Re, 'hip3_prefix', (m) => `检测到 HIP-3 合约标识: ${m}`, leaks);
  }

  if (regularTickers.length > 0) {
    const regularRe = new RegExp(
      `(?<![A-Za-z0-9_])(?:${regularTickers.map(escapeRegex).join('|')})(?:[-/]?(?:PERP|USDT|USDC|USD))?(?![A-Za-z0-9_])`,
      'gi',
    );
    collectMatches(text, regularRe, 'ticker', (m) => `检测到真实合约币种 Ticker: ${m}`, leaks);
  }

  if (upperOnlyTickers.length > 0) {
    const joined = upperOnlyTickers.map(escapeRegex).join('|');
    // 全大写独立词，或任意大小写带交易符号/后缀（如 $near、near-perp、NEAR/USD）
    const upperRe = new RegExp(`(?<![A-Za-z0-9_])(?:${joined})(?![A-Za-z0-9_])`, 'g');
    collectMatches(text, upperRe, 'ticker', (m) => `检测到真实合约币种 Ticker: ${m}`, leaks);

    const upperDecoratedRe = new RegExp(
      `(?:\\$(?:${joined})(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?:${joined})(?:[-/](?:PERP|USD|USDC|USDT)|PERP|USDT|USDC)(?![A-Za-z0-9_]))`,
      'gi',
    );
    const existingStarts = new Set(leaks.filter((l) => l.kind === 'ticker').map((l) => l.index));
    collectMatches(
      text,
      upperDecoratedRe,
      'ticker',
      (m) => `检测到带交易标识的合约币种 Ticker: ${m}`,
      leaks,
      (start) => existingStarts.has(start),
    );
  }

  if (strictAllowTickers.length > 0) {
    const joined = strictAllowTickers.map(escapeRegex).join('|');
    // 白名单短词仅匹配精确全大写带明确交易符号/后缀形态，防误伤普通英文
    const allowDecoratedRe = new RegExp(
      `(?:\\$(?:${joined})(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?:${joined})(?:[-/](?:PERP|USD|USDC|USDT)|-PERP|USDT)(?![A-Za-z0-9_]))`,
      'g',
    );
    collectMatches(
      text,
      allowDecoratedRe,
      'ticker',
      (m) => `检测到带交易后缀的白名单币种 Ticker: ${m}`,
      leaks,
    );
  }

  // 8. 知名媒体/交易所/人物实体名（默认开启）
  if (options?.checkMediaEntities ?? true) {
    collectMatches(
      text,
      RE_MEDIA_ENTITY,
      'media_entity',
      (m) => `检测到真实媒体/交易所/实体名称: ${m}`,
      leaks,
    );
  }

  // 9. 疑似带引号的长新闻标题（默认开启；仅匹配 >=32 字符且含 >=5 个词的引号串，防误伤短标签）
  if (options?.checkQuotedHeadlines ?? true) {
    RE_QUOTED_HEADLINE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = RE_QUOTED_HEADLINE.exec(text)) !== null) {
      const inner = m[1] ?? '';
      const words = inner.trim().split(/\s+/).filter(Boolean);
      if (words.length >= 5) {
        leaks.push({
          kind: 'quoted_headline',
          match: m[0],
          index: m.index,
          reason: `检测到疑似未脱敏引号长标题/原文片段: ${m[0].slice(0, 48)}`,
        });
      }
    }
  }

  // 按位置与类别确定性排序
  leaks.sort((a, b) => a.index - b.index || a.kind.localeCompare(b.kind) || a.match.localeCompare(b.match));
  return leaks;
}

/** 匿名化安检门阻断异常 */
export class AnonymizationLeakError extends Error {
  readonly leaks: readonly AnonymizationLeak[];

  constructor(leaks: readonly AnonymizationLeak[], context?: string) {
    const preview = leaks
      .slice(0, 5)
      .map((l) => `[${l.kind}] "${l.match}"@${l.index}`)
      .join(', ');
    const suffix = leaks.length > 5 ? ` ... (共 ${leaks.length} 处)` : '';
    const prefix = context ? `匿名化安检门拦截 (${context})` : '匿名化安检门拦截';
    super(`${prefix}: 发现 ${leaks.length} 处潜在记忆泄露风险: ${preview}${suffix}`);
    this.name = 'AnonymizationLeakError';
    this.leaks = leaks;
  }
}

/**
 * 强断言文本已完全匿名化；若检出任意泄露项则立即抛出 AnonymizationLeakError 阻断发送/编译。
 */
export function assertPromptAnonymized(
  text: string,
  options?: AnonymizationScanOptions & { context?: string },
): void {
  const leaks = scanAnonymizationLeaks(text, options);
  if (leaks.length > 0) {
    throw new AnonymizationLeakError(leaks, options?.context);
  }
}
