import { MODEL_BENCHMARKS, MODEL_EVIDENCE } from './model-evidence.ts';

export type AtlasFamily =
  | 'GPT'
  | 'Gemini'
  | 'Claude'
  | 'Grok'
  | 'GLM'
  | 'Kimi'
  | 'MiniMax'
  | 'Qwen'
  | 'DeepSeek'
  | 'Doubao'
  | 'MAI';

export const ATLAS_FAMILIES: readonly AtlasFamily[] = Object.freeze([
  'GPT', 'Gemini', 'Claude', 'Grok', 'GLM', 'Kimi', 'MiniMax', 'Qwen', 'DeepSeek', 'Doubao', 'MAI',
]);

export type SubscriptionPlanId =
  | 'openai-codex'
  | 'google-antigravity'
  | 'claude-subscription'
  | 'github-copilot'
  | 'cn-coding-plan';

export const SUBSCRIPTION_PLANS: readonly SubscriptionPlanId[] = Object.freeze([
  'openai-codex',
  'google-antigravity',
  'claude-subscription',
  'github-copilot',
  'cn-coding-plan',
]);

/** Bundled research snapshot, never a list of grants or a personal-plan inventory. */
export interface AtlasModel {
  id: string;
  label: string;
  family: AtlasFamily;
  stage: 'stable' | 'preview' | 'documented' | 'historical';
  tasks: readonly string[];
  image: boolean | null;
  context: number | null;
  /** Named product/API levels, not measured settings or levels exposed by a particular bridge. */
  efforts: readonly string[];
  effortStatus?: 'unverified';
  effortSource?: string;
  /** Non-API subscription ecosystems known to serve this active model (or historical reference). */
  subscriptions?: readonly SubscriptionPlanId[];
  /** Exact alternate model IDs used by subscription endpoints or snapshots (never substring/fuzzy). */
  aliases?: readonly string[];
  source: string;
  updated: string;
  routes: readonly { provider: string; model: string }[];
  measurements: readonly { suite: string; effort: string; score: number; source?: string }[];
  notes?: { zh: string; en: string };
}

const checked = '2026-12-02';
const medium = ['low', 'medium', 'high'] as const;
const fourEffort = [...medium, 'xhigh'] as const;
const fiveEffort = [...fourEffort, 'max'] as const;
const sixEffort = ['none', ...fiveEffort] as const;
const flashEffort = ['minimal', 'low', 'medium', 'high'] as const;

const engineering = ['deep', 'debugging', 'backend-data', 'code-review', 'writing', 'visual-engineering'] as const;
const coreCoding = ['deep', 'debugging', 'backend-data', 'code-review'] as const;
const routine = ['quick', 'scout', 'verification-automation', 'writing', 'visual-engineering'] as const;
const routineText = ['quick', 'scout', 'verification-automation', 'writing'] as const;

const measurements = (id: string): AtlasModel['measurements'] => {
  const fromBench = MODEL_BENCHMARKS.filter(c => c.model === id);
  const rows: { suite: string; effort: string; score: number; source?: string }[] = [];
  const seen = new Set<string>();
  const push = (suite: string, effort: string, score: number | null, source: string) => {
    if (score === null) return;
    const key = `${suite}\0${effort}`;
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ suite, effort, score, source });
  };
  for (const c of fromBench) {
    const b = c.benchmark;
    push('FrontierCode-AA 2.0', c.effort, b.codingPct, b.source);
    push('Terminal-Bench 4.1', c.effort, b.terminalPct, b.source);
    push('AA Intelligence Index v5.0.2', c.effort, b.index, b.source);
  }
  for (const c of MODEL_EVIDENCE.filter(e => e.model === id)) {
    const b = c.benchmark;
    if (!b) continue;
    push('FrontierCode-AA 2.0', c.effort, b.codingPct, b.source);
    push('Terminal-Bench 4.1', c.effort, b.terminalPct, b.source);
    push('AA Intelligence Index v5.0.2', c.effort, b.index, b.source);
  }
  return rows;
};

const routes = (providers: readonly string[], model: string) => providers.map(provider => ({ provider, model }));
const modelTasks = (id: string, fallback: readonly string[]): readonly string[] => {
  const collected = new Set<string>(fallback);
  for (const b of MODEL_BENCHMARKS) if (b.model === id) for (const s of b.strengths) collected.add(s);
  for (const e of MODEL_EVIDENCE) if (e.model === id) for (const s of e.strengths) collected.add(s);
  return [...collected];
};

// --- Google Gemini (Antigravity, Gemini CLI, GitHub Copilot, Google AI) ---
const geminiProviders = ['google', 'google-ai', 'google-vertex', 'antigravity', 'antigravity-acp', 'gemini-cli', 'aisub2api', 'sub2api'] as const;
const geminiCopilotProviders = [...geminiProviders, 'github-copilot', 'copilot'] as const;

function gemini(
  id: string,
  label: string,
  stage: AtlasModel['stage'],
  tasks: readonly string[],
  efforts: readonly string[],
  subscriptions: readonly SubscriptionPlanId[],
  zh: string,
  en: string,
  aliases?: readonly string[],
): AtlasModel {
  const providers = subscriptions.includes('github-copilot') ? geminiCopilotProviders : geminiProviders;
  return {
    id, label: 'Gemini ' + label, family: 'Gemini', stage, tasks, image: true, context: 1_048_576, efforts,
    subscriptions, ...(aliases ? { aliases } : {}),
    source: `https://aistudio.google.com/docs/models/${id}`, updated: checked,
    routes: routes(providers, id), measurements: measurements(id), notes: { zh, en },
  };
}

