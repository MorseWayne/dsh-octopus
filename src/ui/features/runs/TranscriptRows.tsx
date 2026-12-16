import * as React from "react";
import { formatRunDuration, type LocalAgentImageAttachment, type LocalAgentTranscriptItem } from "../../../core/local-agent-runs.ts";
import type { TranscriptStepGroup } from "../../../core/transcript-folding.ts";
import { DisclosureRow, MarkdownText, StateDot, TerminalBlock, UserMessageBubble, writeClipboard } from "../../dsh-primitives.tsx";
import { ImageStrip } from "../../image-attachments.tsx";
import { localAgentImageUrl } from "../../local-agent-runs-client.ts";
import type { Translate } from "../../settings-copy.ts";

export function SendArrow() {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 13V3M4 7l4-4 4 4"/></svg>;
}

export function ExpandDiffIcon() {
  return <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 8.8 7.2M6.5 13.5h-4v-4M2.5 13.5l4.7-4.7"/></svg>;
}

export function ChevronSvg({ open }: { open: boolean }) {
  return (
    <span className="dtr-sv-chev" data-open={open ? '1' : '0'} aria-hidden>
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
        <path d="M4.5 2.5L8 6L4.5 9.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

export function ThinkingRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'thinking' }>; t: Translate }) {
  const hasBody = item.text.trim().length > 0;
  const [open, setOpen] = React.useState(Boolean(item.streaming && hasBody));

  React.useEffect(() => {
    if (!item.streaming) return;
    if (hasBody) setOpen(true);
  }, [item.streaming, hasBody]);

  const title = item.title
    ?? (item.streaming ? t('localAgentsThinkingLive') : t('localAgentsThinkingDone'));
  return <DisclosureRow className="dtr-sv-row" icon={<StateDot state={item.streaming ? 'ongoing' : 'done'} />} title={title} open={open} expandable={hasBody} onToggle={() => setOpen(!open)} running={Boolean(item.streaming)} previewChevron expandOnRowClick collapsedContent={[item.text.split('\n')[0]?.slice(0, 90), item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined].filter(Boolean).join(' · ')}>
    <div className="dtr-sv-think-body">{item.text}</div>
  </DisclosureRow>;
}

export function ToolItemRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'tool' }>; t: Translate }) {
  const expandable = Boolean(item.command || item.input || item.output);
  const [open, setOpen] = React.useState(item.status === 'failed');
  const dotState = item.status === 'running' ? 'ongoing' : item.status === 'failed' ? 'error' : 'done';
  const labels = React.useMemo(() => {
    const zh = t('language') === 'zh';
    return { commandLine: (n: number) => zh ? `命令行 ${n}` : `Command line ${n}`, signal: (s: string) => s, exitCode: (n: number) => `exit ${n}`, noExitCode: zh ? '无退出码' : 'No exit code', running: zh ? '运行中' : 'Running', failed: zh ? '失败' : 'Failed', done: zh ? '完成' : 'Done', copy: t('localAgentsCopyMessage'), copied: t('localAgentsCopiedMessage'), noOutput: zh ? '无输出' : 'No output', collapseAria: zh ? '收起' : 'Collapse', collapse: zh ? '收起' : 'Collapse', expandAria: (n: number) => zh ? `展开 ${n} 行` : `Expand ${n} lines`, expand: (n: number) => zh ? `展开 ${n} 行` : `Expand ${n} lines` };
  }, [t]);
  return <DisclosureRow className="dtr-sv-row" icon={<StateDot state={dotState} />} title={item.title} open={open} expandable={expandable} onToggle={() => setOpen(!open)} running={item.status === 'running'} previewChevron expandOnRowClick collapsedContent={[item.summary, item.exitCode !== undefined ? `exit ${item.exitCode}` : undefined, item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined].filter(Boolean).join(' · ')}>
    {item.command ? <TerminalBlock command={item.command} output={item.output} exitCode={item.exitCode} running={item.status === 'running'} runStateDot={false} labels={labels} /> : <div className="dtr-sv-iocard">{item.input && <div className="dtr-sv-iosec"><span className="dtr-sv-iolabel">{t('localAgentsToolInput')}</span><span className="dtr-sv-iotext">{item.input}</span></div>}{item.output && <div className="dtr-sv-iosec"><span className="dtr-sv-iolabel">{t('localAgentsToolOutput')}</span><span className="dtr-sv-iotext">{item.output}</span></div>}{item.exitCode !== undefined && <span>exit {item.exitCode}</span>}{item.durationMs !== undefined && <span>{formatRunDuration(item.durationMs)}</span>}</div>}
  </DisclosureRow>;
}

