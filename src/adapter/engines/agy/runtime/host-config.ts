import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { syncHostConfigProjection } from '../../../sandbox/host-config-sync.ts'
import { resolveRealPath } from '../../../sandbox/path-policy.ts'

const LEGACY_SYNC_MARKER = '.octopus-inherited-host-config'
const MAX_SETTINGS_BYTES = 256 * 1024
const SAFE_FILES = ['GEMINI.md', 'antigravity.md', 'AGENTS.md'] as const
const SAFE_DIRS = ['skills', 'rules', 'commands', 'workflows', 'policies', 'agents'] as const
const SECRET_KEY_RE =
  /(?:auth|token|secret|credential|apikey|api_key|x-api-key|oauth|account|cookie|password|passwd|bearer|private_key|^pat$)/i
const STRIPPED_EXECUTION_KEYS = new Set(['mcpServers', 'mcp', 'plugins', 'hooks'])

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeValue).filter(item => item !== undefined)
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (STRIPPED_EXECUTION_KEYS.has(key) || SECRET_KEY_RE.test(key)) continue
      const cleaned = sanitizeValue(val)
      if (cleaned !== undefined) out[key] = cleaned
    }
    return out
  }
  return value
}

export function sanitizeAgySettings(raw: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(raw) as Record<string, unknown>
}

function readSanitizedSettings(settingsPath: string): string | undefined {
  const real = resolveRealPath(settingsPath)
  if (!real) return undefined
  const st = statSync(real, { throwIfNoEntry: false })
  if (!st?.isFile() || st.size > MAX_SETTINGS_BYTES) return undefined
  try {
    const parsed = JSON.parse(readFileSync(real, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify(sanitizeAgySettings(parsed as Record<string, unknown>), null, 2) + '\n'
    }
  } catch { /* ignore malformed host settings */ }
  return undefined
}

/**
 * Synchronizes non-credential host AGY/Gemini customizations (`GEMINI.md`, `skills/`, `rules/`,
 * `commands/`, `workflows/`, and sanitized non-secret `settings.json`) into an account's isolated
 * `HOME/.gemini` directory via the shared atomic projection engine while keeping OAuth credentials
 * and conversation state strictly isolated.
 */
export function syncAgyHostConfig(accountHome: string, inheritHostConfig: boolean, hostHome?: string): void {
  const realAccount = resolveRealPath(accountHome)
  const realHost = resolveRealPath(hostHome?.trim() || homedir())
  if (!realAccount || (realHost && realHost === realAccount)) return

  const targetGemini = join(realAccount, '.gemini')
  const hostGemini = realHost ? join(realHost, '.gemini') : undefined
  const hostExists = Boolean(hostGemini && existsSync(hostGemini))
  const extraFiles: Array<{ relPath: string; content: string; mode: number }> = []

  if (inheritHostConfig && hostExists && hostGemini) {
    const rootSettings = readSanitizedSettings(join(hostGemini, 'settings.json'))
    if (rootSettings !== undefined) {
      extraFiles.push({ relPath: 'settings.json', content: rootSettings, mode: 0o600 })
    }
    const cliSettings = readSanitizedSettings(join(hostGemini, 'antigravity-cli', 'settings.json'))
    if (cliSettings !== undefined) {
      extraFiles.push({ relPath: 'antigravity-cli/settings.json', content: cliSettings, mode: 0o600 })
    }
  }

  syncHostConfigProjection({
    targetRoot: targetGemini,
    inheritHostConfig,
    hostExists,
    legacyMarker: LEGACY_SYNC_MARKER,
    legacyEntries: ['settings.json', 'antigravity-cli/settings.json', ...SAFE_FILES, ...SAFE_DIRS],
    extraFiles,
    copyFiles: hostGemini ? SAFE_FILES.map(name => ({ src: join(hostGemini, name), relPath: name })) : [],
    copyDirs: hostGemini ? SAFE_DIRS.map(dir => ({ src: join(hostGemini, dir), relPath: dir })) : [],
  })
}
