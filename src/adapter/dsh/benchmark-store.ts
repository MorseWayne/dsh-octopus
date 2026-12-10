import { open, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BENCHMARK_PATH, suites, type Suite, type Measurement, type BenchmarkSnapshot } from '../../core/combination-benchmarks.ts';

const repo = 'harbor-framework/terminal-bench';
const rawOrigin = `https://raw.githubusercontent.com/${repo}/`;
const api = `https://api.github.com/repos/${repo}`;
const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const frontierUrl = 'https://cognition.com/data/frontier-code-2.0/data.json';
const submission = /^leaderboard\/submissions\/[\w.-]+\.json$/;
const label = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u);
const positive = z.number().nonnegative();
const percent = positive.max(100);
const fraction = positive.max(1);
const date = z.iso.date();
const rowSchema = z.strictObject({
  suite:z.enum(suites), agent:label, agentVersion:label.optional(), model:label, effort:label,
  score:percent, samples:z.number().int().positive(), ci:percent.optional(), cost:positive.optional(),
  correct:fraction.optional(), tokens:positive.optional(), date:date.optional(), url:z.string().max(512),
});
const cacheSchema = z.strictObject({version:z.literal(1),fetchedAt:z.iso.datetime(), revision:sha.optional(), skipped:z.number().int().nonnegative().optional(), rows:z.array(rowSchema).min(1).max(4096)});
function modelId(value: string) {
  const name = value.toLowerCase().replace(/^gemini\/(?=gemini-)/,'').replace(/^(openai|google|anthropic)\//,'').replace(/\s+/g,'-');
  return name.startsWith('claude-') ? name.replace(/\./g,'-') : name;
}
function harness(value: string) {
  const id = value.toLowerCase();
  if (id === 'codex' || id === 'codex-cli') return 'codex';
  if (id === 'claude code' || id === 'claude-code') return 'claude-code';
  if (['antigravity-cli','antigravity cli','antigravity','agy'].includes(id)) return 'agy';
  return id;
}
const terminalSchema = z.object({
  leaderboard:z.literal('4-1-0'),source_filter:z.object({agent:label,agent_version:label.nullish(),model_name:label,reasoning_effort:label.nullish()}),
  metadata:z.object({date:date}), metrics:z.object({accuracy:percent,accuracy_ci95_half_width:percent,
    n_trials:z.number().int().positive(),total_cost_usd:positive.nullish()}),
});
export function parseTerminal(value: unknown, path: string, revision:string): Measurement | undefined {
  const {source_filter} = z.object({source_filter:z.object({agent:label.nullable(),model_name:label.nullable()})}).parse(value);
  if (source_filter.agent === null || source_filter.model_name === null) return undefined;
  const {source_filter:f,metadata,metrics:m} = terminalSchema.parse(value);
  return {suite:'terminal',agent:harness(f.agent),agentVersion:f.agent_version ?? undefined,model:modelId(f.model_name),
    effort:f.reasoning_effort?.toLowerCase() ?? 'unspecified',score:m.accuracy,samples:m.n_trials,ci:m.accuracy_ci95_half_width,
    date:metadata.date,cost:m.total_cost_usd ?? undefined,url:rawOrigin+revision+'/'+path};
}
const map = <T extends z.ZodType>(value:T) => z.record(z.string(),value);
const frontierSchema = z.object({models:z.array(label).min(1).max(512), harness:map(label), efforts:map(z.array(label).max(32)),
  subsets:z.object({main:z.literal(132)}), data:map(map(z.object({main:z.object({
    new_score:fraction,correct:fraction,cost:positive.nullish(),tokens:positive.nullish(),
  }).nullish()})))});
export function parseFrontier(value:unknown): Measurement[] {
  const src = frontierSchema.parse(value);
  const rows: Measurement[] = [];
  for (const name of src.models) {
    const agent = src.harness[name], efforts = src.efforts[name];
    if (!agent || !efforts || !src.data[name]) throw new Error('Incomplete FrontierCode model metadata');
    for (const effort of efforts) {
      const record = src.data[name][effort];
      if (!record) throw new Error('Missing declared FrontierCode effort');
      const result = record.main;
      if (result) rows.push({suite:'frontier',agent:harness(agent),model:modelId(name),effort:effort.toLowerCase(),
        score:100*result.new_score,samples:src.subsets.main,correct:result.correct,cost:result.cost ?? undefined,
        tokens:result.tokens ?? undefined,url:frontierUrl});
    }
  }
  return rows;
}

const MB = 1024*1024;
async function download(source:Suite, fetcher:typeof fetch) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(120_000)]);
  let total = 0;
  async function json(url:string, limit:number) {
    const response = await fetcher(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(12_000)]),redirect:'error',credentials:'omit'});
    if (!response.ok || !response.body) throw new Error('HTTP '+response.status);
    if (Number(response.headers.get('content-length')) > limit) throw new Error('Response too large');
    const parts:Uint8Array[] = [];
    let size = 0;
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length;
      total += part.length;
      if (size > limit || total > 96*MB) throw new Error('Response too large');
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  }
  try {
    if (source === 'frontier') return {rows:parseFrontier(await json(frontierUrl,12*MB))};
    const head = z.object({sha,commit:z.object({tree:z.object({sha})}).optional()})
      .parse(await json(api+'/commits/main',4*MB));
    const treeId = head.commit?.tree.sha ?? head.sha;
    const tree = z.object({sha,truncated:z.literal(false),tree:z.array(z.object({path:z.string(),type:z.string()}))})
      .parse(await json(`${api}/git/trees/${treeId}?recursive=1`,12*MB));
    if (tree.sha !== treeId) throw new Error('Git tree revision mismatch');
    const files = tree.tree.filter(f => f.type === 'blob' && submission.test(f.path)).map(f=>f.path);
    if (!files.length || files.length > 1024 || new Set(files).size !== files.length) throw new Error('Unexpected submission count');
    const rows:Measurement[] = [];
    let skipped = 0;
    for (let i=0;i<files.length;i+=8) {
      const batch = await Promise.all(files.slice(i,i+8).map(async path => {
        const value = await json(rawOrigin+head.sha+'/'+path,MB);
        // The archive also contains submissions predating the leaderboard field.
        const {leaderboard} = z.object({leaderboard:z.string().nullish()}).parse(value);
        if (leaderboard == null) z.object({metadata:z.object({}), metrics:z.object({})}).parse(value);
        if (leaderboard !== '4-1-0') return;
        const row = parseTerminal(value,path,head.sha);
        if (!row) skipped++;
        return row;
      }));
      for (const row of batch) if (row) rows.push(row);
    }
    return {rows,revision:head.sha,skipped};
  } finally {controller.abort();}
}