export function StepGroupRow({ group, t }: { group: TranscriptStepGroup; t: Translate }) {
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null);
  const open = userExpanded !== null ? userExpanded : !group.defaultCollapsed;
  const detailParts: string[] = [];
  if (group.thinkingCount > 0) detailParts.push(t('localAgentsStepGroupThinking', { count: group.thinkingCount }));
  if (group.toolCount > 0) detailParts.push(t('localAgentsStepGroupTools', { count: group.toolCount }));
  if (group.failedToolCount > 0) detailParts.push(t('localAgentsStepGroupFailed', { count: group.failedToolCount }));
  const dotState = group.hasRunning ? 'ongoing' : group.failedToolCount > 0 ? 'warning' : 'done';
  return <DisclosureRow className="dtr-sv-stepgroup" icon={<StateDot state={dotState} />} title={t('localAgentsStepGroupSummary', { count: group.items.length, details: detailParts.join(' · ') })} open={open} expandable onToggle={() => setUserExpanded(!open)} running={group.hasRunning} previewChevron expandOnRowClick>
    <div className="dtr-sv-stepgroup-body">{group.items.map(step => step.kind === 'thinking' ? <ThinkingRow key={step.id} item={step} t={t} /> : <ToolItemRow key={step.id} item={step} t={t} />)}</div>
  </DisclosureRow>;
}

export function MessageCopy({ text, t }: { text: string; t: Translate }) {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => { if (copied) { const timer = setTimeout(() => setCopied(false), 1000); return () => clearTimeout(timer); } }, [copied]);
  const label = t(copied ? 'localAgentsCopiedMessage' : 'localAgentsCopyMessage');
  return <button type="button" className="dtr-sv-copy" aria-label={label} title={label} onClick={() => { void writeClipboard(text).then(setCopied); }}>{copied ? '✓' : '⧉'}</button>;
}

export function AssistantMessage({ text, streaming, t }: { text: string; streaming: boolean; t: Translate }) {
  const labels = React.useMemo(() => ({ code: { copyLabel: t('localAgentsCopyMessage'), copiedLabel: t('localAgentsCopiedMessage') }, footnotes: t('localAgentsFootnotes') }), [t]);
  return <div className="dtr-sv-msg"><MarkdownText text={text} streaming={streaming} labels={labels} /><MessageCopy text={text} t={t} /></div>;
}

export function PromptBubble({ prompt, images = [], t, runId }: { prompt: string; images?: LocalAgentImageAttachment[] | undefined; t: Translate; runId?: string }) {
  const isLong = prompt.length > 320 || prompt.split('\n').length > 5;
  const [expanded, setExpanded] = React.useState(!isLong);
  const shown = expanded ? prompt : `${prompt.slice(0, 320).trimEnd()}…`;
  return (
    <div className="dtr-sv-user-row">
      <UserMessageBubble className="dtr-sv-user-bubble">
        {images.length > 0 && <ImageStrip images={images} t={t} {...(runId ? { runId } : {})} />}
        <div>{shown}</div>
        {isLong && (
          <button type="button" className="dtr-sv-user-toggle" onClick={() => setExpanded(v => !v)}>
            {expanded ? t('localAgentsCollapsePrompt') : t('localAgentsExpandPrompt')}
          </button>
        )}
        {prompt.trim() && <MessageCopy text={prompt} t={t} />}
      </UserMessageBubble>
    </div>
  );
}

