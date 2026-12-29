import { useId } from 'react';
import { formatLocalAgentLabel } from '../../core/local-agents.ts';

export function agentName(id?: string, label?: string): string {
  if (id === 'codex') return 'Codex';
  if (id === 'agy') return 'Antigravity';
  return id ? formatLocalAgentLabel(id, label) : label ?? '';
}

// Lobe Icons 1.107.0 (MIT), adapted for small inline marks. See docs/agent-icon-license.md.
// Scope paint servers to each instance: several task rows can show the same brand.
function Glyph({ id }: { id: string | undefined }) {
  const paint = useId();
  if (id === 'codex') return <svg viewBox="1.6 1.6 20.8 20.8" aria-hidden="true">
    <defs>
      <linearGradient id={paint} x1="0" y1="0" x2="0" y2="1">
        <stop stopColor="#B1A7FF"/>
        <stop offset=".5" stopColor="#7A9DFF"/>
        <stop offset="1" stopColor="#3941FF"/>
      </linearGradient>
    </defs>
    <rect x="7" y="8" width="10.5" height="7.8" fill="#fff"/>
    <path fill={'url(#' + paint + ')'} d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z"/>
  </svg>;
  if (id === 'agy') return <svg viewBox="0 0 24 24" aria-hidden="true">
    <defs>
      <linearGradient id={paint} x1="0" y1="0" x2="0" y2="1">
        <stop stopColor="#FFBF29"/>
        <stop offset=".3" stopColor="#37A973"/>
        <stop offset=".73" stopColor="#3584FA"/>
        <stop offset="1" stopColor="#348CF6"/>
      </linearGradient>
      <radialGradient id={paint + '-red'} cx=".68" cy=".1" r=".53">
        <stop stopColor="#FC413D"/>
        <stop offset="1" stopColor="#FC413D" stopOpacity="0"/>
      </radialGradient>
      <path id={paint + '-shape'} d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z"/>
    </defs>
    <use href={'#' + paint + '-shape'} fill={'url(#' + paint + ')'}/>
    <use href={'#' + paint + '-shape'} fill={'url(#' + paint + '-red)'}/>
  </svg>;
  if (id === 'opencode') return <svg viewBox="0 0 24 24" aria-hidden="true">
    <path fill="currentColor" fillRule="evenodd" d="M16 6H8v12h8V6zm4 16H4V2h16v20z"/>
  </svg>;
  return <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="5" width="16" height="12" rx="3"/>
    <path d="M10 2v3M7 10v2m6-2v2"/>
  </svg>;
}

// The executor ID selects the mark. Never use a model, task name or account.
export function AgentIcon({ id, label, size = 'inline' }: {
  id: string | undefined;
  label?: string | undefined;
  size?: 'inline' | 'tile' | 'notice';
}) {
  return <span className="oct-agent-icon" data-agent={id} data-size={size}
    {...(label ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}>
    <Glyph id={id}/>
  </span>;
}
