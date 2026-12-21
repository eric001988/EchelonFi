export const CLASSIFIER_VERSION = 'rule-v1' as const;

export const EVENT_CATEGORIES = [
  'none',
  'macro_rate_cpi',
  'regulatory_enforcement',
  'exchange_or_protocol_hack',
  'stablecoin_depeg',
  'liquidation_cascade',
  'etf_or_institutional_flow',
  'market_structure_other',
] as const;

export type EventCategory = (typeof EVENT_CATEGORIES)[number];

export const IMPACT_SCOPES = [
  'market_wide',
  'major_only',
  'altcoin_sector',
  'single_asset_isolated',
] as const;

export type ImpactScope = (typeof IMPACT_SCOPES)[number];

export interface EventClassificationResult {
  event_category: EventCategory;
  impact_scope: ImpactScope;
  severity_level: 0 | 1 | 2 | 3 | 4;
  sentiment_score: number;
  asset_tags: string[];
  event_dedup_bucket: string;
  classifier_version: typeof CLASSIFIER_VERSION;
}

const BUCKET_WINDOW_MS = 1_800_000; // 30 分钟跨语种事件聚合桶
const MAJOR_ASSETS = new Set(['BTC', 'ETH', 'SOL']);

/** 主流与高活跃永续币种 Ticker（配合安全词边界提取，供 SQL has(asset_tags, coin) 过滤，严禁入 Prompt） */
const KNOWN_TICKERS = new Set([
  'BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'DOGE', 'BNB', 'SUI', 'ADA', 'LTC',
  'AVAX', 'LINK', 'AAVE', 'UNI', 'ARB', 'OP', 'WIF', 'PEPE', 'NEAR', 'APT',
  'TIA', 'TON', 'TRX', 'DOT', 'BCH', 'SHIB', 'PENGU', 'ENA', 'PENDLE', 'JUP',
  'ONDO', 'TAO', 'FET', 'RENDER', 'INJ', 'SEI', 'ATOM', 'FIL', 'MKR', 'LDO',
  'CRV', 'SNX', 'COMP', 'DYDX', 'GMX', 'BERA', 'TRUMP', 'FARTCOIN', 'VIRTUAL',
  'ZEC', 'XMR', 'ETC', 'ALGO', 'HBAR', 'ICP', 'STX', 'IMX', 'STRK', 'ZK',
  'EIGEN', 'ETHFI', 'WLD', 'PYTH', 'BONK', 'FLOKI', 'ORDI', 'SATS', 'KAS',
  'USDT', 'USDC', 'USDE', 'DAI', 'FDUSD', 'PYUSD', 'USDS',
]);

/** 常见英文短词容易误触发的 Ticker（仅在明确交易上下文如 $OP / (OP) / OPUSDT 时提取） */
const AMBIGUOUS_SHORT_TICKERS = new Set(['OP', 'ZK', 'ENA', 'TON', 'NEAR', 'LINK', 'UNI', 'SUI']);

/** 英文全称与中文币名到规范 Ticker 映射 */
const NAME_TO_TICKER: Array<[RegExp, string]> = [
  [/\bbitcoin\b|比特币|大饼/i, 'BTC'],
  [/\bethereum\b|\bether\b|以太坊|以太币/i, 'ETH'],
  [/\bsolana\b|索拉纳/i, 'SOL'],
  [/\bhyperliquid\b/i, 'HYPE'],
  [/\bripple\b|瑞波币|瑞波/i, 'XRP'],
  [/\bdogecoin\b|狗狗币/i, 'DOGE'],
  [/\bbinance\s+coin\b|币安币/i, 'BNB'],
  [/\bcardano\b|艾达币/i, 'ADA'],
  [/\blitecoin\b|莱特币/i, 'LTC'],
  [/\bavalanche\b|雪崩协议/i, 'AVAX'],
  [/\bchainlink\b/i, 'LINK'],
  [/\buniswap\b/i, 'UNI'],
  [/\barbitrum\b/i, 'ARB'],
  [/\boptimism\b/i, 'OP'],
  [/\baave\b/i, 'AAVE'],
  [/\btether\b|泰达币/i, 'USDT'],
  [/\bcircle\b.*\busdc\b|\busdc\b/i, 'USDC'],
  [/\bethena\b/i, 'ENA'],
  [/\btron\b|波场/i, 'TRX'],
  [/\bpolkadot\b|波卡/i, 'DOT'],
  [/\bshiba\s+inu\b|柴犬币/i, 'SHIB'],
  [/\btoncoin\b/i, 'TON'],
  [/\bcelestia\b/i, 'TIA'],
  [/\bworldcoin\b|世界币/i, 'WLD'],
  [/\bmonero\b|门罗币/i, 'XMR'],
  [/\bzcash\b/i, 'ZEC'],
];

