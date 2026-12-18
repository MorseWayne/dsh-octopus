import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { AccountProfileConfig } from '../../../../core/agy-types.ts'
import type { AcpConfigOption, SessionNewResult, SessionUpdatePayload } from '../../../acp/protocol.ts'
import { classifyWorkspaceRoot } from '../../../sandbox/path-policy.ts'
import { resolveManagedProfilePath } from '../acp/turn-outcome.ts'
import { UNIFIED_SESSION, UNIFIED_TOKEN } from './account-credentials.ts'
import { AGY_CLI_STORE, assertIndependentAccountHome } from './account-installation-id.ts'
import { accountCredentialLayout, MANAGED_ACCOUNT_SSH_SENTINEL } from './account-store.ts'
import {
  buildCoordinatorBwrapMaskArgs,
  createPrivateProcessTemp,
  extractBwrapMountDestinations,
  hasPrivateTmpMount,
  isSystemBwrapCommand,
  trustedBwrap,
} from './session-cleanup.ts'

export function coordinatorCommand(bin: string) {
  const name = 'octopus-coordinator-' + randomUUID()
  const command = [bin, '--settings', '{"toolPermission":"strict"}', 'acp', '--agent', name, '--include-default-customizations=false']
  return { name, command }
}

export interface PrepareCoordinatorOptions {
  readonly stateDir?: string | undefined
  readonly agyStorageDir?: string | undefined
  readonly hostHome?: string | undefined
  readonly accountHomes?: readonly string[] | undefined
}

function contains(root: string, target: string): boolean {
  return root === target || target.startsWith(root.endsWith(sep) ? root : root + sep)
}

