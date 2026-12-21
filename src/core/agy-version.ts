export interface AgyVersionReport {
  current: string | null
  latest: string | null
  checkedAt: number
  state: 'current' | 'update' | 'ahead' | 'unknown'
}