const geminis: AtlasModel[] = [
  gemini('gemini-4-neon', '4 Neon', 'stable', [...engineering, 'frontend-engineering'], fourEffort,
    ['google-antigravity', 'github-copilot'],
    '侧重软件工程、多模态分析与完成速度；Antigravity 付费 Pro/Ultra/企业版与 Copilot GA 可用（Antigravity 文档标明上限 512K）。',
    'Software engineering and multimodal analysis with strong completion speed. Available on paid Antigravity plans (up to 512K) and Copilot GA.'),
  gemini('gemini-4-carbon', '4 Carbon', 'stable', [...engineering, 'ultrabrain', 'artistry'], medium,
    ['google-antigravity', 'github-copilot'],
    '适用于复杂推理、跨模块工程与科学分析；Antigravity 付费 Pro/Ultra/企业版与 Copilot GA 可用。',
    'Complex reasoning, cross-module engineering and scientific analysis. Available on paid Antigravity plans and Copilot GA.'),
  gemini('gemini-4-hydrogen', '4 Hydrogen', 'stable', routine, fourEffort,
    ['google-antigravity', 'github-copilot'],
    '面向日常编程与低延迟工作流；Antigravity 全套餐（含免费/Plus）与 Copilot GA 均开放。',
    'Everyday coding and latency-sensitive work. Available across all Antigravity tiers (including Free/Plus) and Copilot GA.'),
  gemini('gemini-4-argon', '4 Argon', 'stable', engineering, medium,
    ['google-antigravity', 'github-copilot'],
    '侧重推理效率；Antigravity 仅企业版开放、Copilot GA 可用。个人订阅不提供不代表模型退役。',
    'Efficient reasoning. Antigravity Enterprise-only and Copilot GA; a personal-plan restriction is not model retirement.'),
  gemini('gemini-3.8-flash', '3.8 Flash', 'stable', [...routine, 'debugging'], medium,
    ['google-antigravity', 'github-copilot'],
    '通用 Flash；2026-11-30 起从 Antigravity 个人套餐移除，Antigravity 企业版与 Copilot GA 仍供应。',
    'General-purpose Flash. Removed from personal Antigravity plans on 2026-11-30; still served on Antigravity Enterprise and Copilot GA.'),
  gemini('gemini-3.7-flash', '3.7 Flash', 'historical', routine, medium,
    ['google-antigravity'],
    'Google API 已弃用并自动路由至 3.8 Flash，仅 Antigravity 企业版文档仍留存；不进入自动提名。',
    'Deprecated on Google API (auto-routed to 3.8 Flash); still listed on Antigravity Enterprise docs only. Not nominated automatically.'),
  gemini('gemini-3.6-flash', '3.6 Flash', 'stable', routine, flashEffort,
    ['google-antigravity'],
    '上一代通用 Flash，侧重速度与多模态理解；Antigravity 企业版仍列出。',
    'Previous-generation Flash for fast multimodal workflows; still listed on Antigravity Enterprise.'),
  gemini('gemini-3.5-flash-lite', '3.5 Flash-Lite', 'stable', routine, flashEffort,
    ['google-antigravity'],
    '面向高吞吐量的归类、提取和轻量任务。',
    'High-throughput classification, extraction and lightweight work.'),
  gemini('gemini-3.1-flash-lite', '3.1 Flash-Lite', 'stable', routine, flashEffort,
    ['google-antigravity'],
    '轻量通用模型，适合有成本和响应时间限制的任务。',
    'Lightweight general-purpose work with latency and cost constraints.'),
  gemini('gemini-3.1-pro-preview', '3.1 Pro', 'preview', engineering, medium,
    ['google-antigravity'],
    '公开预览版，适用于代码推理与多步工具使用；Antigravity 企业版仍列出。',
    'Public preview for engineering reasoning and multi-step tool use; listed on Antigravity Enterprise.',
    ['gemini-3.1-pro']),
  gemini('gemini-3-flash-preview', '3 Flash', 'preview', routine, flashEffort,
    ['google-antigravity'],
    '公开预览版（Gemini CLI Auto Gemini 3 默认包含）；可用性以所选渠道实时目录为准。',
    'Public preview (included in Gemini CLI Auto Gemini 3). Availability depends on the selected connection.'),
  gemini('gemini-2.5-flash-lite', '2.5 Flash-Lite', 'stable', routine, [],
    ['google-antigravity'],
    'API 仍对既有用户供应，未退役；原生接口按思考预算而非命名档位设置。',
    'Still served to existing API users, not deprecated. The original API uses a thinking budget rather than named levels.'),
  ...(['pro', 'flash'] as const).map(t => gemini(
    `gemini-2.5-${t}`, `2.5 ${t === 'pro' ? 'Pro' : 'Flash'}`, 'historical', t === 'pro' ? engineering : routine, [],
    ['google-antigravity'],
    '旧版参考资料（Gemini CLI 2.5 Auto 兼容）；端点可能由供应商重定向，不自动提名。',
    'Legacy reference (Gemini CLI 2.5 Auto compatibility); provider redirects may change the actual model. Not nominated automatically.',
  )),
];

// --- OpenAI GPT (ChatGPT / Codex subscription, GitHub Copilot, OpenAI) ---
const openaiModels = 'https://developers.openai.com/api/docs/models';
const gptCodexProviders = ['openai-codex', 'openai', 'aisub2api', 'sub2api'] as const;
const gptCopilotProviders = [...gptCodexProviders, 'github-copilot', 'copilot'] as const;

type GptSpec = Pick<AtlasModel, 'id' | 'label' | 'context' | 'image' | 'efforts' | 'effortSource' | 'subscriptions' | 'notes'> & {
  fallbackTasks?: readonly string[];
};

