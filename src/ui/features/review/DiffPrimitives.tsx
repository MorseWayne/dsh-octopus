import * as React from "react";
import type { ParsedDiffFile } from "../../../core/diff-annotations.ts";
import { tokenizeSyntaxLine, type DiffLanguage } from "../../../core/diff-syntax.ts";
import { mergeSyntaxAndInlineSpans, type DiffRenderLine } from "../../../core/diff-view-model.ts";
import type { LocalAgentDiffFile } from "../../../core/local-agent-runs.ts";
import { MAX_AUTO_LOAD_UNTRACKED_BYTES, shouldDeferFileDiffAutoLoad } from "../../../core/diff-load-scheduler.ts";

export interface WorktreeFileDiffState {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  parsed?: ParsedDiffFile;
  binary?: boolean;
  truncated?: boolean;
  tooLarge?: boolean;
  sizeBytes?: number;
  error?: string;
  forced?: boolean;
}

export function FileDiffLoadNotice({ file, state, isZh, onRequest, compact = false }: {
  file: LocalAgentDiffFile;
  state: WorktreeFileDiffState | undefined;
  isZh: boolean;
  onRequest: (force?: boolean) => void;
  compact?: boolean;
}) {
  let message: string | undefined;
  let action: string | undefined;
  let force = false;
  if (state?.status === 'loading') {
    message = isZh ? '正在加载该文件 Diff…' : 'Loading file diff…';
  } else if (state?.status === 'error') {
    message = state.error;
    action = isZh ? '重试' : 'Retry';
    force = !!state.forced;
  } else if (file.binary || state?.binary) {
    message = isZh ? '二进制文件变更，无法以文本预览。' : 'Binary file changed — text preview unavailable.';
  } else if (state?.truncated || state?.tooLarge) {
    message = isZh ? '该文件 Diff 超出单文件预览上限。' : 'This diff exceeds the per-file preview limit.';
    if (!state.forced) action = isZh ? '强制加载更大范围' : 'Load larger preview';
    force = true;
  } else if (!state || state.status === 'idle') {
    if (shouldDeferFileDiffAutoLoad(file)) {
      const change = file.sizeBytes && file.sizeBytes > MAX_AUTO_LOAD_UNTRACKED_BYTES
        ? `${Math.ceil(file.sizeBytes / 1024)} KiB` : `+${file.additions} / -${file.deletions}`;
      message = isZh ? `该文件改动较大（${change}），默认未展开以保持流畅。` : `Large change (${change}). Load when ready.`;
    }
    action = isZh ? '加载此文件 Diff' : 'Load file diff';
  } else {
    return null;
  }
  return <div className={compact ? 'dtr-sv-wt-msg' : 'oct-dv-file-notice'} aria-busy={state?.status === 'loading'} role={state?.status === 'error' ? 'alert' : undefined}>
    {message}{' '}
    {action && <button type="button" className={compact ? 'dtr-sv-btn' : 'oct-dv-btn oct-dv-btn-outline'} onClick={() => onRequest(force)}>{action}</button>}
  </div>;
}

