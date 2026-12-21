import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { researchApi, type WikiDocResponse, type WikiTreeResponse } from '../api/services';
import { StatusBadge } from './StatusBadge';

const GROUP_LABELS: Record<string, string> = {
  overview: '总览与词典',
  experiments: '实验与评审复盘',
  skills: '决策 Skill 库',
  cases: '归因案例集',
};

function resolveRelativeMdPath(currentPath: string, href: string): string | null {
  if (!href.endsWith('.md') || /^https?:\/\//i.test(href)) return null;
  const baseParts = currentPath.split('/').slice(0, -1);
  for (const seg of href.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') baseParts.pop();
    else baseParts.push(seg);
  }
  return baseParts.join('/');
}

/** 轻量纯 TS 安全 Markdown 行内渲染（支持行内代码、加粗与 Wiki 内部相对链接，零 dangerouslySetInnerHTML） */
function renderInline(
  text: string,
  currentPath: string,
  onNavigate: (path: string) => void,
): ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      return (
        <code key={i} className="mono wiki-inline-code">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    const linkMatch = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const label = linkMatch[1]!;
      const href = linkMatch[2]!.split('#')[0]!;
      const target = resolveRelativeMdPath(currentPath, href);
      if (target) {
        return (
          <button
            key={i}
            type="button"
            className="wiki-link-btn"
            onClick={() => onNavigate(target)}
          >
            {label}
          </button>
        );
      }
      return (
        <span key={i} className="text-muted">
          {label}
        </span>
      );
    }
    return <span key={i}>{tok}</span>;
  });
}

