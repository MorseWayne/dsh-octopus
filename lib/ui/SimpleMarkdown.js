import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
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
  background: var(--dsw-alias-bg-subtle, rgba(128,128,128,.08));
}
`;
function parseFileTarget(href) {
    let raw = href.trim();
    if (raw.startsWith('<') && raw.endsWith('>'))
        raw = raw.slice(1, -1);
    if (/^file:\/\//i.test(raw)) {
        try {
            const url = new URL(raw);
            // Only allow local file URLs (empty host or localhost); reject remote hosts like file://other-host/path.
            if (url.hostname && url.hostname.toLowerCase() !== 'localhost')
                return undefined;
            const hashLine = /^#L(\d+)/i.exec(url.hash);
            const decoded = decodeURIComponent(url.pathname);
            if (!decoded.startsWith('/'))
                return undefined;
            return hashLine
                ? { path: decoded, line: Number(hashLine[1]) }
                : { path: decoded };
        }
        catch {
            return undefined;
        }
    }
    // Reject protocol-relative URLs (//host/path); only treat single-slash absolute paths as local files.
    if (raw.startsWith('/') && !raw.startsWith('//')) {
        const lineMatch = /^(.*):(\d+)(?:-\d+)?$/.exec(raw) ?? /^(.*)#L(\d+)(?:-L?\d+)?$/i.exec(raw);
        if (lineMatch) {
            return { path: lineMatch[1], line: Number(lineMatch[2]) };
        }
        return { path: raw };
    }
    return undefined;
}
function renderInline(text, onOpenFile) {
    const nodes = [];
    const pattern = /(`[^`\n]+`)|(\[([^\]]+)\]\((<[^>]+>|[^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)/g;
    let lastIndex = 0;
    let key = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        if (match.index > lastIndex) {
            nodes.push(text.slice(lastIndex, match.index));
        }
        if (match[1]) {
            nodes.push(_jsx("code", { children: match[1].slice(1, -1) }, key++));
        }
        else if (match[2]) {
            const label = match[3];
            const rawHref = match[4];
            const href = rawHref.startsWith('<') && rawHref.endsWith('>') ? rawHref.slice(1, -1) : rawHref;
            const fileTarget = parseFileTarget(href);
            if (fileTarget && onOpenFile) {
                nodes.push(_jsx("button", { type: "button", className: "dtr-md-filelink", onClick: () => onOpenFile(fileTarget.path, fileTarget.line ? { line: fileTarget.line } : undefined), children: label }, key++));
            }
            else if (/^https?:\/\//i.test(href)) {
                nodes.push(_jsx("a", { href: href, target: "_blank", rel: "noopener noreferrer", children: label }, key++));
            }
            else {
                nodes.push(_jsx("code", { children: label }, key++));
            }
        }
        else if (match[5]) {
            nodes.push(_jsx("strong", { children: renderInline(match[6], onOpenFile) }, key++));
        }
        else if (match[7]) {
            nodes.push(_jsx("strong", { children: renderInline(match[8], onOpenFile) }, key++));
        }
        else if (match[9]) {
            nodes.push(_jsx("em", { children: renderInline(match[10], onOpenFile) }, key++));
        }
        else if (match[11]) {
            nodes.push(_jsx("del", { children: renderInline(match[12], onOpenFile) }, key++));
        }
        lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
        nodes.push(text.slice(lastIndex));
    }
    return nodes;
}
function CodeBlockView({ code, lang }) {
    const [copyState, setCopyState] = React.useState('idle');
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
        }
        catch {
            setCopyState('failed');
            setTimeout(() => setCopyState('idle'), 1500);
        }
    };
    return (_jsxs("div", { className: "dtr-md-codewrap", children: [_jsxs("div", { className: "dtr-md-codebar", children: [_jsx("span", { children: lang || 'text' }), _jsx("button", { type: "button", className: "dtr-md-copy", onClick: () => { void copy(); }, children: copyState === 'copied' ? '✓' : copyState === 'failed' ? 'Failed' : 'Copy' })] }), _jsx("pre", { children: _jsx("code", { children: code }) })] }));
}
function isTableDivider(line) {
    return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}
function splitTableRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}
export function SimpleMarkdown({ text, onOpenFile, className }) {
    const blocks = React.useMemo(() => {
        const lines = text.replace(/\r\n/g, '\n').split('\n');
        const out = [];
        let i = 0;
        let key = 0;
        while (i < lines.length) {
            const line = lines[i];
            const trimmed = line.trim();
            if (!trimmed) {
                i++;
                continue;
            }
            // Fenced code block
            const fence = /^```([^\s`]*)/.exec(trimmed);
            if (fence) {
                const lang = fence[1] ?? '';
                const codeLines = [];
                i++;
                while (i < lines.length && !lines[i].trim().startsWith('```')) {
                    codeLines.push(lines[i]);
                    i++;
                }
                if (i < lines.length)
                    i++;
                out.push(_jsx(CodeBlockView, { lang: lang, code: codeLines.join('\n') }, key++));
                continue;
            }
            // Horizontal rule
            if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
                out.push(_jsx("hr", {}, key++));
                i++;
                continue;
            }
            // Heading
            const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
            if (heading) {
                const level = heading[1].length;
                const content = renderInline(heading[2], onOpenFile);
                if (level === 1)
                    out.push(_jsx("h1", { children: content }, key++));
                else if (level === 2)
                    out.push(_jsx("h2", { children: content }, key++));
                else if (level === 3)
                    out.push(_jsx("h3", { children: content }, key++));
                else
                    out.push(_jsx("h4", { children: content }, key++));
                i++;
                continue;
            }
            // Table
            if (trimmed.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
                const headers = splitTableRow(trimmed);
                i += 2;
                const rows = [];
                while (i < lines.length && lines[i].trim().includes('|')) {
                    rows.push(splitTableRow(lines[i]));
                    i++;
                }
                out.push(_jsxs("table", { children: [_jsx("thead", { children: _jsx("tr", { children: headers.map((h, idx) => _jsx("th", { children: renderInline(h, onOpenFile) }, idx)) }) }), _jsx("tbody", { children: rows.map((row, rIdx) => (_jsx("tr", { children: row.map((cell, cIdx) => _jsx("td", { children: renderInline(cell, onOpenFile) }, cIdx)) }, rIdx))) })] }, key++));
                continue;
            }
            // Blockquote
            if (trimmed.startsWith('>')) {
                const quoteLines = [];
                while (i < lines.length && lines[i].trim().startsWith('>')) {
                    quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
                    i++;
                }
                out.push(_jsx("blockquote", { children: quoteLines.map((ql, idx) => _jsx("p", { children: renderInline(ql, onOpenFile) }, idx)) }, key++));
                continue;
            }
            // Unordered list
            if (/^[-*+]\s+/.test(trimmed)) {
                const items = [];
                while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
                    items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
                    i++;
                }
                out.push(_jsx("ul", { children: items.map((item, idx) => _jsx("li", { children: renderInline(item, onOpenFile) }, idx)) }, key++));
                continue;
            }
            // Ordered list
            if (/^\d+\.\s+/.test(trimmed)) {
                const items = [];
                while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
                    items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
                    i++;
                }
                out.push(_jsx("ol", { children: items.map((item, idx) => _jsx("li", { children: renderInline(item, onOpenFile) }, idx)) }, key++));
                continue;
            }
            // Paragraph
            const paraLines = [];
            while (i < lines.length
                && lines[i].trim() !== ''
                && !/^```/.test(lines[i].trim())
                && !/^#{1,4}\s+/.test(lines[i].trim())
                && !/^[-*+]\s+/.test(lines[i].trim())
                && !/^\d+\.\s+/.test(lines[i].trim())
                && !lines[i].trim().startsWith('>')
                && !/^(?:[-*_]\s*){3,}$/.test(lines[i].trim())) {
                paraLines.push(lines[i]);
                i++;
            }
            out.push(_jsx("p", { children: paraLines.map((pl, idx) => (_jsxs(React.Fragment, { children: [idx > 0 && _jsx("br", {}), renderInline(pl, onOpenFile)] }, idx))) }, key++));
        }
        return out;
    }, [text, onOpenFile]);
    return (_jsxs(_Fragment, { children: [_jsx("style", { children: MARKDOWN_STYLES }), _jsx("div", { className: className ? `dtr-md ${className}` : 'dtr-md', children: blocks })] }));
}
//# sourceMappingURL=SimpleMarkdown.js.map