export function DvIcon({ name }: { name: 'back' | 'sidebar' | 'branch' | 'chevron' | 'folder' | 'copy' | 'check' | 'up' | 'down' | 'search' | 'wrap' | 'refresh' | 'collapse' | 'expand' }) {
  const body = {
    back: <path d="M9.5 3.5 5 8l4.5 4.5M5.5 8H13" />,
    sidebar: <><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.8" /><path d="M6 2.8v10.4" /></>,
    branch: <><circle cx="4.5" cy="3.5" r="1.4" /><circle cx="11.5" cy="4.5" r="1.4" /><circle cx="4.5" cy="12.5" r="1.4" /><path d="M4.5 4.9v6.2M11.5 5.9c0 3.6-7 1.8-7 5.2" /></>,
    chevron: <path d="m6 4 4 4-4 4" />,
    folder: <path d="M2.2 4.5a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.4h4.9a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2z" />,
    copy: <><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4" /><path d="M10.5 5.5V4.2A1.2 1.2 0 0 0 9.3 3H4.2A1.2 1.2 0 0 0 3 4.2v5.1a1.2 1.2 0 0 0 1.2 1.2h1.3" /></>,
    check: <path d="M3.2 8.4 6.4 11.4 12.8 4.6" />,
    up: <path d="M8 12.5V3.5M4.5 7 8 3.5 11.5 7" />,
    down: <path d="M8 3.5v9M4.5 9 8 12.5 11.5 9" />,
    search: <><circle cx="7" cy="7" r="4.3" /><path d="m10.3 10.3 3 3" /></>,
    wrap: <><path d="M2.5 4.5h11M2.5 8h8a2 2 0 1 1 0 4h-2" /><path d="m9.8 10.4-1.6 1.6 1.6 1.6M2.5 12h3" /></>,
    refresh: <><path d="M12.8 8a4.8 4.8 0 1 1-1.2-3.2" /><path d="M12.8 2.8v2.6h-2.6" /></>,
    collapse: <path d="M4.5 6 8 3l3.5 3M4.5 10 8 13l3.5-3" />,
    expand: <path d="M4.5 5.5 8 8.5l3.5-3M4.5 10.5 8 7.5l3.5 3" />,
  }[name];
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {body}
    </svg>
  );
}

export const HighlightedLine = React.memo(function HighlightedLine({
  content,
  language,
  lineKind,
  inlineSpans,
  whitespaceOnly,
}: {
  content: string;
  language: DiffLanguage;
  lineKind: 'add' | 'del' | 'ctx';
  inlineSpans: DiffRenderLine['inlineSpans'];
  whitespaceOnly: boolean | undefined;
}) {
  if (!content) return <> </>;
  const tokens = tokenizeSyntaxLine(content, language);
  const segments = whitespaceOnly
    ? tokens.map((tok) => ({ text: tok.text, syntax: tok.kind, changed: false }))
    : mergeSyntaxAndInlineSpans(tokens, inlineSpans);
  const changeClass = lineKind === 'del' ? 'oct-dv-chg-del' : lineKind === 'add' ? 'oct-dv-chg-add' : '';
  return (
    <>
      {segments.map((seg, idx) => {
        const syntaxClass = seg.syntax === 'plain' ? '' : `oct-dv-t-${seg.syntax}`;
        const cls = seg.changed && changeClass
          ? syntaxClass ? `${syntaxClass} ${changeClass}` : changeClass
          : syntaxClass;
        return cls ? <span key={idx} className={cls}>{seg.text}</span> : <React.Fragment key={idx}>{seg.text}</React.Fragment>;
      })}
    </>
  );
});

export function statusInitial(status: string): string {
  switch (status) {
    case 'added': return 'A';
    case 'deleted': return 'D';
    case 'renamed': return 'R';
    case 'untracked': return 'U';
    default: return 'M';
  }
}

export const DiffNoteEditor = React.memo(function DiffNoteEditor({
  meta,
  initialValue,
  placeholder,
  hint,
  cancelLabel,
  saveLabel,
  onCancel,
  onSave,
}: {
  meta: string;
  initialValue: string;
  placeholder: string;
  hint: string;
  cancelLabel: string;
  saveLabel: string;
  onCancel: () => void;
  onSave: (trimmedText: string) => void;
}) {
  const [draft, setDraft] = React.useState(initialValue);
  React.useEffect(() => { setDraft(initialValue); }, [initialValue]);
  const submit = () => {
    const trimmed = draft.trim();
    if (trimmed) onSave(trimmed);
  };
  return (
    <div className="oct-dv-note-editor">
      <span className="oct-dv-note-meta">{meta}</span>
      <textarea
        autoFocus
        rows={2}
        value={draft}
        placeholder={placeholder}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <div className="oct-dv-note-editor-foot">
        <span className="oct-dv-note-hint">{hint}</span>
        <div className="oct-dv-note-actions">
          <button type="button" className="oct-dv-btn" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button type="button" className="oct-dv-btn oct-dv-btn-primary" disabled={!draft.trim()} onClick={submit}>
            {saveLabel}
          </button>
        </div>
      </div>
    </div>
  );
});