/** 忽略非币种的大写英文缩写（常见机构、法规与金融术语） */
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

/** 从中英文标题/摘要中确定性提取规范化币种标签（排序去重） */
export function extractAssetTags(text: string): string[] {
  const tags = new Set<string>();
  if (!text) return [];

  for (const [pattern, ticker] of NAME_TO_TICKER) {
    if (pattern.test(text)) {
      tags.add(ticker);
    }
  }

  // 1) 显式交易形态：$BTC、BTCUSDT、ETH/USDT、(HYPE)
  for (const m of text.matchAll(/\$([A-Z]{2,10})\b/g)) {
    const t = m[1]!;
    if (!NON_ASSET_ACRONYMS.has(t) && KNOWN_TICKERS.has(t)) tags.add(t);
  }
  for (const m of text.matchAll(/\b([A-Z0-9]{2,10})(?:USDT|USDC|FDUSD|PERP|-PERP|\/USDT|\/USDC)\b/g)) {
    const t = m[1]!;
    if (!NON_ASSET_ACRONYMS.has(t) && !/^\d+$/.test(t)) {
      tags.add(t);
    }
  }
  for (const m of text.matchAll(/\(([A-Z0-9]{2,10})\)/g)) {
    const t = m[1]!;
    if (!NON_ASSET_ACRONYMS.has(t) && !/^\d+$/.test(t)) {
      if (KNOWN_TICKERS.has(t) || t.length >= 3) {
        tags.add(t);
      }
    }
  }

  // 2) 非歧义已知主流 Ticker 词边界匹配（大小写敏感匹配全大写，避免把英文小写普通词误判为币种）
  for (const m of text.matchAll(/\b([A-Z]{3,10})\b/g)) {
    const t = m[1]!;
    if (KNOWN_TICKERS.has(t) && !AMBIGUOUS_SHORT_TICKERS.has(t) && !NON_ASSET_ACRONYMS.has(t)) {
      tags.add(t);
    }
  }

  return [...tags].sort();
}

/** 计算跨语种 30 分钟同事件去重桶 */
export function computeEventDedupBucket(params: {
  eventCategory: EventCategory;
  impactScope: ImpactScope;
  assetTags: readonly string[];
  publishedAtMs: number;
}): string {
  const sortedAssets = [...new Set(params.assetTags.map((a) => a.toUpperCase()))].sort();
  const bucket30m = Math.floor(params.publishedAtMs / BUCKET_WINDOW_MS);
  return `${params.eventCategory}:${params.impactScope}:${sortedAssets.join(',')}:${bucket30m}`;
}

/**
 * 计算严格防前视的 PIT 生效可见时间戳 (effective_available_at_ms)
 * - 历史回溯源 (isBackfilled=true): publishedAtMs + pubLagMs
 *   - Alternative.me F&G: pubLagMs = 3_600_000 (1h)
 *   - Binance CMS 历史公告: pubLagMs = 300_000 (5m)
 * - 实时采集源 (isBackfilled=false):
 *   - 9 路 RSS / Binance 实时: max(ingestedAtMs, publishedAtMs + pubLagMs)
 *     既保证绝不早于本地真实抓到时间 ingestedAtMs，也保证至少有保守发布滞后缓冲 pubLagMs (300_000)
 */
