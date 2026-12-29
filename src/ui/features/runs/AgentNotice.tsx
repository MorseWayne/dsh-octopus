import * as React from 'react';
import { AgentIcon, agentName } from '../../design/AgentIcon.tsx';
import { useRunSummary } from '../../local-agent-runs-client.ts';
import type { Translate } from '../../settings-copy.ts';
import type { Notice } from './agent-notice.ts';
import { preview } from './task-evidence.ts';

function label(data: Notice, t: Translate) {
  if (data.type === 'question') return t('noticeQuestion');
  if (data.type === 'stall') return t('noticeStall');
  if (data.status === 'failed') return t('localAgentsPhaseFailed');
  if (data.status === 'killed') return t('octopusStopped');
  if (data.incomplete) return t('taskIncomplete');
  return t(data.review ? 'taskReview' : 'noticeResult');
}

function Message({ data, sessionId, t }: { data: Notice; sessionId: string; t: Translate }) {
  const summary = useRunSummary(data.runId, sessionId);
  const run = summary && !summary.sessionArchived && summary.sessionId === sessionId && summary.turns === data.turn ? summary : undefined;
  const name = preview(agentName(run?.agent, run?.agentLabel), 60) || t('noticeWorker');
  const task = preview(run?.sessionTitle || run?.description, 100);
  const text = data.type === 'stall' ? t(data.tool ? 'noticeToolQuiet' : 'noticeQuiet', { tool: data.tool, seconds: data.seconds }) : data.text;
  const tone = data.type !== 'result' ? 'waiting' : data.status === 'failed' ? 'failed'
    : data.incomplete || data.review || data.status === 'killed' ? 'waiting' : 'done';
  return <article className="oct-notice" data-oct-notice={data.type} data-tone={tone}>
    <AgentIcon id={run?.agent} size="notice"/>
    <div>
      <header><strong>{name}</strong><span>{label(data, t)}</span>
        <small>{task || data.runId.slice(-6)} · {t('taskTurn', { turn: data.turn })}</small>
        {data.time !== undefined && <time>{new Date(data.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</time>}
      </header>
      {text && (text.length > 180 ? <details><summary>{preview(text, 150)}</summary><p>{text}</p></details> : <p>{text}</p>)}
    </div>
  </article>;
}

class NoticeBoundary extends React.Component<React.PropsWithChildren<{ fallback: string }>, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export function AgentNotice({ node, sessionId, t }: { node: { data: Notice; key: string }; sessionId: string; t: Translate }) {
  return <NoticeBoundary key={node.key} fallback={t('noticeWorker')}>
    <Message data={node.data} t={t} sessionId={sessionId}/>
  </NoticeBoundary>;
}
