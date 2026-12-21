import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { AssembledSection, AssembleContext, PromptPresentation } from '@deepseek-ai/dsh-system-prompt';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-working-directory';
import { COORDINATOR_IDENTITY_TEXT } from '../../core/coordinator.ts';
import { normalizePathCase, resolveRealPath } from '../sandbox/path-policy.ts';

export { COORDINATOR_IDENTITY_TEXT };

/** DSH harness identity section name owned by `@deepseek-ai/dsh-system-prompt`. */
export const HARNESS_IDENTITY_SECTION = 'harness:identity';

/** DSH developer checkout section and optional runtime-context name (`@deepseek-ai/dsh-harness-dev-context`). */
export const HARNESS_SOURCE_NAME = 'harness:source';

/** DSH Web GUI orientation section and optional runtime-context name (`@deepseek-ai/dsh-harness-dev-context`). */
export const WEB_SURFACE_NAME = 'app:web-surface';

/**
 * Verified ownership mapping for built-in DSH `tool:*` prompt sections, including
 * independently registered and multi-tool shared sections whose names differ from
 * individual tool names (verified against installed `@deepseek-ai/dsh-*` plugins).
 */
export const BUILTIN_TOOL_SECTION_OWNERS: Readonly<Record<string, readonly string[]>> = {
  'tool:bash': ['bash'],
  'tool:pwsh': ['pwsh'],
  'tool:read': ['read'],
  'tool:write': ['write'],
  'tool:edit': ['edit'],
  'tool:apply_patch': ['apply_patch'],
  'tool:glob': ['glob'],
  'tool:grep': ['grep'],
  'tool:jobs': ['job_output', 'job_list', 'job_kill'],
  'tool:pty': ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list'],
  'tool:pty-panel': ['user_terminal_list', 'user_terminal_read'],
  'tool:web_search': ['web_search'],
  'tool:web_fetch': ['web_fetch'],
  'tool:session-query': ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read'],
  'tool:goal': ['get_goal', 'create_goal', 'update_goal'],
  'tool:schedule': ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'],
  'tool:workflow': ['workflow'],
  'tool:ralph': ['ralph'],
  'tool:subagent': ['subagent', 'subagent_fork'],
  'tool:subagent:depth': ['subagent', 'subagent_fork'],
  'mcp-resource-servers': ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'],
  'team:policy': ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'],
  'computer-use:dsh-cua': ['cua', 'cua_run_code'],
};

const DSH_DEV_SUPPRESSIBLE_NAMES: ReadonlySet<string> = new Set([HARNESS_SOURCE_NAME, WEB_SURFACE_NAME]);

const HARNESS_SOURCE_CONTEXT_JSON_RE = /^Current DeepSeek Harness implementation checkout:\s*("(?:[^"\\]|\\.)*")\.?\s*$/u;
const HARNESS_SOURCE_CONTEXT_PLAIN_RE = /^Current DeepSeek Harness implementation checkout:\s*(.+?)\.?\s*$/u;
const HARNESS_SOURCE_LEGACY_SECTION_RE = /The DeepSeek Harness implementation checkout is at (.+?)\. The checkout location/u;

function resolveCanonicalOrLexical(target: string): string | null {
  if (!target || target.includes('\0')) return null;
  const resolved = path.resolve(target);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolveRealPath(resolved) ?? resolved;
  }
}

/**
 * Canonical/resolved path containment check (never naive string prefix matching,
 * so `/path/dsh-octopus` never falsely matches `/path/dsh`).
 */
