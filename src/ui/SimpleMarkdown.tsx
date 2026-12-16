import * as React from 'react';

interface SimpleMarkdownProps {
  text: string;
  onOpenFile?: ((path: string, options?: { line?: number }) => void) | undefined;
  className?: string;
}

const MARKDOWN_STYLES = `
.dtr-md {
  color: var(--dsw-alias-label-primary, var(--fg, inherit));
  font-size: var(--dsh-content-font-size-body, 14px);
  line-height: 1.65;
  word-break: break-word;
}
.dtr-md > :first-child { margin-top: 0; }
.dtr-md > :last-child { margin-bottom: 0; }
.dtr-md p { margin: 0 0 10px; }
.dtr-md h1, .dtr-md h2, .dtr-md h3, .dtr-md h4 {
  margin: 16px 0 8px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-md h1 { font-size: 1.25em; }
.dtr-md h2 { font-size: 1.14em; }
.dtr-md h3 { font-size: 1.05em; }
.dtr-md h4 { font-size: 1em; }
.dtr-md ul, .dtr-md ol {
  margin: 0 0 10px;
  padding-left: 22px;
}
.dtr-md li { margin: 3px 0; }
.dtr-md blockquote {
  margin: 0 0 10px;
  padding: 4px 12px;
  border-left: 3px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35));
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-md hr {
  border: 0;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  margin: 14px 0;
}
.dtr-md code {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.88em;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--dsw-alias-markdown-inline-code, rgba(128,128,128,.16));
}
.dtr-md-codewrap {
  margin: 8px 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-markdown-code-block, rgba(128,128,128,.08));
  overflow: hidden;
}
.dtr-md-codebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 10px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18));
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-md-copy {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  padding: 1px 6px;
  border-radius: 4px;
}
.dtr-md-copy:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14));
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-md-codewrap pre {
  margin: 0;
  padding: 10px 12px;
  overflow-x: auto;
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  line-height: 1.5;
}
.dtr-md-codewrap pre code {
  background: transparent;
  padding: 0;
  border-radius: 0;
  font-size: inherit;
}
.dtr-md a, .dtr-md-filelink {
  color: var(--dsw-alias-brand-primary, #58a6ff);
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
  cursor: pointer;
}
.dtr-md-filelink {
  border: 0;
  background: none;
  padding: 0;
  font: inherit;
  text-align: left;
  text-decoration-style: dotted;
}
.dtr-md table {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0 12px;
  font-size: 12.5px;
}
.dtr-md th, .dtr-md td {
  padding: 6px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  text-align: left;
}
.dtr-md th {
  font-weight: 600;
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.08));
}
`;

function parseFileTarget(href: string): { path: string; line?: number } | undefined {
  let raw = href.trim();
  if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1);
  if (/^file:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      // Only allow local file URLs (empty host or localhost); reject remote hosts like file://other-host/path.
      if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return undefined;
      const hashLine = /^#L(\d+)/i.exec(url.hash);
      const decoded = decodeURIComponent(url.pathname);
      if (!decoded.startsWith('/')) return undefined;
      return hashLine
        ? { path: decoded, line: Number(hashLine[1]) }
        : { path: decoded };
    } catch {
      return undefined;
    }
  }
  // Reject protocol-relative URLs (//host/path); only treat single-slash absolute paths as local files.
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    const lineMatch = /^(.*):(\d+)(?:-\d+)?$/.exec(raw) ?? /^(.*)#L(\d+)(?:-L?\d+)?$/i.exec(raw);
    if (lineMatch) {
      return { path: lineMatch[1]!, line: Number(lineMatch[2]) };
    }
    return { path: raw };
  }
  return undefined;
}