const gptSpecs: readonly GptSpec[] = [
  {
    id: 'gpt-6.2-astra', label: 'GPT 6.2 Astra', context: 1_050_000, image: true, efforts: fiveEffort, effortSource: openaiModels,
    subscriptions: ['openai-codex', 'github-copilot'],
    fallbackTasks: ['deep', 'ultrabrain', 'backend-data', 'code-review'],
    notes: {
      zh: 'ChatGPT/Codex 与 Copilot 旗舰型号，适合复杂编码、电脑操作和文档工作。API 总窗口不等于单次输入上限。',
      en: 'Flagship across ChatGPT/Codex and Copilot for complex coding, computer use and document work. API context window is not max input size.',
    },
  },
  {
    id: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', context: 1_050_000, image: true, efforts: fiveEffort, effortSource: openaiModels,
    subscriptions: ['openai-codex', 'github-copilot'],
    fallbackTasks: ['debugging', 'verification-automation', 'quick', 'unspecified', 'scout'],
    notes: {
      zh: '面向日常编码和多步工具任务，ChatGPT/Codex 与 Copilot 主力型号。接入渠道可能只开放部分推理档位。',
      en: 'Everyday coding and multi-step tool work across ChatGPT/Codex and Copilot. A connection may expose fewer levels than the API.',
    },
  },
  {
    id: 'gpt-6.1-sol', label: 'GPT 6.1 Sol', context: 1_050_000, image: true, efforts: fiveEffort,
    subscriptions: ['openai-codex', 'github-copilot'],
    fallbackTasks: ['backend-data', 'code-review'],
    notes: {
      zh: '面向复杂编码和专业工作；Codex 默认窗口为 500K，与 API 1.05M 总窗口不同。本库暂无 AA v5.0.2 同口径分。',
      en: 'Complex coding and professional work. Codex defaults to a 500K window (distinct from the 1.05M API window). No AA v5.0.2 score verified.',
    },
  },
  {
    id: 'gpt-6.1-terra', label: 'GPT 6.1 Terra', context: 1_050_000, image: true, efforts: sixEffort,
    subscriptions: ['openai-codex', 'github-copilot'],
    fallbackTasks: ['visual-engineering', 'writing'],
    notes: {
      zh: '侧重视觉推理、屏幕操作和写作；Codex CLI 0.159+ 与 Copilot GA 可用。none 表示明确支持关闭推理。',
      en: 'Visual reasoning, screen interaction and clear prose (Codex CLI 0.159+ and Copilot GA). API explicitly supports none to disable reasoning.',
    },
  },
  {
    id: 'gpt-6-astra', label: 'GPT 6 Astra', context: 1_050_000, image: true, efforts: fiveEffort,
    subscriptions: ['openai-codex', 'github-copilot'],
    fallbackTasks: ['deep', 'ultrabrain', 'backend-data', 'code-review'],
    notes: {
      zh: '上一代 Astra 复杂推理与编码型号，Codex 与 Copilot GA 仍在役（AA 仅旧版套件评分，本库不混用）。',
      en: 'Previous Astra flagship for complex coding and reasoning; still active on Codex and Copilot GA (no AA v5.0.2 score).',
    },
  },
  {
    id: 'gpt-6-sol', label: 'GPT 6 Sol', context: 1_050_000, image: true, efforts: sixEffort,
    subscriptions: ['openai-codex', 'github-copilot'],
    fallbackTasks: ['debugging', 'backend-data', 'verification-automation'],
    notes: {
      zh: 'GPT-6 系列主力编程与 Agent 型号，支持 none~max 六档，Codex 与 Copilot GA 仍在役。',
      en: 'GPT-6 coding and agentic model supporting none through max effort; still active on Codex and Copilot GA.',
    },
  },
  {
    id: 'gpt-6-luna', label: 'GPT 6 Luna', context: 1_050_000, image: true, efforts: sixEffort,
    subscriptions: ['openai-codex', 'github-copilot'],
    fallbackTasks: ['quick', 'scout', 'writing'],
    notes: {
      zh: 'OpenAI 最高性价比的轻量高频型号，适合分类、提取、结构化摘要和简单编码；Codex 与 Copilot GA 均可用。',
      en: 'Most cost-efficient OpenAI model for focused, high-volume tasks, extraction and summaries; active on Codex and Copilot GA.',
    },
  },
  {
    id: 'gpt-5.6-sol', label: 'GPT 5.6 Sol', context: 1_050_000, image: true, efforts: sixEffort,
    subscriptions: ['github-copilot'],
    fallbackTasks: ['backend-data', 'debugging', 'code-review'],
    notes: {
      zh: '上一代专业编码型号，目前仍在 GitHub Copilot GA 供应（本库暂无 AA v5.0.2 同口径分）。',
      en: 'Previous-generation professional coding model still generally available on GitHub Copilot (no AA v5.0.2 score).',
    },
  },
  {
    id: 'gpt-5.6-luna', label: 'GPT 5.6 Luna', context: 1_050_000, image: true, efforts: sixEffort,
    subscriptions: ['github-copilot'],
    fallbackTasks: ['quick', 'scout', 'writing'],
    notes: {
      zh: '上一代轻量经济型号，目前仍在 GitHub Copilot GA 供应。',
      en: 'Previous-generation cost-efficient model still generally available on GitHub Copilot.',
    },
  },
  {
    id: 'gpt-5.4-mini', label: 'GPT 5.4 mini', context: 400_000, image: true, efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    subscriptions: ['openai-codex'],
    fallbackTasks: ['quick', 'scout', 'verification-automation'],
    notes: {
      zh: '400K 上下文轻量编程与子代理型号，部分 Codex 订阅配置仍在沿用（建议新任务逐步迁移至 GPT-6 Luna/Sol）。',
      en: '400K-context lightweight coding/subagent model still seen in some Codex setups (OpenAI recommends migrating to GPT-6 series).',
    },
  },
  {
    id: 'gpt-5.4-nano', label: 'GPT 5.4 nano', context: 400_000, image: true, efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    subscriptions: ['github-copilot'],
    fallbackTasks: ['quick', 'scout'],
    notes: {
      zh: '超轻量快速型号，目前仍在 GitHub Copilot GA 供应（400K 窗口）。',
      en: 'Ultra-light fast model still generally available in GitHub Copilot (400K context window).',
    },
  },
  {
    id: 'gpt-5.3-codex', label: 'GPT 5.3 Codex', context: 400_000, image: true, efforts: fourEffort,
    subscriptions: ['github-copilot'],
    fallbackTasks: ['debugging', 'verification-automation', 'backend-data'],
    notes: {
      zh: 'GitHub Copilot 长期支持（LTS）基础兜底编码型号（400K 上下文）；Codex 订阅端已转向 GPT-6 系列。',
      en: 'GitHub Copilot long-term support (LTS) fallback coding model (400K context); Codex sign-ins have migrated toward GPT-6.',
    },
  },
];

const gpts: AtlasModel[] = gptSpecs.map(({ fallbackTasks, ...spec }) => ({
  ...spec,
  family: 'GPT',
  stage: 'documented',
  source: `${openaiModels}/${spec.id}`,
  updated: checked,
  tasks: modelTasks(spec.id, fallbackTasks ?? []),
  routes: routes(spec.subscriptions?.includes('github-copilot') ? gptCopilotProviders : gptCodexProviders, spec.id),
  measurements: measurements(spec.id),
}));