export function computeEffectiveAvailableAtMs(params: {
  publishedAtMs: number;
  ingestedAtMs: number;
  isBackfilled: boolean;
  pubLagMs: number;
  fixedLagOnly?: boolean;
}): number {
  const lagged = params.publishedAtMs + params.pubLagMs;
  if (params.isBackfilled || params.fixedLagOnly) {
    return lagged;
  }
  return Math.max(params.ingestedAtMs, lagged);
}

// ---------- 双语 rule-v1 关键词词典（与 DATA_CENTER_AND_REFACTOR_SPEC.md 第 4.5 节严格对齐） ----------

const STABLECOIN_TOKEN_RE = /\b(usdt|usdc|usde|dai|fdusd|tusd|busd|pyusd|stablecoin)\b|稳定币|泰达/i;
const STABLECOIN_DEPEG_RE =
  /\b(depeg|de-peg|peg\s+lost|lost\s+peg|loses\s+peg|unpegged|reserve\s+audit|bank\s+run|redemption\s+halt)\b|脱锚|锚定偏离|失锚|稳定币危机|储备不足|挤兑/i;
const STABLECOIN_SEVERE_RE =
  /\b(collapse|below\s+\$?0\.9[0-5]|severe\s+depeg|insolvent|redemption\s+suspend)\b|严重脱锚|脱锚危机|跌破\s*0\.9|暂停赎回|崩盘/i;

const HACK_RE =
  /\b(hack(?:ed|er|s)?|exploit(?:ed|s)?|drained|stolen|security\s+breach|breach|halt(?:s|ed)?\s+withdraw|withdrawals?\s+(?:halt|suspend|pause)|insolvent|bankrupt|rug\s*pull|attack(?:ed)?|vulnerabilit(?:y|ies)|compromised)\b|被黑|黑客|漏洞攻击|盗取|被盗|暂停提现|停止提现|资不抵债|破产|安全事件|攻击事件|私钥泄露/i;
const MAJOR_VENUE_RE =
  /\b(binance|coinbase|okx|bybit|kraken|bitfinex|upbit|hyperliquid|deribit|bitget|kucoin|gate\.io|ftx|mt\.?\s*gox)\b|币安|欧易|火币|头部交易所|主流交易所/i;
const HACK_EXTREME_RE =
  /\b(billion|\$\d{3,}\s*m|100m|500m|insolvent|bankrupt|chapter\s+11|halt(?:s|ed)?\s+withdraw)\b|亿美元|数亿|十亿|资不抵债|暂停提现|破产/i;

const REGULATORY_RE =
  /\b(sec\s+sues?|sec\s+charge|sec\s+lawsuit|cftc|sanction(?:s|ed)?|ban(?:s|ned)?|indict(?:s|ed|ment)?|wells\s+notice|restricts?|enforcement|crackdown|freeze(?:s|d)?|seize(?:s|d)?|subpoena|regulator(?:y|s)?\s+(?:action|probe|investigation|fine)|fined\s+\$|guilty\s+plea|doj\s+charges?)\b|起诉|制裁|禁止|监管执法|冻结|限制交易|查封|罚款|违法|刑事指控|监管打击|牌照吊销|调查/i;
const REGULATORY_SEVERE_RE =
  /\b(sanction(?:s|ed)?|ban(?:s|ned)?|criminal|indict|seize|freeze|shutdown|guilty|multi-billion)\b|全面禁止|制裁|刑事|冻结|查封|吊销|重罚/i;
const REGULATORY_MACRO_ENTITY_RE =
  /\b(sec|cftc|doj|treasury|eu|european\s+union|us\s+congress|white\s+house|china|hong\s+kong|japan|korea|uk|fca|miCa|binance|coinbase|okx|tether)\b|欧盟|美国|中国|央行|证监会|司法部|财政部|国家级|币安|头部交易所/i;

