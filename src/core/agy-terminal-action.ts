type Dict = Record<string, unknown>;
const object = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const commandKeys = ['CommandLine', 'command', 'cmd', 'script'];
const cwdKeys = ['Cwd', 'cwd', 'DirectoryPath', 'WorkingDirectory', 'workingDirectory', 'workdir'];
const argvKeys = ['argv', 'args', 'Args'];
const envKeyRe = /^(?:env|environment)$/i;
const dangerousMetadataKeyRe =
  /(?:shell$|sandbox|unsandboxed|writable_?roots?|additional_?roots?|escalat(?:e|ed|ion)|privileged|^(?:executable|interpreter|run_?as(?:_?user)?|sudo|chroot|uid|gid|user)$)/i;
const overrideKeys = [...commandKeys, ...cwdKeys, 'env', 'environment', 'argv', 'Args', 'shell'];
const metadata: Record<string, (v: unknown) => boolean> = {
  SafeToAutoRun: v => typeof v === 'boolean',
  // Native run_command examples include Blocking (wait behavior) and
  // explanation (display text). Neither is authority; never forward the text.
  Blocking: v => typeof v === 'boolean',
  explanation: v => typeof v === 'string' && v.length <= 1024,
  WaitMsBeforeAsync: v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
  toolSummary: v => typeof v === 'string' && v.length <= 1024,
  Description: v => typeof v === 'string' && v.length <= 1024,
};

export interface TerminalActionOptions {
  allowArgv?: boolean;
  strictMetadata?: boolean;
}

export function hasTerminalOverrides(call: Dict): boolean {
  return Object.keys(call).some(key => overrideKeys.includes(key) || dangerousMetadataKeyRe.test(key));
}

export function terminalFrame(call: Dict): boolean {
  return call.name === 'run_command' || /^Run run_command\??$/.test(String(call.title)) ||
    [call.args, call.rawInput].some(v => object(v) && commandKeys.some(k => Object.hasOwn(v, k)));
}

export function terminalAction(
  call: Dict,
  options: boolean | TerminalActionOptions = false,
): {command: string; directory: string} | undefined {
  const allowArgv = typeof options === 'boolean' ? options : (options.allowArgv ?? false);
  const strictMetadata = typeof options === 'boolean' ? true : (options.strictMetadata ?? true);
  let action: {command: string; directory: string} | undefined;
  for (const source of [call.rawInput, call.args]) {
    if (source === undefined) continue;
    if (!object(source)) return;
    const commands = new Set<string>(), dirs = new Set<string>();
    for (const [key, value] of Object.entries(source)) {
      // The delegated command extractor validates and includes argv in its full risk text.
      if (allowArgv && argvKeys.includes(key) && commandKeys.some(k => Object.hasOwn(source, k))) continue;
      const dest = commandKeys.includes(key) ? commands : cwdKeys.includes(key) ? dirs : undefined;
      if (!dest) {
        if (strictMetadata) {
          if (!Object.hasOwn(metadata, key) || !metadata[key]!(value)) return;
          continue;
        }
        if (argvKeys.includes(key) || dangerousMetadataKeyRe.test(key)) return;
        if (envKeyRe.test(key) && value !== undefined && !object(value)) return;
        continue;
      }
      if (typeof value !== 'string' || !value.trim()) return;
      dest.add(value);
    }
    if (!commands.size && !dirs.size) continue;
    if (commands.size !== 1 || dirs.size > 1) return;
    const command = [...commands][0]!, directory = [...dirs][0] ?? '.';
    if (action && (action.command !== command || action.directory !== directory)) return;
    action = {command, directory};
  }
  return action;
}