// --- Anthropic Claude (Claude Pro/Max / Claude Code, Antigravity paid, GitHub Copilot, Kiro) ---
const claudeEffortDoc = 'https://platform.claude.com/docs/en/build-with-claude/effort';
const claudeBaseProviders = ['claude-code', 'anthropic', 'kiro', 'aisub2api', 'sub2api'] as const;

function claude(
  id: string,
  slug: string,
  label: string,
  context: number,
  efforts: readonly string[],
  subscriptions: readonly SubscriptionPlanId[],
  fallbackTasks: readonly string[],
  zh: string,
  en: string,
  aliases?: readonly string[],
): AtlasModel {
  const providers: string[] = [...claudeBaseProviders];
  if (subscriptions.includes('google-antigravity')) providers.push('antigravity-acp', 'antigravity');
  if (subscriptions.includes('github-copilot')) providers.push('github-copilot', 'copilot');
  return {
    id,
    label: 'Claude ' + label,
    family: 'Claude',
    stage: 'stable',
    tasks: modelTasks(id, fallbackTasks),
    image: true,
    context,
    efforts,
    ...(efforts.length > 0 ? { effortSource: claudeEffortDoc } : {}),
    subscriptions,
    ...(aliases ? { aliases } : {}),
    source: `https://platform.claude.com/docs/en/models/${slug}/overview`,
    updated: checked,
    routes: routes(providers, id),
    measurements: measurements(id),
    notes: { zh, en },
  };
}

const claudes: AtlasModel[] = [
  claude('claude-fable-5-2', 'fable-5-2', 'Fable 5.2', 1_000_000, fiveEffort,
    ['claude-subscription', 'github-copilot'], ['ultrabrain', 'deep', 'backend-data', 'code-review', 'artistry'],
    'Anthropic 旗舰长程推理型号（AA 综合指数 65 居首），Claude Code（fable 别名）与 Copilot GA 可用；默认 high，max 耗时和额度消耗极高。',
    'Anthropic flagship for demanding reasoning and long-horizon agentic work (AA Index 65). Available in Claude Code and Copilot GA; default effort is high.'),
  claude('claude-fable-5-1', 'fable-5-1', 'Fable 5.1', 1_000_000, fiveEffort,
    ['claude-subscription', 'github-copilot'], ['ultrabrain', 'deep', 'backend-data', 'code-review'],
    '上一代 Fable 旗舰型号，仍在 Anthropic 与 GitHub Copilot GA 供应（本库暂无 AA v5.0.2 分数）。',
    'Previous Fable flagship still active on Anthropic and GitHub Copilot GA (no AA v5.0.2 score bundled).'),
  claude('claude-fable-5', 'fable-5', 'Fable 5', 1_000_000, fiveEffort,
    ['claude-subscription', 'github-copilot'], ['ultrabrain', 'deep', 'backend-data'],
    'Claude apps gateway 下 fable 别名默认解析型号，GitHub Copilot GA 亦在役。',
    'Default fable alias target in Claude apps gateway sessions; also GA on GitHub Copilot.'),
  claude('claude-opus-5-5', 'opus-5-5', 'Opus 5.5', 1_000_000, fiveEffort,
    ['claude-subscription', 'google-antigravity', 'github-copilot'], ['deep', 'ultrabrain', 'backend-data', 'code-review', 'artistry', 'writing'],
    'Anthropic 主力长程编程与知识工作旗舰（默认 medium，自适应思考常开）；Claude Code、Antigravity 付费版与 Copilot GA 均支持。',
    'Flagship for long-running agentic coding and knowledge work (default medium, adaptive thinking always on). Available on Claude Code, paid Antigravity and Copilot GA.'),
  claude('claude-sonnet-5-5', 'sonnet-5-5', 'Sonnet 5.5', 1_000_000, fiveEffort,
    ['claude-subscription', 'google-antigravity', 'github-copilot'], ['frontend-engineering', 'debugging', 'writing', 'verification-automation', 'visual-engineering'],
    '速度与能力兼顾的日常编程主力（默认 high，max 档终端分 65.2%）；Claude Code、Antigravity 付费版与 Copilot GA 均支持。',
    'Balanced speed and intelligence for everyday coding (default high; 65.2% Terminal-Bench 4.1 at max). Available on Claude Code, paid Antigravity and Copilot GA.'),
  claude('claude-haiku-5-5', 'haiku-5-5', 'Haiku 5.5', 1_000_000, fiveEffort,
    ['claude-subscription', 'github-copilot'], ['quick', 'scout', 'verification-automation', 'writing'],
    '1M 窗口超快轻量主力（默认 medium），适合高频分类、只读搜寻与子代理任务；Claude Code 与 Copilot GA 可用。',
    'Fast 1M-context lightweight model for classification, scouting and subagents (default medium). Available on Claude Code and Copilot GA.'),
  claude('claude-opus-4-8', 'opus-4-8', 'Opus 4.8', 1_000_000, fiveEffort,
    ['claude-subscription', 'github-copilot'], ['deep', 'backend-data', 'code-review'],
    '旧代在役 Opus 型号（不早于 2027-05 退役），Claude 与 GitHub Copilot GA 仍可用；新任务推荐 Opus 5.5。',
    'Active legacy Opus (retirement not sooner than May 2027) available on Claude and Copilot GA; prefer Opus 5.5 for new work.'),
  claude('claude-sonnet-5', 'sonnet-5', 'Sonnet 5', 1_000_000, fiveEffort,
    ['claude-subscription', 'github-copilot'], ['frontend-engineering', 'debugging', 'writing'],
    '上一代 1M 上下文 Sonnet，Claude 与 GitHub Copilot GA 仍在役。',
    'Previous 1M-context Sonnet still active on Claude and GitHub Copilot GA.'),
  claude('claude-opus-4-6', 'opus-4-6', 'Opus 4.6', 1_000_000, ['low', 'medium', 'high', 'max'],
    ['claude-subscription'], ['deep', 'backend-data', 'code-review'],
    '仍在役的 4.6 代 Opus（支持 1M 上下文），部分 Claude Code 订阅与云端配置仍在使用。',
    'Active Opus 4.6 (1M context) still served on Claude subscriptions and cloud gateways.'),
  claude('claude-sonnet-4-6', 'sonnet-4-6', 'Sonnet 4.6', 1_000_000, ['low', 'medium', 'high', 'max'],
    ['claude-subscription', 'github-copilot'], ['frontend-engineering', 'debugging', 'writing'],
    '仍在役的 4.6 代 Sonnet，GitHub Copilot GA 与部分云托管 Claude Code 仍在供应。',
    'Active Sonnet 4.6 still served on GitHub Copilot GA and managed Claude Code deployments.'),
  claude('claude-opus-4-5', 'opus-4-5', 'Opus 4.5', 200_000, medium,
    ['claude-subscription'], ['deep', 'code-review'],
    '200K 上下文早期 Opus 型号（官方已于 2026-11-23 宣布弃用，计划 2027-01-22 退役）；新项目建议升级 Opus 5.5。',
    'Earlier Opus (200K context; deprecated 2026-11-23, scheduled retirement 2027-01-22); prefer Opus 5.5 for new projects.',
    ['claude-opus-4-5-20251101']),
  claude('claude-haiku-4-5', 'haiku-4-5', 'Haiku 4.5', 200_000, [],
    ['claude-subscription', 'github-copilot'], ['quick', 'scout'],
    '200K 上下文轻量旧代 Haiku，无命名 effort 参数；Claude 订阅与 GitHub Copilot GA 仍在役。',
    'Active 200K-context legacy Haiku without named effort levels; still available on Claude and GitHub Copilot GA.'),
];

