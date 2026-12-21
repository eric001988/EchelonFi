import { createHash } from 'node:crypto';

export interface ParsedRssItem {
  title: string;
  summary: string;
  link: string;
  canonicalUrl: string;
  guid: string;
  publishedAtMs: number | null;
  categories: string[];
}

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'utm_reader',
  'ref',
  'referrer',
  'source',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'spm',
  'from',
]);

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
};

/** 解码常见 XML / HTML 命名与数字实体 */
export function decodeXmlEntities(input: string): string {
  if (!input) return '';
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full;
    }
    return NAMED_XML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

/** 剥离 CDATA、HTML 标签并规整空白 */
export function cleanXmlText(raw: string): string {
  if (!raw) return '';
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  const decoded = decodeXmlEntities(unwrapped);
  const stripped = decoded.replace(/<[^>]+>/g, ' ');
  return decodeXmlEntities(stripped).replace(/\s+/g, ' ').trim();
}

/** 规范化文章 URL：移除 utm_* / ref 等追踪参数与 hash，统一小写 host */
export function canonicalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    const keptParams: Array<[string, string]> = [];
    for (const [key, value] of u.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
        continue;
      }
      keptParams.push([key, value]);
    }
    keptParams.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    u.search = '';
    for (const [k, v] of keptParams) {
      u.searchParams.append(k, v);
    }
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return trimmed;
  }
}

/** 计算单源标题规范化指纹（用于审计排查） */
export function computeTitleHash(title: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32);
}

/** 计算全局不可变 item_id = sha256(source + ':' + canonicalDedupKey) */
export function computeMediaItemId(source: string, canonicalDedupKey: string): string {
  return createHash('sha256')
    .update(`${source.trim().toLowerCase()}:${canonicalDedupKey.trim()}`)
    .digest('hex');
}

function extractTagRaw(block: string, tagName: string): string {
  const escaped = tagName.replace(':', '\\:');
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
  const match = block.match(re);
  return match?.[1] ?? '';
}

function extractAtomLink(block: string): string {
  // 优先取 rel="alternate" 或无 rel 属性的 <link href="..."/>
  const linkTags = [...block.matchAll(/<link\b([^>]*?)\/?>(?:([\s\S]*?)<\/link>)?/gi)];
  for (const m of linkTags) {
    const attrs = m[1] ?? '';
    const inner = (m[2] ?? '').trim();
    const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    const relMatch = attrs.match(/\brel\s*=\s*["']([^"']+)["']/i);
    const rel = relMatch?.[1]?.toLowerCase() ?? 'alternate';
    if (hrefMatch?.[1] && (rel === 'alternate' || rel === '')) {
      return decodeXmlEntities(hrefMatch[1].trim());
    }
    if (!hrefMatch && inner) {
      return cleanXmlText(inner);
    }
  }
  const fallbackHref = block.match(/<link[^>]+href=["']([^"']+)["']/i);
  return fallbackHref?.[1] ? decodeXmlEntities(fallbackHref[1].trim()) : '';
}

/** 解析 RFC2822 / ISO8601 / 常见 GMT 日期为 epoch ms */
export function parseFeedTimestampMs(raw: string): number | null {
  const cleaned = cleanXmlText(raw);
  if (!cleaned) return null;
  // 纯数字时间戳容错（秒或毫秒）
  if (/^\d{10}$/.test(cleaned)) {
    return Number(cleaned) * 1000;
  }
  if (/^\d{13}$/.test(cleaned)) {
    return Number(cleaned);
  }
  const parsed = Date.parse(cleaned);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  // 容错：部分中文源使用 "YYYY-MM-DD HH:mm:ss" 无时区，按 UTC+8 兜底解析
  const cnMatch = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (cnMatch) {
    const iso = `${cnMatch[1]}-${cnMatch[2]}-${cnMatch[3]}T${cnMatch[4]}:${cnMatch[5]}:${cnMatch[6]}+08:00`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * 健壮的 RSS 2.0 / Atom XML 解析器
 * - 自动兼容 <item> 与 <entry>
 * - 自动解包 CDATA 与 XML 实体
 * - 对畸形片段容错跳过而不抛崩溃
 */
export function parseRssFeedXml(xml: string): ParsedRssItem[] {
  if (!xml || typeof xml !== 'string') return [];

  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) ?? [];
  const results: ParsedRssItem[] = [];

  for (const block of blocks) {
    const title = cleanXmlText(extractTagRaw(block, 'title'));
    const linkRaw = cleanXmlText(extractTagRaw(block, 'link')) || extractAtomLink(block);
    const canonicalUrl = canonicalizeUrl(linkRaw);
    const guidRaw =
      cleanXmlText(extractTagRaw(block, 'guid')) ||
      cleanXmlText(extractTagRaw(block, 'id')) ||
      canonicalUrl ||
      title;

    if (!title && !guidRaw) continue;

    const summaryRaw =
      extractTagRaw(block, 'description') ||
      extractTagRaw(block, 'summary') ||
      extractTagRaw(block, 'content:encoded') ||
      extractTagRaw(block, 'content');
    const summary = cleanXmlText(summaryRaw).slice(0, 1200);

    const pubDateRaw =
      extractTagRaw(block, 'pubDate') ||
      extractTagRaw(block, 'published') ||
      extractTagRaw(block, 'dc:date') ||
      extractTagRaw(block, 'updated');
    const publishedAtMs = parseFeedTimestampMs(pubDateRaw);

    const categories: string[] = [];
    for (const m of block.matchAll(/<category\b([^>]*)>([\s\S]*?)<\/category>/gi)) {
      const text = cleanXmlText(m[2] ?? '');
      if (text) categories.push(text);
    }
    for (const m of block.matchAll(/<category\b[^>]*\bterm\s*=\s*["']([^"']+)["'][^>]*\/?>/gi)) {
      const term = cleanXmlText(m[1] ?? '');
      if (term) categories.push(term);
    }

    results.push({
      title,
      summary,
      link: linkRaw,
      canonicalUrl,
      guid: guidRaw,
      publishedAtMs,
      categories: [...new Set(categories)].slice(0, 10),
    });
  }

  return results;
}