const MACRO_RE =
  /\b(fomc|fed\s+rate|federal\s+reserve|fed\s+cut|fed\s+hike|rate\s+cut|rate\s+hike|cpi|pce|ppi|powell|nonfarm|non-farm|payroll|tariff(?:s)?|recession|interest\s+rate|inflation|treasury\s+yield|central\s+bank|ecb|boj|gdp|trade\s+war)\b|美联储|降息|加息|通胀|非农|关税|利率决议|鲍威尔|衰退|央行|贸易战|宏观/i;
const MACRO_SHOCK_RE =
  /\b(emergency|unexpected|surprise|shock|hotter\s+than\s+expected|surge|tariff\s+war|recession\s+fear|50\s*bps|75\s*bps|hawkish\s+surprise)\b|超预期|紧急|突袭|大幅加息|黑天鹅|崩盘|衰退警报|关税升级/i;

const LIQUIDATION_RE =
  /\b(liquidat(?:ed|ion|ions)|liquidation\s+cascade|flash\s+crash|wipeout|wiped\s+out|margin\s+call|bloodbath|plunge(?:s|d)?|crash(?:es|ed)?\s+\d+%)\b|爆仓|连环清算|插针暴跌|全网清算|闪崩|大清算|血洗/i;
const LIQUIDATION_SEVERE_RE =
  /\b(billion|\$\d{3,}\s*m|cascade|flash\s+crash|wipeout)\b|亿美元|数亿|连环清算|闪崩|史诗级爆仓/i;

const ETF_FLOW_RE =
  /\b(spot\s+etf|etf\s+(?:inflow|outflow|approval|approved|filing|flow)|net\s+inflow|net\s+outflow|blackrock|fidelity|grayscale|microstrategy|strategy\s+buys|treasury\s+buy|institutional\s+(?:buying|inflow|adoption|allocation)|sovereign\s+fund)\b|现货\s*etf|etf\s*净流入|etf\s*净流出|净流入|净流出|机构增持|贝莱德|微策略|机构入场|主权基金/i;

const MARKET_STRUCTURE_RE =
  /\b(delist(?:s|ed|ing)?|removal\s+of|new\s+listing|will\s+list|perpetual(?:\s+contract)?|futures\s+will\s+launch|mainnet\s+upgrade|network\s+upgrade|hard\s+fork|token\s+unlock|cliff\s+unlock|suspend(?:s|ed)?\s+deposit|maintenance|collateral\s+ratio|leverage\s+(?:and\s+)?margin|airdrop|token\s+swap|rebrand)\b|下架|移除交易对|上线永续|上线合约|新币上线|大额解锁|解锁|主网升级|网络升级|硬分叉|暂停充提|系统维护|杠杆与保证金|空投|置换/i;

const POSITIVE_CUES_RE =
  /\b(inflow|approv(?:al|ed|es)|launch(?:es|ed)?|will\s+list|new\s+listing|rate\s+cut|rally|surge|record\s+high|adoption|partnership|buys?|accumulat|bullish|easing|relief|upgrade)\b|净流入|获批|批准|上线|降息|增持|利好|突破|新高|采用|看涨|升级/i;
const NEGATIVE_CUES_RE =
  /\b(outflow|delist|removal|sue(?:s|d)?|sanction|ban|hack|exploit|drained|stolen|depeg|liquidat|crash|plunge|halt|suspend|rate\s+hike|hawkish|tariff|recession|crackdown|fine|indict|unlock|sell-off|dump|warning|insolvent|bankrupt)\b|净流出|下架|移除|起诉|制裁|禁止|被黑|黑客|漏洞|被盗|脱锚|爆仓|清算|暴跌|闪崩|暂停|加息|鹰派|关税|衰退|重罚|大额解锁|抛售|利空|破产/i;

function clampSentiment(val: number): number {
  const clamped = Math.max(-1, Math.min(1, val));
  return Number(clamped.toFixed(3));
}