// --- xAI Grok (SuperGrok / GitHub Copilot / sub2api) ---
const grokProviders = ['xai', 'grok', 'github-copilot', 'copilot', 'aisub2api', 'sub2api'] as const;
const groks: AtlasModel[] = [
  {
    id: 'grok-4.7', label: 'Grok 4.7', family: 'Grok', stage: 'stable',
    tasks: modelTasks('grok-4.7', ['debugging', 'code-review', 'writing', 'visual-engineering']),
    image: true, context: 500_000, efforts: fourEffort,
    subscriptions: ['github-copilot'], aliases: ['grok-4-7'],
    source: 'https://docs.x.ai/docs/models', updated: checked,
    routes: routes(grokProviders, 'grok-4.7'), measurements: measurements('grok-4.7'),
    notes: {
      zh: 'xAI 最新主力多模态型号（500K 上下文），SuperGrok、GitHub Copilot GA 与 sub2api 渠道可用。',
      en: 'Latest xAI multimodal flagship (500K context); available via SuperGrok, GitHub Copilot GA and subscription gateways.',
    },
  },
  {
    id: 'grok-4.6', label: 'Grok 4.6', family: 'Grok', stage: 'stable',
    tasks: ['debugging', 'writing', 'visual-engineering'],
    image: true, context: 500_000, efforts: fourEffort,
    subscriptions: ['github-copilot'], aliases: ['grok-4-6'],
    source: 'https://docs.x.ai/docs/models', updated: checked,
    routes: routes(grokProviders, 'grok-4.6'), measurements: measurements('grok-4.6'),
    notes: {
      zh: 'xAI 上一代 500K 多模态型号，GitHub Copilot GA 与 SuperGrok 仍在役（本库暂无 AA v5.0.2 分数）。',
      en: 'Previous 500K multimodal Grok still active on GitHub Copilot GA and SuperGrok (no AA v5.0.2 score).',
    },
  },
  {
    id: 'grok-4.5', label: 'Grok 4.5', family: 'Grok', stage: 'stable',
    tasks: ['debugging', 'writing', 'visual-engineering'],
    image: true, context: 500_000, efforts: medium,
    subscriptions: ['github-copilot'], aliases: ['grok-4-5'],
    source: 'https://docs.x.ai/docs/models', updated: checked,
    routes: routes(grokProviders, 'grok-4.5'), measurements: measurements('grok-4.5'),
    notes: {
      zh: 'xAI 500K 多模态型号，GitHub Copilot GA 与 sub2api 常见在役型号。',
      en: 'Active 500K multimodal Grok model available on GitHub Copilot GA and subscription proxies.',
    },
  },
];

// --- Microsoft MAI Code (GitHub Copilot) ---
const copilotOnlyProviders = ['github-copilot', 'copilot', 'aisub2api', 'sub2api'] as const;
const maiModels: AtlasModel[] = [
  {
    id: 'mai-code-2', label: 'MAI Code 2', family: 'MAI', stage: 'documented',
    tasks: [...coreCoding], image: true, context: 1_050_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['github-copilot'],
    source: 'https://docs.github.com/en/copilot/reference/ai-models/supported-models', updated: checked,
    routes: routes(copilotOnlyProviders, 'mai-code-2'), measurements: measurements('mai-code-2'),
    notes: {
      zh: '微软自研编程模型，GitHub Copilot GA 专属供应；Copilot 未暴露独立推理档位参数。',
      en: 'Microsoft coding model generally available in GitHub Copilot; Copilot does not document independent effort levels.',
    },
  },
  {
    id: 'mai-code-2-flash', label: 'MAI Code 2 Flash', family: 'MAI', stage: 'documented',
    tasks: [...routine], image: true, context: 1_050_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['github-copilot'],
    source: 'https://docs.github.com/en/copilot/reference/ai-models/supported-models', updated: checked,
    routes: routes(copilotOnlyProviders, 'mai-code-2-flash'), measurements: measurements('mai-code-2-flash'),
    notes: {
      zh: '微软自研快速编程型号，GitHub Copilot GA 供应。',
      en: 'Fast Microsoft coding variant generally available in GitHub Copilot.',
    },
  },
  {
    id: 'mai-code-1.1-flash', label: 'MAI-Code-1.1-Flash', family: 'MAI', stage: 'documented',
    tasks: [...routine], image: true, context: 256_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['github-copilot'],
    source: 'https://docs.github.com/en/copilot/reference/ai-models/supported-models', updated: checked,
    routes: routes(copilotOnlyProviders, 'mai-code-1.1-flash'), measurements: measurements('mai-code-1.1-flash'),
    notes: {
      zh: '上一代微软 Copilot 快速编程型号（256K 窗口），仍在 Copilot GA 供应。',
      en: 'Earlier Microsoft Copilot fast coding model (256K context), still GA on GitHub Copilot.',
    },
  },
];