export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  if (!candidatePath || !rootPath || candidatePath.includes('\0') || rootPath.includes('\0')) return false;
  const resolvedRoot = resolveCanonicalOrLexical(rootPath);
  const resolvedCandidate = resolveCanonicalOrLexical(candidatePath);
  if (!resolvedRoot || !resolvedCandidate) return false;
  const parsedRoot = path.parse(resolvedRoot).root;
  if (parsedRoot && normalizePathCase(resolvedRoot) === normalizePathCase(parsedRoot)) return false;
  const rel = path.relative(normalizePathCase(resolvedRoot), normalizePathCase(resolvedCandidate));
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/** Extract the DSH implementation checkout root carried by `harness:source` context or legacy section text. */
export function extractDshCheckoutRoot(presentation: PromptPresentation): string | undefined {
  for (const entry of presentation.contexts) {
    if (entry.name !== HARNESS_SOURCE_NAME) continue;
    const text = entry.text.trim();
    if (!text) continue;
    const jsonMatch = HARNESS_SOURCE_CONTEXT_JSON_RE.exec(text);
    if (jsonMatch?.[1]) {
      try {
        const parsed: unknown = JSON.parse(jsonMatch[1]);
        if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
      } catch {
        // Fall through to plain-text parsing below.
      }
    }
    const plainMatch = HARNESS_SOURCE_CONTEXT_PLAIN_RE.exec(text);
    if (plainMatch?.[1]) {
      const candidate = plainMatch[1].trim().replace(/^["']|["']$/g, '');
      if (candidate) return candidate;
    }
  }
  for (const section of presentation.sections) {
    if (section.name !== HARNESS_SOURCE_NAME || section.retire) continue;
    const legacyMatch = HARNESS_SOURCE_LEGACY_SECTION_RE.exec(section.text);
    if (legacyMatch?.[1]?.trim()) return legacyMatch[1].trim();
  }
  return undefined;
}

function mentionsToolName(text: string, toolName: string): boolean {
  const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?=$|[^A-Za-z0-9_])`).test(text);
}

function withdrawSection(section: AssembledSection): AssembledSection {
  return section.text === '' ? section : { ...section, text: '' };
}

function adjustGoalSectionForSubset(
  section: AssembledSection,
  visibleToolNames: ReadonlySet<string>,
): AssembledSection {
  const hasCreate = visibleToolNames.has('create_goal');
  const hasUpdate = visibleToolNames.has('update_goal');
  if (hasCreate && hasUpdate) return section;

  const text = section.text.trim();
  const createSentenceMatch = /^(create_goal\b[^.\n]*\.)(?:\s+([\s\S]+))?$/u.exec(text);

  if (hasCreate && !hasUpdate) {
    if (createSentenceMatch?.[1] && !mentionsToolName(createSentenceMatch[1], 'update_goal')) {
      return { ...section, text: createSentenceMatch[1] };
    }
    return mentionsToolName(text, 'update_goal') ? withdrawSection(section) : section;
  }

  if (!hasCreate && hasUpdate) {
    if (createSentenceMatch?.[2] && !mentionsToolName(createSentenceMatch[2], 'create_goal')) {
      return { ...section, text: createSentenceMatch[2].trim() };
    }
    return mentionsToolName(text, 'create_goal') ? withdrawSection(section) : section;
  }

  // Only get_goal is visible: retain only if text does not claim unavailable create_goal / update_goal.
  if (mentionsToolName(text, 'create_goal') || mentionsToolName(text, 'update_goal')) {
    return withdrawSection(section);
  }
  return section;
}

function governToolSection(
  section: AssembledSection,
  visibleToolNames: ReadonlySet<string>,
  visibleToolSections: ReadonlySet<string>,
): AssembledSection {
  // Never decorate empty or retired sections; preserve retirement records intact.
  if (section.retire || section.text.trim().length === 0) return section;

  const owners = Object.hasOwn(BUILTIN_TOOL_SECTION_OWNERS, section.name)
    ? BUILTIN_TOOL_SECTION_OWNERS[section.name]
    : undefined;

  if (owners) {
    const present = owners.filter(name => visibleToolNames.has(name));
    const missing = owners.filter(name => !visibleToolNames.has(name));

    if (present.length === 0) {
      return visibleToolSections.has(section.name) ? section : withdrawSection(section);
    }

    if (missing.length === 0) {
      // Keep `tool:web_search` aligned with actual `web_fetch` visibility in captured steps.
      if (
        section.name === 'tool:web_search' &&
        !visibleToolNames.has('web_fetch') &&
        mentionsToolName(section.text, 'web_fetch')
      ) {
        const adjusted = section.text.replace(
          /Follow up with web_fetch when you need the full content of a specific result/u,
          'Use the returned source snippets when available',
        );
        if (!mentionsToolName(adjusted, 'web_fetch')) {
          return { ...section, text: adjusted };
        }
      }
      return section;
    }

    // Shared section where only a subset of tools is visible: retain/adjust only if claims match available members.
    if (section.name === 'tool:goal') {
      return adjustGoalSectionForSubset(section, visibleToolNames);
    }
    if (missing.some(name => mentionsToolName(section.text, name))) {
      return withdrawSection(section);
    }
    return section;
  }

  return visibleToolSections.has(section.name) ? section : withdrawSection(section);
}

function toolSectionFilter(visibleTools: readonly ToolDefinition[]) {
  const visibleToolNames = new Set<string>();
  const visibleToolSections = new Set<string>();
  for (const tool of visibleTools) {
    visibleToolNames.add(tool.name);
    visibleToolSections.add(tool.guidance?.section ?? `tool:${tool.name}`);
    if (tool.origin?.guidance?.section) {
      visibleToolSections.add(tool.origin.guidance.section);
    }
  }

  return (section: AssembledSection) =>
    section.name.startsWith('tool:') || Object.hasOwn(BUILTIN_TOOL_SECTION_OWNERS, section.name)
      ? governToolSection(section, visibleToolNames, visibleToolSections) : section;
}

export interface CoordinatorGovernanceOptions {
  /** Visible tools for this assembly step (`toolStep.declarations` or `ctx.tools.getAll(scope)`). */
  readonly visibleTools: readonly ToolDefinition[];
  /** Local working directory of the session, or `undefined` when unavailable or on a remote exec host. */
  readonly cwd?: string | undefined;
  /** Optional explicit DSH checkout root override (defaults to extracting from `harness:source`). */
  readonly dshCheckoutRoot?: string | undefined;
}

/**
 * Pure governance transform for a live root Octopus Coordinator prompt presentation:
 * - Rewrites active non-empty `harness:identity` in place (preserving name, order, and metadata).
 * - Filters `tool:*` sections against visible tools and withdraws hidden active sections with `''`.
 * - Suppresses `harness:source` and `app:web-surface` sections (with `''`) and removes their optional
 *   context entries whenever `cwd` is outside the DSH implementation checkout.
 */
export function governCoordinatorPresentation(
  presentation: PromptPresentation,
  options: CoordinatorGovernanceOptions,
): PromptPresentation {
  const filterToolSection = toolSectionFilter(options.visibleTools);
  const checkoutRoot = options.dshCheckoutRoot ?? extractDshCheckoutRoot(presentation);
  const workingInDshCheckout = Boolean(options.cwd && checkoutRoot && isPathInsideRoot(options.cwd, checkoutRoot));

  const sections = presentation.sections.map(section => {
    if (section.retire || section.text.trim().length === 0) return section;

    if (section.name === HARNESS_IDENTITY_SECTION) {
      return { ...section, text: COORDINATOR_IDENTITY_TEXT };
    }

    if (!workingInDshCheckout && DSH_DEV_SUPPRESSIBLE_NAMES.has(section.name)) {
      return withdrawSection(section);
    }

    return filterToolSection(section);
  });

  const contexts = workingInDshCheckout
    ? presentation.contexts
    : presentation.contexts.filter(entry => !DSH_DEV_SUPPRESSIBLE_NAMES.has(entry.name));

  return {
    ...presentation,
    sections,
    contexts,
  };
}

export interface CoordinatorGovernanceGuard {
  isLiveRoot(ctx: Context, agent: Agent): boolean;
  coordinatorChildRoot(ctx: Context, agent: Agent): Agent | undefined;
  sessionMode(ctx: Context, agent: Agent): 'standard' | 'unavailable' | 'coordinator';
}

/**
 * Register the strictly scoped `system-prompt/assemble` governance waterfall inside the
 * coordinator preset's scope (never `{ global: true }`).
 */
export function installCoordinatorPromptGovernance(
  ctx: Context,
  guards: CoordinatorGovernanceGuard,
): () => void {
  return ctx.on('system-prompt/assemble', async (_assembly, context: AssembleContext, next) => {
    const agent = context.agent;
    if (!agent || context.scope !== agent || guards.sessionMode(ctx, agent) !== 'coordinator') return next();
    const root = guards.isLiveRoot(ctx, agent);
    if (!root && !guards.coordinatorChildRoot(ctx, agent)) return next();

    const presentation = await next();
    const visibleTools =
      context.toolStep !== undefined && context.toolStep.agent === context.scope
        ? context.toolStep.declarations
        : ctx.tools.getAll(context.scope);

    // DSH renders guidance from registrations even for tools hidden by the
    // selected registry. Keep the child's own identity, persona and contexts.
    if (!root) return { ...presentation, sections: presentation.sections.map(toolSectionFilter(visibleTools)) };

    const wd = ctx.get('workingDirectory');
    const isRemoteHost = wd?.host(agent.session) !== undefined;
    const cwd = isRemoteHost ? undefined : (wd?.get(agent.session) || agent.session.header.cwd);

    return governCoordinatorPresentation(presentation, {
      visibleTools,
      cwd,
    });
  });
}
