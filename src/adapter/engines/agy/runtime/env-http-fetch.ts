import { spawn } from 'node:child_process'

export interface EnvHttpFetchOptions {
  url: string
  method?: 'GET' | 'POST' | undefined
  headers?: Record<string, string> | undefined
  body?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal | undefined
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'] as const

function hasConfiguredProxy(env: NodeJS.ProcessEnv | undefined): boolean {
  if (!env) return false
  return PROXY_ENV_KEYS.some(key => typeof env[key] === 'string' && env[key]!.trim().length > 0)
}

function escapeCurlConfigString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`
}

async function fetchDirect(
  opts: EnvHttpFetchOptions,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ statusCode: number; body: string }> {
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)
  const response = await fetch(opts.url, {
    method: opts.method ?? 'GET',
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    redirect: 'manual',
    signal,
  })
  const reader = response.body?.getReader()
  if (!reader) return { statusCode: response.status, body: '' }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('响应体超过大小上限')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return { statusCode: response.status, body: Buffer.concat(chunks).toString('utf8') }
}

function fetchViaCurl(
  opts: EnvHttpFetchOptions,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const maxTimeSec = Math.max(1, Math.ceil(timeoutMs / 1000))
    const lines = [
      `url = ${escapeCurlConfigString(opts.url)}`,
      `request = ${escapeCurlConfigString((opts.method ?? 'GET').toUpperCase())}`,
      'write-out = "\\n__OCTOPUS_HTTP_STATUS__:%{http_code}"',
    ]
    for (const [key, value] of Object.entries(opts.headers ?? {})) {
      if (/[\r\n\0]/.test(key) || /[\r\n\0]/.test(value)) continue
      lines.push(`header = ${escapeCurlConfigString(`${key}: ${value}`)}`)
    }
    if (opts.body !== undefined) {
      lines.push(`data-raw = ${escapeCurlConfigString(opts.body)}`)
    }

    const child = spawn(
      'curl',
      ['--disable', '--silent', '--show-error', '--max-redirs', '0', '--max-time', String(maxTimeSec), '--max-filesize', String(maxBytes), '--config', '-'],
      {
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', ...(opts.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )

    const out: Buffer[] = []
    const errOut: Buffer[] = []
    let outBytes = 0
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      child.kill('SIGKILL')
      finish(() => reject(signal.reason ?? new Error('Aborted')))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.byteLength
      if (outBytes > maxBytes + 256) {
        child.kill('SIGKILL')
        finish(() => reject(new Error('响应体超过大小上限')))
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (errOut.length < 8) errOut.push(chunk)
    })
    child.on('error', err => finish(() => reject(err)))
    child.on('close', code => {
      const text = Buffer.concat(out).toString('utf8')
      const marker = '\n__OCTOPUS_HTTP_STATUS__:'
      const idx = text.lastIndexOf(marker)
      if (code === 0 && idx !== -1) {
        const statusCode = Number.parseInt(text.slice(idx + marker.length).trim(), 10)
        const body = text.slice(0, idx)
        if (Buffer.byteLength(body) > maxBytes) {
          finish(() => reject(new Error('响应体超过大小上限')))
          return
        }
        finish(() => resolve({ statusCode: Number.isFinite(statusCode) ? statusCode : 0, body }))
        return
      }
      const detail = Buffer.concat(errOut).toString('utf8').trim() || `curl exited with code ${String(code)}`
      finish(() => reject(new Error(detail)))
    })

    child.stdin.on('error', () => {})
    child.stdin.end(lines.join('\n') + '\n')
  })
}

/**
 * Executes an HTTP(S) request honoring per-account `NO_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY`
 * environment variables without exposing headers or bearer credentials on process command lines.
 */
export async function fetchViaEnvProxy(opts: EnvHttpFetchOptions): Promise<{ statusCode: number; body: string }> {
  const targetUrl = new URL(opts.url)
  const authenticated = Object.keys(opts.headers ?? {}).some(key => key.toLowerCase() === 'authorization')
  const allowedAuthenticatedUrl =
    /^https:\/\/(?:daily-)?cloudcode-pa\.googleapis\.com\/v1internal:(?:retrieveUserQuotaSummary|fetchAvailableModels)$/.test(opts.url) ||
    ((opts.method ?? 'GET').toUpperCase() === 'GET' && opts.url === 'https://www.googleapis.com/oauth2/v2/userinfo')
  if (authenticated && !allowedAuthenticatedUrl) {
    throw new Error('不允许向该地址发送配额认证请求')
  }
  if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
    throw new Error('不支持的请求协议')
  }
  const timeoutMs = opts.timeoutMs ?? 10_000
  const maxBytes = opts.maxBytes ?? 256 * 1024
  if (!hasConfiguredProxy(opts.env)) {
    return fetchDirect(opts, timeoutMs, maxBytes)
  }
  return fetchViaCurl(opts, timeoutMs, maxBytes)
}