// --- Domestic Coding Plans / Token Plans (GLM, Kimi, MiniMax, Qwen, DeepSeek, Doubao) ---
const glmProviders = ['glm-coding', 'zhipu', 'zai', 'bailian', 'volcengine', 'ark-coding', 'aisub2api', 'sub2api'] as const;
const kimiProviders = ['kimi-code', 'kimi-coding', 'moonshot', 'bailian', 'volcengine', 'ark-coding', 'aisub2api', 'sub2api'] as const;
const kimiCopilotProviders = [...kimiProviders, 'github-copilot', 'copilot'] as const;
const minimaxProviders = ['minimax-coding', 'minimax', 'bailian', 'aisub2api', 'sub2api'] as const;
const qwenProviders = ['qwen-coding', 'bailian', 'dashscope', 'qwen', 'aisub2api', 'sub2api'] as const;
const deepseekProviders = ['deepseek', 'volcengine', 'ark-coding', 'bailian', 'aisub2api', 'sub2api'] as const;
const doubaoProviders = ['volcengine', 'ark-coding', 'doubao', 'aisub2api', 'sub2api'] as const;

const cnModels: AtlasModel[] = [
  // Zhipu GLM
  {
    id: 'glm-5.3', label: 'GLM-5.3', family: 'GLM', stage: 'stable',
    tasks: modelTasks('glm-5.3', ['backend-data', 'debugging', 'code-review', 'deep']),
    image: false, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://docs.bigmodel.cn/cn/coding-plan/overview', updated: checked,
    routes: routes(glmProviders, 'glm-5.3'), measurements: measurements('glm-5.3'),
    notes: {
      zh: '智谱 Coding Plan 旗舰推理编码模型（1M 上下文，仅文本输入，不支持看图）；需要看图请用 GLM-5.3-Flash。',
      en: 'Zhipu Coding Plan flagship reasoning model (1M context, text-only). Use GLM-5.3-Flash for image inputs.',
    },
  },
  {
    id: 'glm-5.3-flash', label: 'GLM-5.3-Flash', family: 'GLM', stage: 'stable',
    tasks: modelTasks('glm-5.3-flash', ['quick', 'scout', 'visual-engineering', 'frontend-engineering']),
    image: true, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://docs.bigmodel.cn/cn/coding-plan/overview', updated: checked,
    routes: routes(glmProviders, 'glm-5.3-flash'), measurements: measurements('glm-5.3-flash'),
    notes: {
      zh: '智谱 Coding Plan 多模态高速型号（1M 上下文，支持文本与图像输入），适合前端、视觉理解与轻量高频任务。',
      en: 'Multimodal fast Zhipu Coding Plan model (1M context, text + image) for frontend, visual analysis and high-volume tasks.',
    },
  },
  {
    id: 'glm-5.2', label: 'GLM-5.2', family: 'GLM', stage: 'documented',
    tasks: [...coreCoding], image: null, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['glm-5.2[1m]'],
    source: 'https://docs.bigmodel.cn/cn/coding-plan/overview', updated: checked,
    routes: routes(glmProviders, 'glm-5.2'), measurements: measurements('glm-5.2'),
    notes: {
      zh: '智谱 Coding Plan 与阿里云百炼聚合套餐在役型号（支持 1M 上下文）；本库暂无 AA v5.0.2 分数。',
      en: 'Active model on Zhipu Coding Plan and Alibaba Bailian Token Plan (1M context); no AA v5.0.2 score bundled.',
    },
  },
  {
    id: 'glm-5', label: 'GLM-5', family: 'GLM', stage: 'documented',
    tasks: [...coreCoding], image: null, context: 200_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['glm-5-turbo'],
    source: 'https://docs.bigmodel.cn/cn/coding-plan/overview', updated: checked,
    routes: routes(glmProviders, 'glm-5'), measurements: measurements('glm-5'),
    notes: {
      zh: '智谱 Coding Plan 与云厂商聚合套餐常见基础在役型号（含 glm-5-turbo 别名）。',
      en: 'Widely served GLM-5 base model across Zhipu Coding Plan and cloud Coding Plans (includes glm-5-turbo alias).',
    },
  },
  {
    id: 'glm-4.7', label: 'GLM-4.7', family: 'GLM', stage: 'documented',
    tasks: ['debugging', 'backend-data', 'writing'], image: null, context: 200_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://docs.bigmodel.cn/cn/coding-plan/overview', updated: checked,
    routes: routes(glmProviders, 'glm-4.7'), measurements: measurements('glm-4.7'),
    notes: {
      zh: '上一代兼容型号，智谱与阿里云百炼等 Coding Plan 仍在供应。',
      en: 'Previous-generation compatibility model still served on Zhipu and Bailian Coding Plans.',
    },
  },

  // Moonshot Kimi
  {
    id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', family: 'Kimi', stage: 'stable',
    tasks: modelTasks('kimi-k3.1-pro', ['deep', 'backend-data', 'debugging', 'verification-automation', 'visual-engineering']),
    image: true, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['kimi-k3.1-pro-highspeed'],
    source: 'https://platform.moonshot.cn/docs/overview', updated: checked,
    routes: routes(kimiProviders, 'kimi-k3.1-pro'), measurements: measurements('kimi-k3.1-pro'),
    notes: {
      zh: '月之暗面 Kimi Coding Plan 最新旗舰（1M 多模态上下文），AA Terminal-Bench 4.1 达 68.2%，长代码库连续推理能力突出。',
      en: 'Moonshot Kimi Coding Plan flagship (1M multimodal context) with 68.2% on Terminal-Bench 4.1.',
    },
  },
  {
    id: 'kimi-k3', label: 'Kimi K3', family: 'Kimi', stage: 'documented',
    tasks: ['deep', 'backend-data', 'debugging', 'visual-engineering'],
    image: true, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['github-copilot', 'cn-coding-plan'], aliases: ['kimi-k3-256k'],
    source: 'https://platform.moonshot.cn/docs/overview', updated: checked,
    routes: routes(kimiCopilotProviders, 'kimi-k3'), measurements: measurements('kimi-k3'),
    notes: {
      zh: 'GitHub Copilot GA 与国产多平台 Coding Plan 在役型号（1M 多模态；AA 已由 K3.1 Pro 接替，本库无 v5.0.2 分数）。',
      en: 'Active on GitHub Copilot GA and domestic Coding Plans (1M multimodal; superseded on AA v5.0.2 by K3.1 Pro).',
    },
  },
  {
    id: 'kimi-k2.5', label: 'Kimi K2.5', family: 'Kimi', stage: 'documented',
    tasks: ['debugging', 'writing', 'visual-engineering', 'quick'],
    image: true, context: 262_144, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://platform.moonshot.cn/docs/overview', updated: checked,
    routes: routes(kimiProviders, 'kimi-k2.5'), measurements: measurements('kimi-k2.5'),
    notes: {
      zh: '256K 多模态经典在役型号，广泛包含在阿里云百炼、火山方舟等标准 Coding Plan 套餐中。',
      en: '256K multimodal model widely included in standard Bailian, Volcengine and Kimi Coding Plans.',
    },
  },

  // MiniMax
  {
    id: 'MiniMax-M3', label: 'MiniMax M3', family: 'MiniMax', stage: 'stable',
    tasks: modelTasks('MiniMax-M3', ['quick', 'scout', 'visual-engineering', 'writing']),
    image: true, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['minimax-m3'],
    source: 'https://platform.minimaxi.com/document/CodingPlan', updated: checked,
    routes: routes(minimaxProviders, 'MiniMax-M3'), measurements: measurements('MiniMax-M3'),
    notes: {
      zh: 'MiniMax Coding/Token Plan 1M 多模态主力型号，吞吐快、成本低；终端 Agent 基准分偏低，更适合轻量编写与多模态任务。',
      en: 'MiniMax Coding/Token Plan 1M multimodal model with fast output; lower terminal benchmark, better suited to routine/multimodal tasks.',
    },
  },
  {
    id: 'MiniMax-M3.1-Flash-Preview', label: 'MiniMax M3.1 Flash', family: 'MiniMax', stage: 'preview',
    tasks: [...routine], image: true, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['MiniMax-M3.1-Flash', 'minimax-m3.1-flash', 'minimax-m3.1-flash-preview'],
    source: 'https://platform.minimaxi.com/document/CodingPlan', updated: checked,
    routes: routes(minimaxProviders, 'MiniMax-M3.1-Flash-Preview'), measurements: measurements('MiniMax-M3.1-Flash-Preview'),
    notes: {
      zh: 'MiniMax Coding Plan 新一代 1M 上下文多模态预览型号，支持可调思考深度（本库暂无 AA v5.0.2 分数）。',
      en: 'Next-generation MiniMax Coding Plan 1M multimodal preview model (no AA v5.0.2 score bundled yet).',
    },
  },
  {
    id: 'MiniMax-M2.7', label: 'MiniMax M2.7', family: 'MiniMax', stage: 'documented',
    tasks: [...routineText, 'debugging'], image: null, context: 204_800, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['MiniMax-M2.7-highspeed', 'minimax-m2.7'],
    source: 'https://platform.minimaxi.com/document/CodingPlan', updated: checked,
    routes: routes(minimaxProviders, 'MiniMax-M2.7'), measurements: measurements('MiniMax-M2.7'),
    notes: {
      zh: 'MiniMax Coding Plan 在役主力（含 highspeed 极速版，204.8K 上下文）。',
      en: 'Active MiniMax Coding Plan model (including highspeed tier, 204.8K context).',
    },
  },
  {
    id: 'MiniMax-M2.5', label: 'MiniMax M2.5', family: 'MiniMax', stage: 'documented',
    tasks: [...routineText], image: null, context: 204_800, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['MiniMax-M2.5-highspeed', 'minimax-m2.5'],
    source: 'https://platform.minimaxi.com/document/CodingPlan', updated: checked,
    routes: routes(minimaxProviders, 'MiniMax-M2.5'), measurements: measurements('MiniMax-M2.5'),
    notes: {
      zh: '广泛兼容 MiniMax 官方与阿里云百炼等 Coding Plan 的经典高性价比型号（含 highspeed 版）。',
      en: 'Widely available MiniMax model across MiniMax and Bailian Coding Plans (includes highspeed variant).',
    },
  },

  // Alibaba Qwen
  {
    id: 'qwen4-max', label: 'Qwen4 Max', family: 'Qwen', stage: 'stable',
    tasks: modelTasks('qwen4-max', ['deep', 'backend-data', 'debugging', 'visual-engineering', 'writing']),
    image: true, context: 984_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://help.aliyun.com/zh/model-studio/coding-plan', updated: checked,
    routes: routes(qwenProviders, 'qwen4-max'), measurements: measurements('qwen4-max'),
    notes: {
      zh: '阿里云百炼通义千问旗舰（984K 多模态窗口），AA 综合指数 43、Terminal-Bench 4.1 达 47.5%。',
      en: 'Alibaba Bailian Qwen flagship (984K multimodal context) with AA Index 43 and 47.5% on Terminal-Bench 4.1.',
    },
  },
  {
    id: 'qwen3.8-max', label: 'Qwen3.8 Max', family: 'Qwen', stage: 'documented',
    tasks: [...coreCoding, 'writing'], image: null, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['qwen3.8-max-0902'],
    source: 'https://help.aliyun.com/zh/model-studio/coding-plan', updated: checked,
    routes: routes(qwenProviders, 'qwen3.8-max'), measurements: measurements('qwen3.8-max'),
    notes: {
      zh: '阿里云百炼 Token Plan / Coding Plan 在役 1M 旗舰型号（本库暂无 AA v5.0.2 分数）。',
      en: 'Active 1M-context model on Alibaba Bailian Token/Coding Plan (no AA v5.0.2 score bundled).',
    },
  },
  {
    id: 'qwen3.7-plus', label: 'Qwen3.7 Plus', family: 'Qwen', stage: 'documented',
    tasks: [...routine, 'debugging'], image: true, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://help.aliyun.com/zh/model-studio/coding-plan', updated: checked,
    routes: routes(qwenProviders, 'qwen3.7-plus'), measurements: measurements('qwen3.7-plus'),
    notes: {
      zh: '阿里云百炼 Coding Plan 日常主力多模态型号（1M 上下文，支持图片理解）。',
      en: 'Everyday multimodal model on Alibaba Bailian Coding Plan (1M context with image input).',
    },
  },
  {
    id: 'qwen3-coder-plus', label: 'Qwen3 Coder Plus', family: 'Qwen', stage: 'documented',
    tasks: ['debugging', 'backend-data', 'verification-automation', 'quick'], image: false, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['qwen3-coder-next'],
    source: 'https://help.aliyun.com/zh/model-studio/coding-plan', updated: checked,
    routes: routes(qwenProviders, 'qwen3-coder-plus'), measurements: measurements('qwen3-coder-plus'),
    notes: {
      zh: '通义代码专用型号（纯文本 1M 窗口），在百炼 Coding Plan 与 Qwen Code 订阅渠道广泛可用。',
      en: 'Dedicated Qwen coding model (text-only 1M context) widely available in Bailian Coding Plan and Qwen Code.',
    },
  },

  // DeepSeek
  {
    id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', family: 'DeepSeek', stage: 'stable',
    tasks: modelTasks('deepseek-v4.1-flash', ['debugging', 'quick', 'scout', 'verification-automation', 'visual-engineering']),
    image: true, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['deepseek-flash', 'DeepSeek-V4.1-Flash-1017'],
    source: 'https://api-docs.deepseek.com/', updated: checked,
    routes: routes(deepseekProviders, 'deepseek-v4.1-flash'), measurements: measurements('deepseek-v4.1-flash'),
    notes: {
      zh: 'DeepSeek 1M 上下文多模态高速主力（官方别名 deepseek-flash），火山方舟与百炼升级套餐亦供应，AA 性价比突出。',
      en: 'DeepSeek 1M multimodal fast model (official alias deepseek-flash), also served in Volcengine/Bailian Coding Plans.',
    },
  },
  {
    id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', family: 'DeepSeek', stage: 'stable',
    tasks: modelTasks('deepseek-v4-pro', ['backend-data', 'code-review', 'writing']),
    image: false, context: 1_000_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['deepseek-v4', 'DeepSeek-V4-Pro-0813'],
    source: 'https://api-docs.deepseek.com/', updated: checked,
    routes: routes(deepseekProviders, 'deepseek-v4-pro'), measurements: measurements('deepseek-v4-pro'),
    notes: {
      zh: 'DeepSeek V4 Pro 全尺寸推理模型（1M 上下文，仅文本输入），在 DeepSeek 平台与火山方舟/百炼套餐供应。',
      en: 'Full-size DeepSeek V4 Pro reasoning model (1M context, text-only) served on DeepSeek and domestic Coding Plans.',
    },
  },
  {
    id: 'deepseek-chat', label: 'DeepSeek Chat', family: 'DeepSeek', stage: 'documented',
    tasks: ['quick', 'scout', 'writing', 'unspecified'], image: false, context: null, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://api-docs.deepseek.com/', updated: checked,
    routes: routes(deepseekProviders, 'deepseek-chat'), measurements: measurements('deepseek-chat'),
    notes: {
      zh: 'DeepSeek 官方向后兼容标准对话端点别名；实际后端版本与窗口以当前服务声明为准。',
      en: 'Official DeepSeek backward-compatible chat endpoint alias; underlying snapshot and context follow live service.',
    },
  },
  {
    id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', family: 'DeepSeek', stage: 'documented',
    tasks: ['deep', 'backend-data', 'debugging', 'code-review', 'ultrabrain'], image: false, context: null, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'],
    source: 'https://api-docs.deepseek.com/', updated: checked,
    routes: routes(deepseekProviders, 'deepseek-reasoner'), measurements: measurements('deepseek-reasoner'),
    notes: {
      zh: 'DeepSeek 官方向后兼容深度推理端点别名；实际后端版本与窗口以当前服务声明为准。',
      en: 'Official DeepSeek backward-compatible reasoning endpoint alias; underlying snapshot and context follow live service.',
    },
  },

  // ByteDance Volcengine Doubao
  {
    id: 'doubao-seed-code', label: 'Doubao Seed Code', family: 'Doubao', stage: 'documented',
    tasks: ['frontend-engineering', 'visual-engineering', 'debugging', 'quick'],
    image: true, context: 256_000, efforts: [], effortStatus: 'unverified',
    subscriptions: ['cn-coding-plan'], aliases: ['doubao-seed-2.0-code'],
    source: 'https://www.volcengine.com/docs/82379', updated: checked,
    routes: routes(doubaoProviders, 'doubao-seed-code'), measurements: measurements('doubao-seed-code'),
    notes: {
      zh: '火山方舟 Coding Plan 自研编程模型（256K 上下文，支持图像/UI 图转代码，含 2.0 别名）；本库暂无 AA v5.0.2 分数。',
      en: 'Volcengine Coding Plan coding model (256K context, image/UI-to-code support; includes 2.0 alias). No AA v5.0.2 score bundled.',
    },
  },
];

