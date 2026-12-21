import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AgyVersionReport } from '../../../../core/agy-version.ts'
import { compareSemver, parseSemver } from '../../../acp/version.ts'
import { readCliVersion } from './account-quota.ts'
import type { DoctorDeps } from './doctor.ts'
import { fetchViaEnvProxy } from './env-http-fetch.ts'

const MANIFEST_ROOT = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const CHECK_TIMEOUT_MS = 5_000
const SUCCESS_TTL_MS = 30 * 60_000
const FAILURE_TTL_MS = 30_000

type VersionDeps = Pick<DoctorDeps, 'resolveBin' | 'prepareArgv'> & { workspaceRoot: () => string }

function parseVersion(value: unknown) {
  if (typeof value !== 'string' || value.length > 128) return null
  const match = /^v?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(value)
  if (!match || /(?:^|\.)0\d/.test(match[1]!)) return null
  const core = parseSemver(match[1])
  if (!core || !Object.values(core).every(Number.isSafeInteger)) return null
  const prerelease = match[2]?.split('.') ?? []
  if (prerelease.some(id => !id || /^0\d+$/.test(id)) || match[3]?.split('.').includes('')) return null
  return { text: value.replace(/^v/, ''), core, prerelease }
}

function comparePrerelease(left: string[], right: string[]): number {
  if (!left.length || !right.length) return right.length - left.length
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i]!
    const y = right[i]!
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn !== yn) return xn ? -1 : 1
    if (xn && x.length !== y.length) return x.length - y.length
    return x < y ? -1 : 1
  }
  return left.length - right.length
}

export function agyVersionReport(installed: unknown, published: unknown): AgyVersionReport {
  const current = parseVersion(installed)
  const latest = parseVersion(published)
  let state: AgyVersionReport['state'] = 'unknown'
  if (current && latest) {
    const order = compareSemver(current.core, latest.core) || comparePrerelease(current.prerelease, latest.prerelease)
    state = order < 0 ? 'update' : order > 0 ? 'ahead' : 'current'
  }
  return { current: current?.text ?? null, latest: latest?.text ?? null, checkedAt: Date.now(), state }
}

async function latestVersion(signal: AbortSignal): Promise<unknown> {
  if (process.platform !== 'linux') return null
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null
  if (!arch) return null
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } }
  const suffix = header.glibcVersionRuntime ? '' : '_musl'
  // No account environment or headers. The direct fetch reads a bounded stream and never follows redirects.
  const { statusCode, body } = await fetchViaEnvProxy({
    url: `${MANIFEST_ROOT}/linux_${arch}${suffix}.json`,
    signal, timeoutMs: CHECK_TIMEOUT_MS, maxBytes: 16 * 1024,
  })
  if (statusCode !== 200) return null
  const data: unknown = JSON.parse(body)
  return data && typeof data === 'object' && 'version' in data ? data.version : null
}

async function currentVersion(deps: VersionDeps, bin: string, cwd: string, signal: AbortSignal) {
  const argv = await deps.prepareArgv([bin, '--version'], {
    sessionId: '__doctor__', mode: 'read-only', workspaceRoot: cwd,
  }, signal)
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  return (await readCliVersion(argv, env, cwd, signal)).version
}

async function checkVersions(deps: VersionDeps, bin: string | null, cwd: string): Promise<AgyVersionReport> {
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
  // Also bound host confinement if the host does not observe its abort signal.
  const timeout = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }))
  const [current, latest] = await Promise.all([
    bin ? Promise.race([currentVersion(deps, bin, cwd, signal), timeout]).catch(() => null) : null,
    Promise.race([latestVersion(signal), timeout]).catch(() => null),
  ])
  return agyVersionReport(current, latest)
}

export function createAgyVersionChecker(deps: VersionDeps) {
  let cached: { key: string; promise: Promise<AgyVersionReport>; expiresAt: number } | undefined

  function check(force = false) {
    const cwd = deps.workspaceRoot() || process.cwd()
    let bin: string | null = null
    let identity = ''
    try {
      const path = deps.resolveBin()
      if (path) {
        const file = statSync(path, { bigint: true })
        if (file.isFile()) {
          bin = resolve(path)
          identity = `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`
        }
      }
    } catch { /* Missing or inaccessible CLI still permits an official version check. */ }

    const key = JSON.stringify([cwd, bin, identity])
    if (cached?.key === key && (!cached.expiresAt || (!force && Date.now() < cached.expiresAt))) return cached.promise

    // Keep only this generation. An older in-flight check cannot repopulate an invalidated cache.
    const promise: Promise<AgyVersionReport> = checkVersions(deps, bin, cwd).then(report => {
      if (cached?.promise === promise) {
        cached.expiresAt = report.checkedAt + (report.state === 'unknown' ? FAILURE_TTL_MS : SUCCESS_TTL_MS)
      }
      return report
    })
    cached = { key, expiresAt: 0, promise }
    return promise
  }

  return { check, invalidate: () => { cached = undefined } }
}
