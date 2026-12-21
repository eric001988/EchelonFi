import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import {
  scanAnonymizationLeaks,
  type AnonymizationLeak,
} from '@echelonfi/decision-core';
import { createPgPool } from '@echelonfi/service-kit';
import {
  parseMarkdownFrontmatter,
  WIKI_ROOT_DIR,
  WikiFrontmatterSchema,
  type WikiFrontmatter,
} from './wiki-compiler.js';

export interface WikiVerifyIssue {
  file: string;
  category: 'frontmatter' | 'auto_markers' | 'broken_link' | 'source_ref' | 'anonymization';
  message: string;
}

export interface WikiVerifyResult {
  ok: boolean;
  filesChecked: number;
  strictAnonymizedFiles: number;
  dynamicTickersLoaded: number;
  pgSourceRefCheckEnabled: boolean;
  issues: WikiVerifyIssue[];
}

const STRICT_ANONYMIZED_SUBDIRS = new Set(['cases', 'experiments', 'skills']);

async function collectMarkdownFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectMarkdownFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  out.sort();
  return out;
}

/** 剥离 fenced code block 与 inline code 后的内部相对链接提取 */
function extractInternalMarkdownLinks(body: string): string[] {
  const withoutFenced = body.replace(/```[\s\S]*?```/g, '');
  const withoutInline = withoutFenced.replace(/`[^`\n]+`/g, '');
  const links: string[] = [];

  for (const m of withoutInline.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const rawTarget = (m[1] ?? '').trim();
    if (!rawTarget) continue;
    if (
      rawTarget.startsWith('http://') ||
      rawTarget.startsWith('https://') ||
      rawTarget.startsWith('mailto:') ||
      rawTarget.startsWith('#')
    ) {
      continue;
    }
    const noAnchor = rawTarget.split('#')[0]?.split('?')[0] ?? '';
    if (noAnchor) {
      links.push(noAnchor);
    }
  }
  return links;
}

function checkAutoMarkerBalance(body: string): string | null {
  const hasBegin = /<!--\s*AUTO:BEGIN\s*-->/.test(body);
  const hasEnd = /<!--\s*AUTO:END\s*-->/.test(body);
  if (hasBegin !== hasEnd) {
    return 'AUTO:BEGIN 与 AUTO:END 标记未成对出现';
  }
  if (hasBegin && hasEnd) {
    const beginIdx = body.search(/<!--\s*AUTO:BEGIN\s*-->/);
    const endIdx = body.search(/<!--\s*AUTO:END\s*-->/);
    if (beginIdx >= endIdx) {
      return 'AUTO:BEGIN 必须出现在 AUTO:END 之前';
    }
  }
  return null;
}

async function loadDynamicTickersFromPg(pg: Pool): Promise<{
  tickers: string[];
  pgAvailable: boolean;
}> {
  try {
    const res = await pg.query<{ coin: string }>(
      `SELECT DISTINCT coin FROM data_center.slice_universe_coins`,
    );
    return {
      tickers: res.rows.map((r) => r.coin).filter(Boolean),
      pgAvailable: true,
    };
  } catch {
    return { tickers: [], pgAvailable: false };
  }
}

async function verifyPgSourceRefs(
  pg: Pool,
  relFile: string,
  fm: WikiFrontmatter,
  issues: WikiVerifyIssue[],
): Promise<void> {
  const refs = fm.source_refs;
  if (refs.pg_round_code) {
    const res = await pg.query<{ ok: number }>(
      `SELECT 1 AS ok FROM research.experiment_rounds WHERE round_code = $1 LIMIT 1`,
      [refs.pg_round_code],
    );
    if (res.rowCount === 0) {
      issues.push({
        file: relFile,
        category: 'source_ref',
        message: `source_refs.pg_round_code="${refs.pg_round_code}" 在 PG research.experiment_rounds 中不存在`,
      });
    }
  }

  if (refs.koi_ruleset_version) {
    const res = await pg.query<{ ok: number }>(
      `SELECT 1 AS ok FROM radar.filter_rulesets WHERE ruleset_version = $1 LIMIT 1`,
      [refs.koi_ruleset_version],
    );
    if (res.rowCount === 0) {
      issues.push({
        file: relFile,
        category: 'source_ref',
        message: `source_refs.koi_ruleset_version="${refs.koi_ruleset_version}" 在 PG radar.filter_rulesets 中不存在`,
      });
    }
  }

  if (refs.skill_id) {
    const res = await pg.query<{ ok: number }>(
      `SELECT 1 AS ok FROM decision.prompt_skills WHERE skill_id = $1 LIMIT 1`,
      [refs.skill_id],
    );
    if (res.rowCount === 0) {
      issues.push({
        file: relFile,
        category: 'source_ref',
        message: `source_refs.skill_id="${refs.skill_id}" 在 PG decision.prompt_skills 中不存在`,
      });
    }
  }
}

// 校验全部 docs/llm-wiki 下的 Markdown：Frontmatter Schema、内部链接、PG 引用、单源匿名化脱敏
export async function verifyLocalLlmWiki(
  wikiDir: string = WIKI_ROOT_DIR,
): Promise<WikiVerifyResult> {
  const files = await collectMarkdownFiles(wikiDir);
  const issues: WikiVerifyIssue[] = [];
  const seenDocIds = new Map<string, string>();

  const pg = createPgPool({ max: 3 });
  let dynamicTickers: string[] = [];
  let pgAvailable = false;
  let strictAnonymizedFiles = 0;

  try {
    const loaded = await loadDynamicTickersFromPg(pg);
    dynamicTickers = loaded.tickers;
    pgAvailable = loaded.pgAvailable;

    for (const fullPath of files) {
      const relFile = path.relative(wikiDir, fullPath).replace(/\\/g, '/');
      const topDir = relFile.includes('/') ? relFile.split('/')[0]! : '';
      const mustBeStrictlyAnonymized = STRICT_ANONYMIZED_SUBDIRS.has(topDir);

      const raw = await fs.readFile(fullPath, 'utf8');
      let parsedBody = '';
      let fm: WikiFrontmatter | null = null;

      try {
        const parsed = parseMarkdownFrontmatter(raw);
        parsedBody = parsed.body;
        const validated = WikiFrontmatterSchema.safeParse(parsed.frontmatter);
        if (!validated.success) {
          for (const err of validated.error.issues) {
            issues.push({
              file: relFile,
              category: 'frontmatter',
              message: `${err.path.join('.') || '<root>'}: ${err.message}`,
            });
          }
        } else {
          fm = validated.data;
          const prevFile = seenDocIds.get(fm.doc_id);
          if (prevFile) {
            issues.push({
              file: relFile,
              category: 'frontmatter',
              message: `doc_id "${fm.doc_id}" 与 ${prevFile} 重复`,
            });
          } else {
            seenDocIds.set(fm.doc_id, relFile);
          }

          if (mustBeStrictlyAnonymized && !fm.anonymized_verified) {
            issues.push({
              file: relFile,
              category: 'anonymization',
              message: `${topDir}/ 目录下的文档必须声明 anonymized_verified: true`,
            });
          }
        }
      } catch (err) {
        issues.push({
          file: relFile,
          category: 'frontmatter',
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      // 1) 自动编译双区标记完整性检查
      const markerErr = checkAutoMarkerBalance(parsedBody);
      if (markerErr) {
        issues.push({ file: relFile, category: 'auto_markers', message: markerErr });
      }

      // 2) 内部相对 Markdown 链接死链检查
      const links = extractInternalMarkdownLinks(parsedBody);
      for (const link of links) {
        const resolved = path.resolve(path.dirname(fullPath), link);
        try {
          await fs.access(resolved);
        } catch {
          issues.push({
            file: relFile,
            category: 'broken_link',
            message: `内部相对链接目标不存在: "${link}"`,
          });
        }
      }

      // 3) PG 事实源引用一致性校验
      if (fm && pgAvailable) {
        await verifyPgSourceRefs(pg, relFile, fm, issues);
      }

      // 4) 单源匿名化脱敏扫描（复用 @echelonfi/decision-core 的 scanAnonymizationLeaks）
      const runStrictScan = mustBeStrictlyAnonymized || Boolean(fm?.anonymized_verified);
      if (runStrictScan) {
        strictAnonymizedFiles += 1;
        const leaks: AnonymizationLeak[] = scanAnonymizationLeaks(parsedBody, {
          dynamicTickers,
        });
        for (const leak of leaks) {
          issues.push({
            file: relFile,
            category: 'anonymization',
            message: `[${leak.kind}] ${leak.reason} (match="${leak.match}")`,
          });
        }
      } else {
        // 非匿名参考索引/字典页：底线防线（严禁泄露 EVM 地址与外部新闻链接）
        const leaks = scanAnonymizationLeaks(parsedBody, {
          dynamicTickers,
          checkMediaEntities: false,
          checkQuotedHeadlines: false,
        }).filter((l) => l.kind === 'evm_address' || l.kind === 'url');
        for (const leak of leaks) {
          issues.push({
            file: relFile,
            category: 'anonymization',
            message: `参考页底线拦截 [${leak.kind}] ${leak.reason}`,
          });
        }
      }
    }
  } finally {
    await pg.end().catch(() => undefined);
  }

  return {
    ok: issues.length === 0,
    filesChecked: files.length,
    strictAnonymizedFiles,
    dynamicTickersLoaded: dynamicTickers.length,
    pgSourceRefCheckEnabled: pgAvailable,
    issues,
  };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntry()) {
  verifyLocalLlmWiki()
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) {
        console.error(`[wiki-verify] 校验失败，共发现 ${result.issues.length} 项问题`);
        process.exit(1);
      }
      console.log(
        `[wiki-verify] 全部 ${result.filesChecked} 份 LLM Wiki 文档校验通过（含 ${result.strictAnonymizedFiles} 份严格匿名扫描页）`,
      );
    })
    .catch((err) => {
      console.error(
        '[wiki-verify] 运行异常:',
        err instanceof Error ? err.message : String(err),
      );
      process.exit(1);
    });
}