function renderMarkdownBlocks(
  markdown: string,
  currentPath: string,
  onNavigate: (path: string) => void,
): ReactNode[] {
  const lines = markdown.split(/\r?\n/);
  const out: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 代码块
    if (line.trim().startsWith('```')) {
      const buf: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        buf.push(lines[i]!);
        i += 1;
      }
      i += 1;
      out.push(
        <pre key={`code-${i}`} className="code-box" style={{ whiteSpace: 'pre-wrap' }}>
          {buf.join('\n')}
        </pre>,
      );
      continue;
    }

    // 标题
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const content = renderInline(hMatch[2]!.trim(), currentPath, onNavigate);
      const style = {
        margin: level === 1 ? '4px 0 12px' : '14px 0 6px',
        fontSize: level === 1 ? 18 : level === 2 ? 15 : 13.5,
        fontWeight: 700,
        color: level === 1 ? 'var(--text-primary)' : 'var(--accent-cyan)',
      };
      out.push(
        <div key={`h-${i}`} style={style}>
          {content}
        </div>,
      );
      i += 1;
      continue;
    }

    // 引用块
    if (line.trim().startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i += 1;
      }
      out.push(
        <blockquote key={`q-${i}`} className="wiki-quote">
          {renderInline(qLines.join(' '), currentPath, onNavigate)}
        </blockquote>,
      );
      continue;
    }

    // Markdown 表格
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|/.test(lines[i + 1]!)) {
      const parseRow = (rowLine: string) =>
        rowLine
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() !== '') {
        rows.push(parseRow(lines[i]!));
        i += 1;
      }
      out.push(
        <div key={`tbl-${i}`} className="table-wrap" style={{ margin: '8px 0' }}>
          <table className="table">
            <thead>
              <tr>
                {headers.map((h, idx) => (
                  <th key={idx}>{renderInline(h, currentPath, onNavigate)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx}>{renderInline(r[cIdx] ?? '', currentPath, onNavigate)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 无序/有序列表
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]!)) {
        items.push(lines[i]!.trim().replace(/^([-*]|\d+\.)\s+/, ''));
        i += 1;
      }
      out.push(
        <ul key={`ul-${i}`} style={{ margin: '6px 0', paddingLeft: 18 }}>
          {items.map((it, idx) => (
            <li key={idx} style={{ marginBottom: 4 }}>
              {renderInline(it, currentPath, onNavigate)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      out.push(<hr key={`hr-${i}`} style={{ borderColor: 'var(--border-subtle)', margin: '12px 0' }} />);
      i += 1;
      continue;
    }

    // 普通段落
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !lines[i]!.trim().startsWith('#') &&
      !lines[i]!.trim().startsWith('```') &&
      !lines[i]!.trim().startsWith('>') &&
      !/^\s*([-*]|\d+\.)\s+/.test(lines[i]!)
    ) {
      pLines.push(lines[i]!.trim());
      i += 1;
    }
    out.push(
      <p key={`p-${i}`} style={{ margin: '6px 0', lineHeight: 1.65 }}>
        {renderInline(pLines.join(' '), currentPath, onNavigate)}
      </p>,
    );
  }
  return out;
}

export function WikiViewer() {
  const [tree, setTree] = useState<WikiTreeResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState<string>('index.md');
  const [doc, setDoc] = useState<WikiDocResponse | null>(null);
  const [loadingTree, setLoadingTree] = useState(false);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadDoc = useCallback(async (docPath: string) => {
    setSelectedPath(docPath);
    setLoadingDoc(true);
    setError(null);
    try {
      const res = await researchApi.getWikiDoc(docPath);
      setDoc(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 Wiki 文档失败');
    } finally {
      setLoadingDoc(false);
    }
  }, []);

  const loadTree = useCallback(async () => {
    setLoadingTree(true);
    setError(null);
    try {
      const res = await researchApi.getWikiTree();
      setTree(res);
      const initial =
        res.items.find((it) => it.path === 'experiments/final-panel-review-v3.md')?.path ??
        res.items.find((it) => it.path === 'index.md')?.path ??
        res.items[0]?.path;
      if (initial) {
        await loadDoc(initial);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 LLM Wiki 目录失败');
    } finally {
      setLoadingTree(false);
    }
  }, [loadDoc]);

  useEffect(() => {
    void loadTree();
  }, [loadTree]);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '280px 1fr', gap: 14, alignItems: 'start' }}>
      <section className="card" style={{ position: 'sticky', top: 68, maxHeight: '78vh', overflow: 'auto' }}>
        <div className="card-header">
          <h2 className="card-title">LLM Wiki 目录</h2>
          <StatusBadge tone="ok">{tree?.totalDocs ?? 0} 篇</StatusBadge>
        </div>
        <button type="button" className="btn btn-sm" disabled={loadingTree} onClick={() => void loadTree()}>
          {loadingTree ? '扫描中...' : '刷新 Wiki 目录'}
        </button>
        {tree?.groups.map((grp) => (
          <div key={grp.group} style={{ marginTop: 12 }}>
            <div className="field-label" style={{ marginBottom: 6 }}>
              {GROUP_LABELS[grp.group] ?? grp.group} ({grp.count})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {grp.docs.map((item) => {
                const active = item.path === selectedPath;
                return (
                  <button
                    key={item.path}
                    type="button"
                    className={`nav-tab ${active ? 'active' : ''}`}
                    style={{
                      width: '100%',
                      justifyContent: 'space-between',
                      height: 'auto',
                      padding: '6px 8px',
                      textAlign: 'left',
                      whiteSpace: 'normal',
                    }}
                    onClick={() => void loadDoc(item.path)}
                  >
                    <span style={{ fontSize: 12 }}>{item.title}</span>
                    {item.anonymizedVerified && (
                      <span className="text-pos mono" style={{ fontSize: 10, flexShrink: 0 }}>
                        匿名
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </section>

      <section className="card">
        {error && (
          <div className="alert alert-err">
            <span>{error}</span>
          </div>
        )}
        {loadingDoc ? (
          <div className="empty-box">正在加载文档...</div>
        ) : doc ? (
          <>
            <div className="row-between" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              <div>
                <div className="mono text-muted" style={{ fontSize: 11 }}>
                  {doc.path}
                </div>
                <div className="row-gap" style={{ marginTop: 4, flexWrap: 'wrap' }}>
                  {doc.frontmatter.version !== undefined && (
                    <StatusBadge tone="info">v{String(doc.frontmatter.version)}</StatusBadge>
                  )}
                  {doc.frontmatter.status !== undefined && (
                    <StatusBadge tone="ok">{String(doc.frontmatter.status)}</StatusBadge>
                  )}
                  {doc.frontmatter.anonymized_verified === true && (
                    <StatusBadge tone="purple">371-Ticker 匿名校验通过</StatusBadge>
                  )}
                  {doc.frontmatter.updated_at !== undefined && (
                    <span className="mono text-muted" style={{ fontSize: 11 }}>
                      更新于: {String(doc.frontmatter.updated_at)}
                    </span>
                  )}
                </div>
              </div>
            </div>
            <div className="wiki-content">{renderMarkdownBlocks(doc.content, doc.path, (p) => void loadDoc(p))}</div>
          </>
        ) : (
          <div className="empty-box">请在左侧选择一篇 LLM Wiki 文档阅读</div>
        )}
      </section>
    </div>
  );
}
