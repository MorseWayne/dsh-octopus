import type { Translate } from '../../settings-copy.ts';
import * as React from "react";
import { formatRunDuration, type LocalAgentImageAttachment, type LocalAgentTranscriptItem } from "../../../core/local-agent-runs.ts";
import type { TranscriptStepGroup } from "../../../core/transcript-folding.ts";
import { DisclosureRow, MarkdownText, StateDot, TerminalBlock, UserMessageBubble, writeClipboard } from "../../dsh-primitives.tsx";
import { ImageStrip } from "../../image-attachments.tsx";
import { stepSummary } from './session-format.ts';
import { previewHugeOutput, type TurnFullOutputEntry } from './full-output.ts';

const rowLayout = {
  keepContentWhenOpen: true,
  contentClassName: 'dtr-step-content',
  contentLayoutClassName: 'dtr-step-layout',
  titleClassName: 'dtr-step-label',
};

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

export const ThinkingRow = React.memo(function ThinkingRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'thinking' }>; t: Translate }) {
  const hasBody = item.text.trim().length > 0;
  const [open, setOpen] = React.useState(Boolean(item.streaming && hasBody));

  React.useEffect(() => {
    if (!item.streaming) return;
    if (hasBody) setOpen(true);
  }, [item.streaming, hasBody]);

  const title = item.title
    ?? (item.streaming ? t('localAgentsThinkingLive') : t('localAgentsThinkingDone'));
  return <DisclosureRow {...rowLayout} className="dtr-sv-row" icon={<StateDot state={item.streaming ? 'ongoing' : 'done'} />} title={title} open={open} expandable={hasBody} onToggle={() => setOpen(!open)} running={Boolean(item.streaming)} previewChevron expandOnRowClick collapsedContent={<>
    {!open && <span className="dtr-step-summary">{item.text.split('\n', 1)[0]}</span>}
    {item.durationMs !== undefined && <span className="dtr-step-meta">{formatRunDuration(item.durationMs)}</span>}
  </>}>
    <div className="dtr-sv-think-body">{item.text}</div>
  </DisclosureRow>;
});

export const ToolItemRow = React.memo(function ToolItemRow({ item, t }: { item: Extract<LocalAgentTranscriptItem, { kind: 'tool' }>; t: Translate }) {
  const expandable = Boolean(item.command || item.input || item.output);
  const [open, setOpen] = React.useState(item.status === 'failed');
  const dotState = item.status === 'running' ? 'ongoing' : item.status === 'failed' ? 'error' : 'done';
  const labels = React.useMemo(() => {
    const zh = t('language') === 'zh';
    return { commandLine: (n: number) => zh ? `命令行 ${n}` : `Command line ${n}`, signal: (s: string) => s, exitCode: (n: number) => `exit ${n}`, noExitCode: zh ? '无退出码' : 'No exit code', running: zh ? '运行中' : 'Running', failed: zh ? '失败' : 'Failed', done: zh ? '完成' : 'Done', copy: t('localAgentsCopyMessage'), copied: t('localAgentsCopiedMessage'), noOutput: zh ? '无输出' : 'No output', collapseAria: zh ? '收起' : 'Collapse', collapse: zh ? '收起' : 'Collapse', expandAria: (n: number) => zh ? `展开 ${n} 行` : `Expand ${n} lines`, expand: (n: number) => zh ? `展开 ${n} 行` : `Expand ${n} lines` };
  }, [t]);
  return <DisclosureRow {...rowLayout} className="dtr-sv-row" icon={<StateDot state={dotState} />} title={item.title} open={open} expandable={expandable} onToggle={() => setOpen(!open)} running={item.status === 'running'} previewChevron expandOnRowClick collapsedContent={<>
    <span className="dtr-step-summary" title={item.summary ?? item.command}>{item.summary ?? item.command}</span>
    <span className="dtr-step-meta" data-status={item.status}>{item.status === 'running'
      ? labels.running + '…' : [item.exitCode !== undefined ? 'exit ' + item.exitCode : item.status === 'failed' ? labels.failed : undefined,
        item.durationMs !== undefined ? formatRunDuration(item.durationMs) : undefined].filter(Boolean).join(' · ')}</span>
  </>}>
    {item.command ? <TerminalBlock command={item.command} output={item.output} exitCode={item.exitCode} running={item.status === 'running'} runStateDot={false} labels={labels} /> : <div className="dtr-sv-iocard">{item.input && <div className="dtr-sv-iosec"><span className="dtr-sv-iolabel">{t('localAgentsToolInput')}</span><span className="dtr-sv-iotext">{item.input}</span></div>}{item.output && <div className="dtr-sv-iosec"><span className="dtr-sv-iolabel">{t('localAgentsToolOutput')}</span><span className="dtr-sv-iotext">{item.output}</span></div>}{item.exitCode !== undefined && <span>exit {item.exitCode}</span>}{item.durationMs !== undefined && <span>{formatRunDuration(item.durationMs)}</span>}</div>}
  </DisclosureRow>;
});