function validate(value:unknown, source:Suite) {
  const snapshot = cacheSchema.parse(value);
  const {rows, fetchedAt, skipped} = snapshot;
  // Older cache envelopes carry the immutable revision only in the source URLs.
  const revision = snapshot.revision ?? rows[0]?.url.slice(rawOrigin.length).split('/')[0];
  const prefix = rawOrigin+revision+'/';
  if (rows.some(r => r.suite !== source || (source === 'frontier' ? r.url !== frontierUrl || r.samples !== 132 :
    !sha.safeParse(revision).success || !r.url.startsWith(prefix) || !submission.test(r.url.slice(prefix.length)) || r.ci === undefined)))
    throw new Error('Invalid source provenance');
  return {rows, fetchedAt, ...(snapshot.revision && {revision:snapshot.revision}), ...(skipped !== undefined && {skipped})};
}
export class BenchmarkStore {
  private readonly dir:string;
  private readonly fetcher:typeof fetch;
  private state:BenchmarkSnapshot = {terminal:{rows:[]},frontier:{rows:[]}};
  private loaded?:Promise<void>;
  private pending = new Map<Suite,Promise<void>>();
  constructor(stateDir:string,fetcher=fetch) {this.dir=join(stateDir,'benchmarks');this.fetcher=fetcher;}
  private path(source:Suite) {return join(this.dir,source+'.json');}
  private async load(source:Suite) {
    try {
      const file = await open(this.path(source),'r');
      try {
        if ((await file.stat()).size > 4*MB) throw new Error();
        this.state[source]=validate(JSON.parse(await file.readFile('utf8')),source);
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.state[source]={rows:[],error:'Invalid benchmark cache'};
    }
  }
  async snapshot() {
    await (this.loaded ??= Promise.all(suites.map(s=>this.load(s))).then(()=>{}));
    return {...this.state};
  }
  async refresh(source:Suite) {
    await this.snapshot();
    if (!this.pending.has(source)) this.pending.set(source,this.update(source).finally(()=>this.pending.delete(source)));
    await this.pending.get(source);
    return this.snapshot();
  }
  private async update(source:Suite) {
    try {
      const imported=await download(source,this.fetcher);
      const cache={version:1,fetchedAt:new Date().toISOString(),...imported};
      const payload=JSON.stringify(cache);
      const next=validate(JSON.parse(payload),source);
      if (Buffer.byteLength(payload)>4*MB) throw new Error('Cache too large');
      await mkdir(this.dir,{recursive:true,mode:0o700});
      const tmp=this.path(source)+'.'+randomUUID()+'.tmp';
      try {
        await writeFile(tmp,payload,{flag:'wx',mode:0o600});
        await rename(tmp,this.path(source));
      } finally {await rm(tmp,{force:true});}
      this.state[source]=next;
    } catch (error) {
      let message = error instanceof Error ? error.message : 'Refresh failed';
      if (error instanceof SyntaxError) message = 'Invalid JSON';
      if (error instanceof z.ZodError) message = 'Invalid official data schema';
      this.state[source]={...this.state[source],error:message.slice(0,200)};
    }
  }
}
export function benchmarkRoute(store:BenchmarkStore) {
  return {path:'/'+BENCHMARK_PATH,methods:['GET','POST'] as const,requestBody:'streaming' as const,auth:'required' as const,
    async fetch(request:Request) {
      const source=new URL(request.url).searchParams.get('source');
      const headers={'cache-control':'no-store'};
      if (request.method==='GET') return Response.json(await store.snapshot(),{headers});
      if (request.method!=='POST' || !suites.some(s=>s===source) || request.headers.get('x-octopus-refresh')!=='1')
        return Response.json({error:'invalid_request'},{status:400,headers});
      return Response.json(await store.refresh(source as Suite),{headers});
    }};
}