function inferScopeFromAssets(
  assets: readonly string[],
  defaultScope: ImpactScope,
): ImpactScope {
  const nonStable = assets.filter((a) => !['USDT', 'USDC', 'USDE', 'DAI', 'FDUSD', 'PYUSD', 'USDS'].includes(a));
  if (nonStable.length === 1) {
    return MAJOR_ASSETS.has(nonStable[0]!) ? 'major_only' : 'single_asset_isolated';
  }
  if (nonStable.length > 1) {
    const allMajor = nonStable.every((a) => MAJOR_ASSETS.has(a));
    if (allMajor) return 'major_only';
    const anyMajor = nonStable.some((a) => MAJOR_ASSETS.has(a));
    return anyMajor ? defaultScope : 'altcoin_sector';
  }
  return defaultScope;
}

function estimatePolarity(text: string, baseSentiment: number): number {
  const posHits = (text.match(new RegExp(POSITIVE_CUES_RE.source, 'gi')) ?? []).length;
  const negHits = (text.match(new RegExp(NEGATIVE_CUES_RE.source, 'gi')) ?? []).length;
  const delta = Math.max(-0.35, Math.min(0.35, (posHits - negHits) * 0.12));
  return clampSentiment(baseSentiment + delta);
}

export interface ClassifyMediaEventInput {
  title: string;
  /** 仅实时 RSS 源可传入 summary；Binance 历史公告必须为空串 */
  summary?: string;
  publishedAtMs: number;
  /** Binance CMS 专用不可变 catalogId（48=上新, 49=重要公告, 161=下架） */
  binanceCatalogId?: number;
}

/**
 * 确定性双语匿名事件分类器（rule-v1，零 LLM 依赖、100% 可复现）
 */
