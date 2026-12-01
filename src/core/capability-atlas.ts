import { MODEL_EVIDENCE } from './model-evidence.ts';

/** Bundled research snapshot, never a list of grants or a personal-plan inventory. */
export interface AtlasModel {
  id: string; label: string; family: 'Gemini' | 'GPT'; stage: 'stable' | 'preview' | 'documented' | 'historical';
  tasks: readonly string[]; image: boolean | null; context: number | null;
  /** Named product/API levels, not measured settings or levels exposed by a particular bridge. */
  efforts: readonly string[]; effortStatus?: 'unverified'; effortSource?: string;
  source: string; updated: string; routes: readonly {provider: string; model: string}[];
  measurements: readonly {suite: string; effort: string; score: number; source?: string}[];
  notes?: {zh: string; en: string};
}
const checked = '2026-12-01';
const medium = ['low','medium','high'];
const full = [...medium,'xhigh'];
const flash = ['minimal','low','medium','high'];
const engineering = ['deep','debugging','backend-data','code-review','writing','visual-engineering'];
const routine = ['quick','scout','verification-automation','writing','visual-engineering'];
const measurements = (id: string): AtlasModel['measurements'] => MODEL_EVIDENCE.filter(c => c.model === id).flatMap(c => {
  const b = c.benchmark;
  return !b ? [] : [
    ...(b.codingPct === null ? [] : [{suite:'FrontierCode-AA 2.0', effort:c.effort, score:b.codingPct, source:b.source}]),
    ...(b.terminalPct === null ? [] : [{suite:'Terminal-Bench 4.1', effort:c.effort, score:b.terminalPct, source:b.source}]),
  ];
});
const routes = (providers: readonly string[], model: string) => providers.map(provider => ({provider, model}));
// These are ID mappings, not assertions that a particular account/bridge offers a model.
// The context below is the public API specification, not an ACP transport guarantee.
function gemini(id: string, label: string, stage: AtlasModel['stage'], tasks: readonly string[], efforts: readonly string[], zh: string, en: string): AtlasModel {
  return {id,label:'Gemini '+label,family:'Gemini',stage,tasks,image:true,context:1_048_576,efforts,
    source:`https://aistudio.google.com/docs/models/${id}`,updated:checked,
    routes:routes(['google','google-ai','google-vertex','antigravity','antigravity-acp','aisub2api'],id),measurements:measurements(id),notes:{zh,en}};
}
const geminis: AtlasModel[] = [
  gemini('gemini-4-neon','4 Neon','stable',[...engineering,'frontend-engineering'],full,'侧重软件工程、多模态分析与完成任务的速度。','Software engineering and multimodal analysis, with an emphasis on time to completion.'),
  gemini('gemini-4-carbon','4 Carbon','stable',[...engineering,'ultrabrain','artistry'],medium,'适用于复杂推理、跨模块工程与科学分析。','Complex reasoning, cross-module engineering and scientific analysis.'),
  gemini('gemini-4-hydrogen','4 Hydrogen','stable',routine,full,'面向日常编程与低延迟工作流。','Everyday coding and latency-sensitive work.'),
  gemini('gemini-4-argon','4 Argon','stable',engineering,medium,'侧重推理效率；个人订阅不提供不代表模型退役。','Efficient reasoning. A subscription restriction is not model retirement.'),
  gemini('gemini-3.8-flash','3.8 Flash','stable',[...routine,'debugging'],medium,'通用 Flash，适用于工程与多步任务；接入状态按实际渠道核验。','General-purpose Flash for engineering and multi-step work. Delivery is verified per connection.'),
  gemini('gemini-3.6-flash','3.6 Flash','stable',routine,flash,'上一代通用 Flash，侧重速度与多模态理解。','Previous-generation Flash for fast multimodal workflows.'),
  gemini('gemini-3.5-flash-lite','3.5 Flash-Lite','stable',routine,flash,'面向高吞吐量的归类、提取和轻量任务。','High-throughput classification, extraction and lightweight work.'),
  gemini('gemini-3.1-flash-lite','3.1 Flash-Lite','stable',routine,flash,'轻量通用模型，适合有成本和响应时间限制的任务。','Lightweight general-purpose work with latency and cost constraints.'),
  gemini('gemini-3.1-pro-preview','3.1 Pro','preview',engineering,medium,'公开预览版，适用于代码推理和精确的多步工具使用。','Public preview for engineering reasoning and precise multi-step tool use.'),
  gemini('gemini-3-flash-preview','3 Flash','preview',routine,flash,'公开预览版；可用性以所选渠道实时目录为准。','Public preview. Availability depends on the selected connection.'),
  gemini('gemini-2.5-flash-lite','2.5 Flash-Lite','stable',routine,[],'API 仍对既有用户供应，未退役；原生接口按思考预算而非命名档位设置。','Still served to existing API users, not deprecated. The original API uses a thinking budget rather than named levels.'),
  ...['pro','flash'].map(t => gemini(`gemini-2.5-${t}`,`2.5 ${t === 'pro' ? 'Pro' : 'Flash'}`,'historical',t==='pro'?engineering:routine,[],
    '旧版参考资料；端点可能由供应商重定向。不将历史型号自动提名为实际目标。','Legacy reference; provider redirects may change the actual model. Not nominated automatically.')),
];
// Product rows are curated independently of the benchmark snapshot. A new benchmark cannot
// create a product, and a product with no comparable measurements keeps its published specs.
const openaiModels = 'https://developers.openai.com/api/docs/models';
const openaiFive = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type GptSpec = Pick<AtlasModel, 'id' | 'label' | 'context' | 'image' | 'efforts' | 'effortSource' | 'notes'>;
const gptSpecs: readonly GptSpec[] = [
  { id: 'gpt-6.2-astra', label: 'GPT 6.2 Astra', context: 1_050_000, image: true, efforts: openaiFive, effortSource: openaiModels,
    notes: { zh: '适合复杂编码、电脑操作和文档工作。API 总窗口不等于单次输入上限。', en: 'For complex coding, computer use and document work. The API context window is not the maximum input size.' } },
  { id: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', context: 1_050_000, image: true, efforts: openaiFive, effortSource: openaiModels,
    notes: { zh: '面向日常编码和多步工具任务。API 规格不代表每个接入渠道都开放相同档位。', en: 'For everyday coding and multi-step tool use. A connection may expose fewer levels than the API.' } },
  { id: 'gpt-6.1-sol', label: 'GPT 6.1 Sol', context: 1_050_000, image: true, efforts: openaiFive,
    notes: { zh: '面向复杂编码和专业工作。OpenAI 标注 Codex 默认窗口为 500K，与 API 总窗口不同。', en: 'For complex coding and professional work. OpenAI documents a 500K default window in Codex, distinct from the API window.' } },
  { id: 'gpt-6.1-terra', label: 'GPT 6.1 Terra', context: 1_050_000, image: true, efforts: ['none', ...openaiFive],
    notes: { zh: '侧重视觉推理、屏幕操作和写作。none 是明确支持的 API 设置，表示关闭推理。', en: 'For visual reasoning, screen interaction and writing. The API explicitly supports none to disable reasoning.' } },
];
const gpts: AtlasModel[] = gptSpecs.map(spec => ({
  ...spec, family: 'GPT', stage: 'documented', source: `${openaiModels}/${spec.id}`, updated: checked,
  tasks: [...new Set(MODEL_EVIDENCE.filter(c => c.model === spec.id).flatMap(c => c.strengths))],
  routes: routes(['openai-codex', 'openai', 'aisub2api'], spec.id), measurements: measurements(spec.id),
}));
export const ATLAS_MODELS: readonly AtlasModel[] = Object.freeze([...geminis,...gpts]);
const pairKey = (provider:string,model:string) => JSON.stringify([provider,model]);
const byRoute = new Map(ATLAS_MODELS.flatMap(m => m.routes.map(r => [pairKey(r.provider,r.model),m] as const)));
export const atlasForRoute = (provider:string,model:string) => byRoute.get(pairKey(provider,model));