export const StepGroupRow = React.memo(function StepGroupRow({ group, t }: { group: TranscriptStepGroup; t: Translate }) {
  const [userExpanded, setUserExpanded] = React.useState<boolean | null>(null);
  const open = userExpanded ?? !group.defaultCollapsed;
  const title = stepSummary(group, t('language') === 'zh');
  const dotState = group.hasRunning ? 'ongoing' : group.failedToolCount > 0 ? 'warning' : 'done';
  return <DisclosureRow className="dtr-sv-stepgroup" icon={<StateDot state={dotState} />} {...rowLayout} title={title} collapsedContent={<ChevronSvg open={open} />} open={open} expandable onToggle={() => setUserExpanded(!open)} running={group.hasRunning} previewChevron expandOnRowClick>
    <div className="dtr-sv-stepgroup-body">{group.items.map(step => step.kind === 'thinking' ? <ThinkingRow key={step.id} item={step} t={t} /> : <ToolItemRow key={step.id} item={step} t={t} />)}</div>
  </DisclosureRow>;
}, (a, b) => a.t === b.t && a.group.defaultCollapsed === b.group.defaultCollapsed &&
  a.group.items.length === b.group.items.length && a.group.items.every((item, i) => item === b.group.items[i]));

export function MessageCopy({ text, t }: { text: string; t: Translate }) {
  const [copied, setCopied] = React.useState(false);
  React.useEffect(() => { if (copied) { const timer = setTimeout(() => setCopied(false), 1000); return () => clearTimeout(timer); } }, [copied]);
  const label = t(copied ? 'localAgentsCopiedMessage' : 'localAgentsCopyMessage');
  return <button type="button" className="dtr-sv-copy" aria-label={label} title={label} onClick={() => { void writeClipboard(text).then(setCopied); }}>{copied ? '✓' : '⧉'}</button>;
}

export const AssistantMessage = React.memo(function AssistantMessage({
  text,
  streaming,
  t,
  fullOutput,
  hugeExpanded,
  expandKey, outputTurn, onExpandHuge,
  onRetryFullOutput, onRequestOutput,
}: {
  text: string;
  streaming: boolean;
  t: Translate;
  fullOutput?: TurnFullOutputEntry | undefined;
  hugeExpanded?: boolean | undefined;
  expandKey: string;
  outputTurn: number | undefined;
  onExpandHuge: (key: string) => void;
  onRetryFullOutput: (turn: number) => void;
  onRequestOutput: (turn: number) => void;
}) {

  const labels = React.useMemo(
    () => ({
      code: { copyLabel: t('localAgentsCopyMessage'), copiedLabel: t('localAgentsCopiedMessage') },
      footnotes: t('localAgentsFootnotes'),
    }),
    [t],
  );
  const pending = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (!pending.current || outputTurn === undefined || fullOutput || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        onRequestOutput(outputTurn);
      }
    }, { rootMargin: '200px' });
    observer.observe(pending.current);
    return () => observer.disconnect();
  }, [fullOutput, outputTurn, onRequestOutput]);
  const effectiveText = fullOutput?.status === 'loaded' ? fullOutput.text : text;
  const isExpanded = hugeExpanded;
  const preview = React.useMemo(() => previewHugeOutput(effectiveText), [effectiveText]);
  const renderedText = preview.isHuge && !isExpanded ? preview.displayText : effectiveText;
  const handleExpandHuge = () => onExpandHuge(expandKey);

  return (
    <div className="dtr-sv-msg">
      <MarkdownText text={renderedText} streaming={streaming} labels={labels} />
      {outputTurn !== undefined && !fullOutput
        ? <button ref={pending} type="button" className="dtr-sv-btn" onClick={() => onRequestOutput(outputTurn)}>
          {t('localAgentsLoadOutput')}
        </button>
        : <MessageCopy text={effectiveText} t={t} />}
      {fullOutput?.status === 'loading' && (
        <div className="dtr-sv-output-note" data-state="loading" role="status">
          {t('localAgentsFullOutputLoading')}
        </div>
      )}
      {fullOutput?.status === 'expired' && (
        <div className="dtr-sv-output-note" data-state="expired">
          {t('localAgentsFullOutputExpired')}
        </div>
      )}
      {fullOutput?.status === 'error' && (
        <div className="dtr-sv-output-note" data-state="error">
          <span>{t('localAgentsFullOutputError', { error: fullOutput.error })}</span>
          {outputTurn !== undefined && (
            <button type="button" className="dtr-sv-btn" onClick={() => onRetryFullOutput(outputTurn)}>
              {t('localAgentsFullOutputRetry')}
            </button>
          )}
        </div>
      )}
      {preview.isHuge && !isExpanded && (
        <div className="dtr-sv-output-banner">
          <span>
            {t('localAgentsFullOutputHugeHint', {
              shown: preview.shownChars.toLocaleString(),
              total: preview.totalChars.toLocaleString(),
            })}
          </span>
          <button type="button" className="dtr-sv-btn" onClick={handleExpandHuge}>
            {t('localAgentsFullOutputShowAll', { total: preview.totalChars.toLocaleString() })}
          </button>
        </div>
      )}
    </div>
  );
});

export const PromptBubble = React.memo(function PromptBubble({ prompt, images = [], t, runId }: { prompt: string; images?: LocalAgentImageAttachment[] | undefined; t: Translate; runId?: string }) {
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
});