function renderInline(
  text: string,
  onOpenFile?: (path: string, options?: { line?: number }) => void,
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(`[^`\n]+`)|(\[([^\]]+)\]\((<[^>]+>|[^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)/g;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    if (match[1]) {
      nodes.push(<code key={key++}>{match[1].slice(1, -1)}</code>);
    } else if (match[2]) {
      const label = match[3]!;
      const rawHref = match[4]!;
      const href = rawHref.startsWith('<') && rawHref.endsWith('>') ? rawHref.slice(1, -1) : rawHref;
      const fileTarget = parseFileTarget(href);
      if (fileTarget && onOpenFile) {
        nodes.push(
          <button
            key={key++}
            type="button"
            className="dtr-md-filelink"
            onClick={() => onOpenFile(fileTarget.path, fileTarget.line ? { line: fileTarget.line } : undefined)}
          >
            {label}
          </button>,
        );
      } else if (/^https?:\/\//i.test(href)) {
        nodes.push(
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer">{label}</a>,
        );
      } else {
        nodes.push(<code key={key++}>{label}</code>);
      }
    } else if (match[5]) {
      nodes.push(<strong key={key++}>{renderInline(match[6]!, onOpenFile)}</strong>);
    } else if (match[7]) {
      nodes.push(<strong key={key++}>{renderInline(match[8]!, onOpenFile)}</strong>);
    } else if (match[9]) {
      nodes.push(<em key={key++}>{renderInline(match[10]!, onOpenFile)}</em>);
    } else if (match[11]) {
      nodes.push(<del key={key++}>{renderInline(match[12]!, onOpenFile)}</del>);
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlockView({ code, lang }: { code: string; lang: string }) {
  const [copyState, setCopyState] = React.useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = async () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setCopyState('failed');
      setTimeout(() => setCopyState('idle'), 1500);
      return;
    }
    try {
      await navigator.clipboard.writeText(code);
      setCopyState('copied');
      setTimeout(() => setCopyState('idle'), 1500);
    } catch {
      setCopyState('failed');
      setTimeout(() => setCopyState('idle'), 1500);
    }
  };
  return (
    <div className="dtr-md-codewrap">
      <div className="dtr-md-codebar">
        <span>{lang || 'text'}</span>
        <button type="button" className="dtr-md-copy" onClick={() => { void copy(); }}>
          {copyState === 'copied' ? '✓' : copyState === 'failed' ? 'Failed' : 'Copy'}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

function isTableDivider(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}

export function SimpleMarkdown({ text, onOpenFile, className }: SimpleMarkdownProps) {
  const blocks = React.useMemo(() => {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const out: React.ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i]!;
      const trimmed = line.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // Fenced code block
      const fence = /^```([^\s`]*)/.exec(trimmed);
      if (fence) {
        const lang = fence[1] ?? '';
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
          codeLines.push(lines[i]!);
          i++;
        }
        if (i < lines.length) i++;
        out.push(<CodeBlockView key={key++} lang={lang} code={codeLines.join('\n')} />);
        continue;
      }

      // Horizontal rule
      if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
        out.push(<hr key={key++} />);
        i++;
        continue;
      }

      // Heading
      const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (heading) {
        const level = heading[1]!.length;
        const content = renderInline(heading[2]!, onOpenFile);
        if (level === 1) out.push(<h1 key={key++}>{content}</h1>);
        else if (level === 2) out.push(<h2 key={key++}>{content}</h2>);
        else if (level === 3) out.push(<h3 key={key++}>{content}</h3>);
        else out.push(<h4 key={key++}>{content}</h4>);
        i++;
        continue;
      }

      // Table
      if (trimmed.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1]!)) {
        const headers = splitTableRow(trimmed);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i]!.trim().includes('|')) {
          rows.push(splitTableRow(lines[i]!));
          i++;
        }
        out.push(
          <table key={key++}>
            <thead>
              <tr>{headers.map((h, idx) => <th key={idx}>{renderInline(h, onOpenFile)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>{row.map((cell, cIdx) => <td key={cIdx}>{renderInline(cell, onOpenFile)}</td>)}</tr>
              ))}
            </tbody>
          </table>,
        );
        continue;
      }

      // Blockquote
      if (trimmed.startsWith('>')) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i]!.trim().startsWith('>')) {
          quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
          i++;
        }
        out.push(
          <blockquote key={key++}>
            {quoteLines.map((ql, idx) => <p key={idx}>{renderInline(ql, onOpenFile)}</p>)}
          </blockquote>,
        );
        continue;
      }

      // Unordered list
      if (/^[-*+]\s+/.test(trimmed)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
          items.push(lines[i]!.replace(/^\s*[-*+]\s+/, ''));
          i++;
        }
        out.push(
          <ul key={key++}>
            {items.map((item, idx) => <li key={idx}>{renderInline(item, onOpenFile)}</li>)}
          </ul>,
        );
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
          items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''));
          i++;
        }
        out.push(
          <ol key={key++}>
            {items.map((item, idx) => <li key={idx}>{renderInline(item, onOpenFile)}</li>)}
          </ol>,
        );
        continue;
      }

      // Paragraph
      const paraLines: string[] = [];
      while (
        i < lines.length
        && lines[i]!.trim() !== ''
        && !/^```/.test(lines[i]!.trim())
        && !/^#{1,4}\s+/.test(lines[i]!.trim())
        && !/^[-*+]\s+/.test(lines[i]!.trim())
        && !/^\d+\.\s+/.test(lines[i]!.trim())
        && !lines[i]!.trim().startsWith('>')
        && !/^(?:[-*_]\s*){3,}$/.test(lines[i]!.trim())
      ) {
        paraLines.push(lines[i]!);
        i++;
      }
      out.push(
        <p key={key++}>
          {paraLines.map((pl, idx) => (
            <React.Fragment key={idx}>
              {idx > 0 && <br />}
              {renderInline(pl, onOpenFile)}
            </React.Fragment>
          ))}
        </p>,
      );
    }

    return out;
  }, [text, onOpenFile]);

  const mdStylesMounted = typeof document !== 'undefined' && Boolean(document.head) && (() => {
    if (!document.getElementById('dtr-markdown-styles')) {
      const el = document.createElement('style');
      el.id = 'dtr-markdown-styles';
      el.textContent = MARKDOWN_STYLES;
      document.head.appendChild(el);
    }
    return true;
  })();

  return (
    <>
      {!mdStylesMounted && <style>{MARKDOWN_STYLES}</style>}
      <div className={className ? `dtr-md ${className}` : 'dtr-md'}>{blocks}</div>
    </>
  );
}