export function classifyMediaEventRuleV1(
  input: ClassifyMediaEventInput,
): EventClassificationResult {
  const combined = input.summary ? `${input.title} ${input.summary}` : input.title;
  const assetTags = extractAssetTags(combined);

  let eventCategory: EventCategory = 'none';
  let impactScope: ImpactScope = 'market_wide';
  let severity: 0 | 1 | 2 | 3 | 4 = 0;
  let sentiment = 0;

  if (STABLECOIN_TOKEN_RE.test(combined) && STABLECOIN_DEPEG_RE.test(combined)) {
    eventCategory = 'stablecoin_depeg';
    impactScope = 'market_wide';
    severity = STABLECOIN_SEVERE_RE.test(combined) ? 4 : 3;
    sentiment = severity === 4 ? -0.9 : -0.7;
  } else if (HACK_RE.test(combined)) {
    eventCategory = 'exchange_or_protocol_hack';
    const isMajorVenue = MAJOR_VENUE_RE.test(combined);
    const isExtreme = HACK_EXTREME_RE.test(combined);
    if (isMajorVenue || isExtreme) {
      impactScope = 'market_wide';
      severity = isMajorVenue && isExtreme ? 4 : 3;
      sentiment = severity === 4 ? -0.9 : -0.75;
    } else {
      impactScope = inferScopeFromAssets(assetTags, 'altcoin_sector');
      severity = 2;
      sentiment = -0.6;
    }
  } else if (REGULATORY_RE.test(combined)) {
    eventCategory = 'regulatory_enforcement';
    const isMacroEntity = REGULATORY_MACRO_ENTITY_RE.test(combined);
    const isSevere = REGULATORY_SEVERE_RE.test(combined);
    impactScope = isMacroEntity
      ? 'market_wide'
      : inferScopeFromAssets(assetTags, 'single_asset_isolated');
    if (isMacroEntity && isSevere) {
      severity = 4;
      sentiment = -0.75;
    } else if (isMacroEntity || isSevere) {
      severity = 3;
      sentiment = -0.55;
    } else {
      severity = 2;
      sentiment = -0.4;
    }
  } else if (MACRO_RE.test(combined)) {
    eventCategory = 'macro_rate_cpi';
    impactScope = 'market_wide';
    const isShock = MACRO_SHOCK_RE.test(combined);
    severity = isShock ? 3 : 2;
    sentiment = estimatePolarity(combined, isShock ? -0.25 : 0);
  } else if (LIQUIDATION_RE.test(combined)) {
    eventCategory = 'liquidation_cascade';
    impactScope = 'market_wide';
    severity = LIQUIDATION_SEVERE_RE.test(combined) ? 3 : 2;
    sentiment = severity === 3 ? -0.75 : -0.55;
  } else if (ETF_FLOW_RE.test(combined)) {
    eventCategory = 'etf_or_institutional_flow';
    impactScope = inferScopeFromAssets(assetTags, 'major_only');
    if (impactScope === 'altcoin_sector') impactScope = 'major_only';
    const isStrong = /\b(record|billion|approv|surge|massive)\b|创纪录|十亿|获批|大幅/i.test(combined);
    severity = isStrong ? 2 : 1;
    const isOutflow = /\b(outflow|dump|sell|redemption)\b|净流出|减持|抛售/i.test(combined);
    const isInflow = /\b(inflow|buy|buys|approv|accumulat)\b|净流入|增持|获批|买入/i.test(combined);
    sentiment = isOutflow && !isInflow ? -0.45 : isInflow && !isOutflow ? 0.5 : estimatePolarity(combined, 0.1);
  } else if (
    MARKET_STRUCTURE_RE.test(combined) ||
    input.binanceCatalogId === 48 ||
    input.binanceCatalogId === 161
  ) {
    eventCategory = 'market_structure_other';
    const isDelistOrUnlock =
      input.binanceCatalogId === 161 ||
      /\b(delist|removal\s+of|token\s+unlock|cliff\s+unlock|suspend(?:s|ed)?\s+deposit)\b|下架|移除交易对|大额解锁|暂停充提/i.test(
        combined,
      );
    const isNewListing =
      input.binanceCatalogId === 48 ||
      /\b(new\s+listing|will\s+list|will\s+launch|perpetual\s+contract)\b|新币上线|上线永续|上线合约/i.test(
        combined,
      );

    const nonStable = assetTags.filter((a) => !['USDT', 'USDC', 'FDUSD'].includes(a));
    if (nonStable.length === 1) {
      impactScope = 'single_asset_isolated';
    } else if (nonStable.length > 1) {
      impactScope = nonStable.every((a) => MAJOR_ASSETS.has(a)) ? 'major_only' : 'altcoin_sector';
    } else {
      impactScope = input.binanceCatalogId === 49 ? 'market_wide' : 'altcoin_sector';
    }

    if (isDelistOrUnlock) {
      severity = 2;
      sentiment = -0.4;
    } else if (isNewListing) {
      severity = 1;
      sentiment = 0.25;
    } else {
      severity = 1;
      sentiment = estimatePolarity(combined, 0);
    }
  } else {
    eventCategory = 'none';
    impactScope = inferScopeFromAssets(assetTags, 'market_wide');
    severity = 0;
    sentiment = estimatePolarity(combined, 0);
  }

  const eventDedupBucket = computeEventDedupBucket({
    eventCategory,
    impactScope,
    assetTags,
    publishedAtMs: input.publishedAtMs,
  });

  return {
    event_category: eventCategory,
    impact_scope: impactScope,
    severity_level: severity,
    sentiment_score: clampSentiment(sentiment),
    asset_tags: assetTags,
    event_dedup_bucket: eventDedupBucket,
    classifier_version: CLASSIFIER_VERSION,
  };
}

/**
 * Binance CMS 历史公告专用分类入口（防改稿红线：签名层面彻底禁止接收正文 summary！）
 */
export function classifyBinanceAnnouncementTitleOnly(params: {
  title: string;
  catalogId: number;
  publishedAtMs: number;
}): EventClassificationResult {
  return classifyMediaEventRuleV1({
    title: params.title,
    publishedAtMs: params.publishedAtMs,
    binanceCatalogId: params.catalogId,
  });
}
