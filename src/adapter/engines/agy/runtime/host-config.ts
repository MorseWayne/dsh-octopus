import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveRealPath } from '../../../sandbox/path-policy.ts'

const SYNC_MARKER = '.octopus-inherited-host-config'
const MAX_SETTINGS_BYTES = 256 * 1024
const MAX_SYNC_FILES = 256
const MAX_SYNC_BYTES = 8 * 1024 * 1024
const SAFE_FILES = ['GEMINI.md', 'antigravity.md', 'AGENTS.md'] as const
const SAFE_DIRS = ['skills', 'rules', 'commands', 'workflows', 'policies', 'agents'] as const
const SECRET_KEY_RE = /(?:auth|token|secret|credential|apiKey|api_key|oauth|account|cookie|password)/i
const SECRET_FILE_RE = /(?:oauth|cred|token|account|secret|auth|key).*\.json$/i

export function sanitizeAgySettings(raw: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (SECRET_KEY_RE.test(key)) continue
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = sanitizeAgySettings(value as Record<string, unknown>)
    } else {
      result[key] = value
    }
  }
  return result
}

function copyTreeBounded(src: string, dest: string, budget: { files: number; bytes: number }, depth = 0): void {
  if (depth > 8 || budget.files <= 0 || budget.bytes <= 0) return
  const st = lstatSync(src, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink()) return
  if (st.isFile()) {
    if (st.size > budget.bytes || SECRET_FILE_RE.test(src)) return
    budget.files--
    budget.bytes -= st.size
    copyFileSync(src, dest)
    return
  }
  if (!st.isDirectory()) return
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (budget.files <= 0 || budget.bytes <= 0) break
    if (entry.name.startsWith('.') || SECRET_FILE_RE.test(entry.name)) continue
    copyTreeBounded(join(src, entry.name), join(dest, entry.name), budget, depth + 1)
  }
}

/**
 * Synchronizes non-credential host AGY/Gemini customizations (`GEMINI.md`, `skills/`, `rules/`,
 * `commands/`, `workflows/`, and sanitized non-secret `settings.json`) into an account's isolated
 * `HOME/.gemini` directory while keeping OAuth credentials and conversation state isolated.
 */
export function syncAgyHostConfig(accountHome: string, inheritHostConfig: boolean, hostHome?: string): void {
  const realAccount = resolveRealPath(accountHome)
  const realHost = resolveRealPath(hostHome?.trim() || homedir())
  if (!realAccount || (realHost && realHost === realAccount)) return

  const targetGemini = join(realAccount, '.gemini')
  const marker = join(targetGemini, SYNC_MARKER)
  const hadMarker = existsSync(marker)

  if (!inheritHostConfig) {
    if (hadMarker) {
      for (const name of [...SAFE_FILES, ...SAFE_DIRS]) {
        rmSync(join(targetGemini, name), { recursive: true, force: true })
      }
      rmSync(marker, { force: true })
    }
    return
  }

  if (!realHost) return
  const hostGemini = join(realHost, '.gemini')
  if (!existsSync(hostGemini)) return
  mkdirSync(targetGemini, { recursive: true, mode: 0o700 })

  const budget = { files: MAX_SYNC_FILES, bytes: MAX_SYNC_BYTES }
  for (const file of SAFE_FILES) {
    const src = join(hostGemini, file)
    const dest = join(targetGemini, file)
    const st = lstatSync(src, { throwIfNoEntry: false })
    if (st?.isFile() && st.size <= budget.bytes && budget.files > 0) {
      budget.files--
      budget.bytes -= st.size
      try { copyFileSync(src, dest) } catch { /* ignore */ }
    } else if (hadMarker) {
      rmSync(dest, { force: true })
    }
  }
  for (const dir of SAFE_DIRS) {
    const src = join(hostGemini, dir)
    const dest = join(targetGemini, dir)
    if (hadMarker) rmSync(dest, { recursive: true, force: true })
    if (existsSync(src)) {
      copyTreeBounded(src, dest, budget)
    }
  }

  const hostSettings = join(hostGemini, 'settings.json')
  const targetSettings = join(targetGemini, 'settings.json')
  const st = lstatSync(hostSettings, { throwIfNoEntry: false })
  if (st?.isFile() && st.size <= MAX_SETTINGS_BYTES && (!existsSync(targetSettings) || hadMarker)) {
    try {
      const parsed = JSON.parse(readFileSync(hostSettings, 'utf8')) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const sanitized = sanitizeAgySettings(parsed as Record<string, unknown>)
        writeFileSync(targetSettings, JSON.stringify(sanitized, null, 2) + '\n', { mode: 0o600 })
      }
    } catch { /* ignore malformed host settings */ }
  }

  writeFileSync(marker, '1\n', { mode: 0o600 })
}
