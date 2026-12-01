import type {ModelCatalog} from '../core/recommendations.ts';

export interface ProfileCatalog extends ModelCatalog {
  default?: {provider:string;model:string};
  routableProviders?: readonly string[];
}
/** Client can veto known-bad/incomplete profiles; a passing result is not host attestation. */
const knownAgentBridge=(id:string)=>/acp|antigravity/i.test(id);
// Keep these role checks separate: qualifying as a reviewer never qualifies a bridge as a root.
export function possibleParent(id:string) { return id!=='openai-codex' && !knownAgentBridge(id); }
export function possibleReviewer(id:string) { return id!=='openai-codex' && !knownAgentBridge(id); }
export function canRequestActivation(catalog:ProfileCatalog|undefined,ready:boolean):boolean {
  if(!ready||!catalog?.default?.provider||!possibleParent(catalog.default.provider)||!catalog.default.model||catalog.failures.length) return false;
  const parent=catalog.groups.find(g=>g.id===catalog.default!.provider);
  if(!parent?.models.some(m=>m.id===catalog.default!.model)) return false;
  const ids=[catalog.default.provider,...(catalog.routableProviders??[]),...catalog.groups.map(g=>g.id)];
  return !ids.some(knownAgentBridge);
}
