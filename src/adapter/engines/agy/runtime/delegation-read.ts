import path from 'node:path'
import { resolveManagedProfilePath } from '../acp/turn-outcome.ts'
import type { RequestPermissionParams } from '../acp/protocol.ts'
import { hasSensitiveTargetInRoots, isInteractionQuestion } from './permission-manager.ts'

/** Only concrete, existing single-link files. Never infer a native action from its display title. */
export function isDelegatedFileRead(req: RequestPermissionParams, cwd: string): boolean {
  const call = req.toolCall
  if (call?._meta || call?.kind !== 'read' || call.name !== 'view_file' || isInteractionQuestion(req) ||
      !call.toolCallId || !Array.isArray(req.options) || req.options.some(o => !o.optionId || o._meta) ||
      new Set(req.options.map(o => o.optionId)).size !== req.options.length) return false

  let file: string | undefined
  for (const input of [call.rawInput, call.args]) {
    if (input === undefined) continue
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false
    const { AbsolutePath, StartLine, EndLine, ...extra } = input as Record<string, unknown>
    if (Object.keys(extra).length || typeof AbsolutePath !== 'string' || !path.isAbsolute(AbsolutePath) ||
        path.normalize(AbsolutePath) !== AbsolutePath || (file !== undefined && AbsolutePath !== file) ||
        [StartLine, EndLine].some(n => n !== undefined && !(typeof n === 'number' && Number.isSafeInteger(n) && n > 0))) return false
    file = AbsolutePath
  }
  if (!file || (call.locations !== undefined && (!Array.isArray(call.locations) ||
      !call.locations.every(loc => loc?.path === file)))) return false
  const relative = path.relative(cwd, file)
  // Hidden metadata and credential/config directories are outside the V1 file-reading contract.
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(part => part.startsWith('.'))) return false
  return Boolean(resolveManagedProfilePath(cwd, relative.split(path.sep), 'file')) && !hasSensitiveTargetInRoots([file], cwd)
}