// Give discovery a private repository and HOME. A workspace agent can override a global
// agent even when default customizations are disabled. Never stage credentials on disk.
export function prepareCoordinator(
  { name, command }: ReturnType<typeof coordinatorCommand>,
  argv: string[],
  workspace: string,
  profile: AccountProfileConfig | undefined,
  env: NodeJS.ProcessEnv | undefined,
  options?: PrepareCoordinatorOptions,
) {
  const unavailable = (code: string, message: string) =>
    new Error(`AGY coordinator unavailable: [${code}] ${message}`)
  const separator = argv.indexOf('--')
  if (process.platform !== 'linux' || !isSystemBwrapCommand(argv) || separator < 1 ||
      argv.length !== separator + 1 + command.length || command.some((arg, i) => argv[separator + 1 + i] !== arg)) {
    throw unavailable('sandbox_required', '需要完整的 Linux 只读 bwrap 沙箱与原始命令，请确认系统沙箱已启用且未降级')
  }
  let runner: string
  try { runner = trustedBwrap() } catch {
    throw unavailable('untrusted_bwrap', '未检测到可信的系统 /usr/bin/bwrap，请检查系统沙箱安装与权限')
  }
  const sandboxArgs = argv.slice(1, separator)
  if (sandboxArgs.some(arg => ['--setenv', '--unsetenv', '--clearenv', '--args'].includes(arg))) {
    throw unavailable('sandbox_env_override', '沙箱参数覆写了私有环境（private environment），无法保证总控隔离')
  }
  if (!isAbsolute(command[0]!)) {
    throw unavailable('invalid_executable', '请配置绝对路径的 agy 可执行文件')
  }
  const account = profile?.homeDir && resolve(profile.homeDir)
  if (!account) {
    throw unavailable('account_home_missing', '未配置独立托管账号目录，请先在 Octopus 中完成托管账号登录，勿使用宿主共享 HOME')
  }
  if (!env || env.HOME !== account) {
    throw unavailable('account_env_mismatch', '进程环境与托管账号目录不匹配，请重新获取账号会话后重试')
  }
  let realAccount: string
  try {
    realAccount = realpathSync.native(account)
  } catch {
    throw unavailable('account_home_nonphysical', '托管账号目录不存在或不可访问，请检查账号存储路径')
  }
  if (realAccount !== account) {
    throw unavailable('account_home_nonphysical', '托管账号目录必须为真实物理路径且不含软链接，请检查账号存储路径')
  }
  try {
    assertIndependentAccountHome(account)
  } catch {
    throw unavailable('account_home_not_independent', '托管账号目录必须独立于宿主 HOME 与全局 .gemini 存储，请使用独立托管账号目录')
  }

  const allAccountHomes = [...new Set([account, ...(options?.accountHomes ?? [])])]
  const workspaceClass = classifyWorkspaceRoot(workspace, {
    stateDir: options?.stateDir,
    agyStorageDir: options?.agyStorageDir,
    hostHome: options?.hostHome,
    accountHomes: allAccountHomes,
    requirePhysical: true,
  })
  if (workspaceClass === 'unverifiable') {
    throw unavailable('workspace_unverifiable', '当前工作目录不可校验或包含软链接，请切换到真实存在的本地物理目录后重试')
  }
  if (workspaceClass === 'system-root') {
    throw unavailable('workspace_system_root', '不支持在系统根目录或系统目录启动 AGY 总控，请切换到用户目录或具体项目目录')
  }
  if (workspaceClass === 'inside-protected') {
    throw unavailable('workspace_inside_protected', '当前工作目录位于受保护的账号凭据或内部存储目录内，请切换到外部项目目录或用户目录后新建会话')
  }

  const store = ['.gemini', AGY_CLI_STORE]
  const layout = accountCredentialLayout(account, profile)
  if (!layout) {
    throw unavailable('credential_missing', '未找到隔离凭据文件（isolated file credential），请重新登录该托管账号')
  }
  const source = ['.gemini', layout.store]
  const token = resolveManagedProfilePath(account, [...source, layout.name], 'file')
  const marker = layout.hasSession && resolveManagedProfilePath(account, [...source, UNIFIED_SESSION], 'file')
  if (!token || token.info.uid !== process.getuid?.() || (layout.hasSession && (!marker || marker.info.uid !== process.getuid?.()))) {
    throw unavailable('credential_invalid', '隔离凭据文件（isolated file credential）权限、属主或身份状态异常，请重新登录该托管账号')
  }
  const installation = resolveManagedProfilePath(account, [...store, 'installation_id'], 'file')
  const parent = realpathSync.native(tmpdir())
  if (contains(workspace, parent) || contains(account, parent)) {
    throw unavailable('temp_overlap', '系统临时目录与工作区或账号目录重叠，请调整 TMPDIR 或切换工作目录')
  }
  if (hasPrivateTmpMount(argv, workspace)) {
    throw unavailable('workspace_hidden_by_tmp', '沙箱私有 /tmp 遮蔽了当前工作目录，请切换到 /tmp 以外的目录')
  }

  const base: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (/^(?:PATH|LANG|LC_ALL|TZ|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)) base[key] = value
  }
  const temp = createPrivateProcessTemp(base)
  try {
    const root = temp.env.TMPDIR!
    if (contains(workspace, root) || contains(account, root)) {
      throw unavailable('temp_overlap', '私有临时目录与工作区或账号目录重叠，请调整 TMPDIR 或切换工作目录')
    }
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
    const hasTmp = hasPrivateTmpMount(argv, '/tmp')
    let coordinatorMasks: string[]
    try {
      coordinatorMasks = buildCoordinatorBwrapMaskArgs({
        stateDir: options?.stateDir,
        agyStorageDir: options?.agyStorageDir,
        hostHome: options?.hostHome,
        accountHome: account,
        accountHomes: allAccountHomes,
        executablePath: command[0]!,
        privateRoot: root,
        ...(hasTmp ? { privateTmpRoot: '/tmp', preMountedUnderTmp: extractBwrapMountDestinations(argv) } : {}),
      })
    } catch {
      throw unavailable('isolation_conflict', '无法在不阻断总控运行的前提下隔离受保护存储，请确保 agy 可执行文件与临时目录位于受保护目录之外')
    }
    // Only this fresh process directory is writable. Mask all original protected stores first,
    // then bind the definition and individual auth leaves read-only from the host namespace.
    const mounts = ['--bind', root, root, '--ro-bind', cwd, cwd,
      '--ro-bind', token.path, join(cli, layout.name)]
    if (layout.name === UNIFIED_TOKEN) {
      const session = join(cli, UNIFIED_SESSION)
      if (!marker) writeFileSync(session, '', { flag: 'wx', mode: 0o600 })
      mounts.push('--ro-bind', marker ? marker.path : session, session)
    }
    if (installation) mounts.push('--ro-bind', installation.path, join(cli, 'installation_id'))
    return { ...temp, cwd, argv: [runner, ...sandboxArgs, ...coordinatorMasks, ...mounts, '--chdir', cwd, '--', ...command] }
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
