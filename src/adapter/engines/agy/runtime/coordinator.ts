import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { AccountProfileConfig } from '../../../../core/agy-types.ts'
import type { AcpConfigOption, SessionNewResult, SessionUpdatePayload } from '../../../acp/protocol.ts'
import { resolveManagedProfilePath } from '../acp/turn-outcome.ts'
import { UNIFIED_SESSION, UNIFIED_TOKEN } from './account-credentials.ts'
import { AGY_CLI_STORE, assertIndependentAccountHome } from './account-installation-id.ts'
import { accountCredentialLayout, MANAGED_ACCOUNT_SSH_SENTINEL } from './account-store.ts'
import { createPrivateProcessTemp, hasPrivateTmpMount, isSystemBwrapCommand, trustedBwrap } from './session-cleanup.ts'

export function coordinatorCommand(bin: string) {
  const name = 'octopus-coordinator-' + randomUUID()
  const command = [bin, '--settings', '{"toolPermission":"strict"}', 'acp', '--agent', name, '--include-default-customizations=false']
  return { name, command }
}

function contains(root: string, target: string): boolean {
  return root === target || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

// Give discovery a private repository and HOME. A workspace agent can override a global
// agent even when default customizations are disabled. Never stage credentials on disk.
export function prepareCoordinator(
  { name, command }: ReturnType<typeof coordinatorCommand>, argv: string[], workspace: string, profile: AccountProfileConfig | undefined,
  env: NodeJS.ProcessEnv | undefined,
) {
  const unavailable = (reason: string) => new Error('AGY coordinator unavailable: ' + reason)
  const separator = argv.indexOf('--')
  if (process.platform !== 'linux' || !isSystemBwrapCommand(argv) || separator < 1 ||
      argv.length !== separator + 1 + command.length || command.some((arg, i) => argv[separator + 1 + i] !== arg))
    throw unavailable('requires a full read-only bwrap sandbox with the original command')
  let runner: string
  try { runner = trustedBwrap() } catch { throw unavailable('trusted system bwrap required') }
  const sandboxArgs = argv.slice(1, separator)
  if (sandboxArgs.some(arg => ['--setenv', '--unsetenv', '--clearenv', '--args'].includes(arg)))
    throw unavailable('sandbox overrides the private environment')
  const account = profile?.homeDir && resolve(profile.homeDir)
  if (!account || !env || env.HOME !== account || realpathSync.native(account) !== account ||
      !isAbsolute(command[0]!) || realpathSync.native(workspace) !== workspace ||
      contains(account, workspace) || contains(workspace, account)) throw unavailable('requires an independent account HOME and physical workspace')
  assertIndependentAccountHome(account)
  const store = ['.gemini', AGY_CLI_STORE]
  const layout = accountCredentialLayout(account, profile)
  if (!layout) throw unavailable('requires an isolated file credential')
  const source = ['.gemini', layout.store]
  const token = resolveManagedProfilePath(account, [...source, layout.name], 'file')
  const marker = layout.hasSession && resolveManagedProfilePath(account, [...source, UNIFIED_SESSION], 'file')
  if (!token || token.info.uid !== process.getuid?.() || (layout.hasSession && (!marker || marker.info.uid !== process.getuid?.())))
    throw unavailable('requires an isolated file credential')
  const installation = resolveManagedProfilePath(account, [...store, 'installation_id'], 'file')
  const parent = realpathSync.native(tmpdir())
  if (contains(workspace, parent) || contains(account, parent)) throw unavailable('private temp overlaps workspace or account')
  if (hasPrivateTmpMount(argv, workspace)) throw unavailable('sandbox hides the workspace')

  const base: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (/^(?:PATH|LANG|LC_ALL|TZ|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)) base[key] = value
  }
  const temp = createPrivateProcessTemp(base)
  try {
    const root = temp.env.TMPDIR!
    if (contains(workspace, root) || contains(account, root)) throw unavailable('private temp overlaps workspace or account')
    const cwd = join(root, 'project')
    const home = join(root, 'home')
    const agents = join(cwd, '.agents', 'agents')
    const cli = join(home, ...store)
    mkdirSync(agents, { recursive: true, mode: 0o700 })
    mkdirSync(join(cwd, '.git'), { mode: 0o700 }) // stop ancestor discovery
    mkdirSync(cli, { recursive: true, mode: 0o700 })
    writeFileSync(join(agents, name + '.md'), `---
name: ${name}
description: Octopus coordinator
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: [ask_question, update_steps]
---
Coordinate work through the attached DSH tools. Use the dsh-tools read, glob, and grep tools for targeted workspace inspection in ${JSON.stringify(workspace)}.
`, { flag: 'wx', mode: 0o600 })
    if (profile?.authMethod === 'oauth-business') {
      writeFileSync(join(cli, 'settings.json'), JSON.stringify({
        auth: { type: 'oauth-business' }, gcp: { project: profile.gcpProjectId, location: profile.gcpLocation ?? 'global' },
      }), { flag: 'wx', mode: 0o600 })
    }
    Object.assign(temp.env, {
      HOME: home, USERPROFILE: home, GEMINI_HOME: join(home, '.gemini'), XDG_CONFIG_HOME: join(home, '.config'),
      AGY_ACP_FORCE_FILE_STORAGE: '1', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', SSH_CONNECTION: MANAGED_ACCOUNT_SSH_SENTINEL, BROWSER: 'none',
    })
    // Only this fresh process directory is writable. Bind the definition and auth leaves read-only.
    const mounts = ['--bind', root, root, '--ro-bind', cwd, cwd,
      '--ro-bind', token.path, join(cli, layout.name)]
    if (layout.name === UNIFIED_TOKEN) {
      const session = join(cli, UNIFIED_SESSION)
      if (!marker) writeFileSync(session, '', { flag: 'wx', mode: 0o600 })
      mounts.push('--ro-bind', marker ? marker.path : session, session)
    }
    if (installation) mounts.push('--ro-bind', installation.path, join(cli, 'installation_id'))
    return { ...temp, cwd, argv: [runner, ...sandboxArgs, ...mounts, '--chdir', cwd, '--', ...command] }
  } catch (error) {
    temp.cleanup()
    throw error
  }
}

// Never infer default from a successful RPC. An explicit contradictory selector invalidates
// a legacy modes echo, and a config update must carry fresh evidence for the new selection.
export function confirmsDefault(options?: AcpConfigOption[], modes?: SessionNewResult['modes']): boolean {
  if (modes !== undefined && modes?.currentModeId !== 'default') return false
  if (options !== undefined && !Array.isArray(options)) return false
  const selectors = options?.filter(o => o?.id === 'mode' || o?.category === 'mode') ?? []
  return selectors.length ? selectors.every(o => o.type === 'select' && o.currentValue === 'default') : !!modes
}

export function coordinatorModeDrift(update: SessionUpdatePayload): boolean {
  if (update.sessionUpdate === 'current_mode_update') return update.currentModeId !== 'default'
  return update.sessionUpdate === 'config_option_update' && !confirmsDefault(update.configOptions as AcpConfigOption[])
}
