import type { GeoFenceMode } from './agy-types.ts'

export const GEO_FENCE_MODES = ['block', 'strict', 'warn', 'off'] as const

export function enforcesGeoFence(mode: GeoFenceMode): boolean {
  return mode === 'block' || mode === 'strict'
}

export function isGeoFenceMode(value: unknown): value is GeoFenceMode {
  return typeof value === 'string' && (GEO_FENCE_MODES as readonly string[]).includes(value)
}

export function isGeoUnsupportedError(error: unknown): boolean {
  let raw = ''
  if (error instanceof Error) {
    raw = error.message
  } else if (typeof error === 'string') {
    raw = error
  } else if (error && typeof error === 'object') {
    try {
      raw = JSON.stringify(error)
    } catch {
      raw = String(error)
    }
  } else {
    raw = String(error ?? '')
  }
  const lower = raw.toLowerCase()
  if (!lower) return false
  return (
    lower.includes('user location is not supported for the api use') ||
    (lower.includes('failed_precondition') && lower.includes('location is not supported'))
  )
}
