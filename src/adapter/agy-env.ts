import { resolve } from 'node:path'

type AgyEnvKey = 'TRACE_SESSION' | 'ACCOUNTS_PATH' | 'CONFIG_PATH' | 'SESSIONS_PATH' | 'USAGE_PATH'

function agyEnvValues(key: AgyEnvKey) {
  return [process.env[`DSH_OCTOPUS_AGY_${key}`], process.env[`DSH_AGY_ACP_${key}`]]
}

export function readAgyEnv(key: AgyEnvKey): string | undefined {
  const [current, legacy] = agyEnvValues(key)
  // Session IDs match exactly and the usage store validates the untrimmed value.
  if (key === 'TRACE_SESSION' || key === 'USAGE_PATH') return current ?? legacy
  return current?.trim() || legacy?.trim()
}

/** The sandbox must protect both stores even when only the new one is in use. */
export function agyAccountFileOverrides(): string[] {
  return agyEnvValues('ACCOUNTS_PATH').flatMap(value => {
    const file = value?.trim()
    return file ? [resolve(file)] : []
  })
}
