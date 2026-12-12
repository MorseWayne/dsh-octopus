// Operations are requirements on a turn. They never select a broader write or approval policy.
export const operationParameters = {
  requiresShell: { type: 'boolean', description: 'Shell execution is essential. Commands remain subject to the turn policy.' },
  requiresDirectoryListing: { type: 'boolean', description: 'The child must enumerate workspace paths. Omit when the brief supplies the file paths.' },
  requiresWorkspaceSearch: { type: 'boolean', description: 'The child must search across workspace files. Omit when supplied files or excerpts suffice.' },
} as const;

export type WorkspaceRequirement = keyof typeof operationParameters;
export type WorkspaceRequirements = Partial<Record<WorkspaceRequirement, boolean | undefined>>;
export type WorkspaceOperations = {
  readOnly: readonly WorkspaceRequirement[];
  writable: readonly WorkspaceRequirement[];
};

/** Presence only. The original payload stays at the submitting entry point. */
export interface TurnInputRequirements {
  requiresImageAttachment?: boolean;
  requiresAdditionalReadRoots?: boolean;
}

export function turnInputRequirements(images?: readonly unknown[], readPaths?: readonly string[]): TurnInputRequirements {
  return {
    ...(images?.length && { requiresImageAttachment: true }),
    ...(readPaths?.length && { requiresAdditionalReadRoots: true }),
  };
}

/** A model's input modalities do not establish either executor binding. */
export interface TurnInputCapabilities {
  readonly supportsImageAttachments?: boolean;
  readonly supportsAdditionalReadRoots?: boolean;
}

export const dshTurnInputs = {
  subagent: { label: 'DSH subagent', supportsImageAttachments: false, supportsAdditionalReadRoots: false },
  team: { label: 'Native Team', supportsImageAttachments: false, supportsAdditionalReadRoots: false },
} as const;

export function unsupportedTurnInputs(label: string, capabilities: TurnInputCapabilities | undefined, needs?: TurnInputRequirements) {
  const missing = [];
  if (needs?.requiresAdditionalReadRoots && !capabilities?.supportsAdditionalReadRoots)
    missing.push('additional read paths (readPaths)');
  if (needs?.requiresImageAttachment && !capabilities?.supportsImageAttachments)
    missing.push('image attachments (imagePaths)');
  if (missing.length) {
    const omit = missing.length > 1 ? 'both inputs' : needs?.requiresAdditionalReadRoots ? 'external read paths' : 'attachments';
    return `${label} does not support ${missing.join(' or ')}. Select a compatible local executor or omit ${omit}.`;
  }
}

export const shellWorkspaceOperations = ['requiresShell', 'requiresDirectoryListing', 'requiresWorkspaceSearch'] as const;

export function requiredOperations(req?: WorkspaceRequirements) {
  return shellWorkspaceOperations.filter(key => req?.[key] === true);
}

export function workspaceRequirements(req: WorkspaceRequirements): WorkspaceRequirements {
  return Object.fromEntries(requiredOperations(req).map(key => [key, true]));
}

export function availableOperations(agent: string, operations: WorkspaceOperations | undefined, readOnly: boolean, fileOnly: boolean): readonly WorkspaceRequirement[] {
  // AGY's verified listing/search alternatives in these manifests use the terminal.
  if (agent === 'agy' && fileOnly) return [];
  return operations?.[readOnly ? 'readOnly' : 'writable'] ?? [];
}

export function unavailableOperations(
  agent: string, operations: WorkspaceOperations | undefined, readOnly: boolean, fileOnly: boolean,
  requirements?: WorkspaceRequirements,
): string | undefined {
  const available = availableOperations(agent, operations, readOnly, fileOnly);
  const missing = requiredOperations(requirements).filter(key => !available.includes(key));
  if (!missing.length) return;
  return `${agent} has no verified path for ${missing.join(', ')} in this ${readOnly ? 'read-only' : 'writable'} turn. Supply known workspace file paths or excerpts if sufficient, or select an executor supporting the required operation.`;
}

export const agyDispatchGuidance = 'For read-only AGY, confined runs support read-only terminal listing and search; supply known workspace file paths when running file-only, pass external reference files/dirs in read_paths (readPaths), and screenshots in image_paths (imagePaths). Declare required shell, directory listing or workspace search in constraints.';

export function agyReadOnlyGuidance(
  cwd: string,
  shellAccess: boolean,
  bridge?: { toolNames: readonly string[]; lazyToolNames: readonly string[] },
  extraRead?: { explicitPaths?: readonly string[]; hasSkillRoots?: boolean },
): string {
  const alternatives = [
    ['mnemon_document_search', 'search project documents'],
    ['mnemon_recall', 'look up prior project decisions'],
    ['read_image', 'inspect a known image'],
    ['web_fetch', 'read a known URL'],
    ['skill', 'load a named skill'],
  ] as const;
  const available = alternatives.flatMap(([name, purpose]) => {
    if (bridge?.toolNames.includes(name)) return [`${name} to ${purpose}`];
    if (bridge?.lazyToolNames.includes(name)) return [`${name} via dsh_discover_tools/dsh_call_tool to ${purpose}`];
    return [];
  });
  const explicitPaths = extraRead?.explicitPaths?.filter(Boolean) ?? [];
  return [
    `Use the native file reader exposed in this session (read_file with Path or view_file with AbsolutePath). Supply a concrete absolute path inside ${JSON.stringify(cwd)}.`,
    ...(explicitPaths.length ? [`Additional permitted read-only paths for this turn: ${explicitPaths.map(p => JSON.stringify(p)).join(', ')}.`] : []),
    ...(extraRead?.hasSkillRoots ? ['Installed DSH skill directories are also readable for referenced skill files.'] : []),
    shellAccess
      ? 'You may use the terminal for read-only workspace inspection (such as listing files, searching content, and git status/diff/log); filesystem writes are blocked by the OS read-only sandbox.'
      : 'General shell execution is unavailable. Use native listing or search only if the session exposes it.',
    ...(!bridge ? ['No DSH tools are attached to this turn.'] : []),
    ...(available.length ? ['Attached alternatives: ' + available.join(', ') + '.'] : []),
    'If discovery is unavailable or a file read is denied by policy, do not stop silently—report the blocked path or missing operation, ask the parent for paths or excerpts if needed, and deliver your findings from the materials you could inspect.',
  ].join(' ');
}