export const ATLAS_MODELS: readonly AtlasModel[] = Object.freeze([
  ...geminis,
  ...gpts,
  ...claudes,
  ...groks,
  ...maiModels,
  ...cnModels,
]);

const pairKey = (provider: string, model: string) => JSON.stringify([provider, model]);
const byRoute = new Map<string, AtlasModel>();
const byModel = new Map<string, AtlasModel>();

for (const model of ATLAS_MODELS) {
  byModel.set(model.id, model);
  for (const alias of model.aliases ?? []) {
    if (!byModel.has(alias)) byModel.set(alias, model);
  }
  for (const r of model.routes) {
    byRoute.set(pairKey(r.provider, r.model), model);
    for (const alias of model.aliases ?? []) {
      const k = pairKey(r.provider, alias);
      if (!byRoute.has(k)) byRoute.set(k, model);
    }
  }
}

/** Exact canonical ID or documented exact alias lookup (never substring or prefix). */
export const atlasForModel = (model: string): AtlasModel | undefined => byModel.get(model);

/** Strict pre-mapped (provider, model) lookup only. */
export const atlasForMappedRoute = (provider: string, model: string): AtlasModel | undefined =>
  byRoute.get(pairKey(provider, model));

/**
 * Resolves documented product specifications for a route:
 * checks explicit (provider, model) mapping first, then falls back to an exact canonical
 * model ID / documented alias match so custom subscription proxies (e.g. aisub2api, sub2api,
 * custom Coding Plan providers) share public model specs without granting authorization.
 */
export const atlasForRoute = (provider: string, model: string): AtlasModel | undefined =>
  byRoute.get(pairKey(provider, model)) ?? byModel.get(model);
