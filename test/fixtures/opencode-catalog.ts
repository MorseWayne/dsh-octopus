import { parseModelCatalog, parseModelMetadata } from '../../src/adapter/engines/opencode/catalog.ts';

export const zero = { input: 0, output: 0, cache: { read: 0, write: 0 } };
export function catalogRow(id: string, cost: unknown = [zero], extra?: {
  variants?: unknown;
  capabilities?: unknown;
}) {
  return { providerID: 'opencode', id, modelID: id, enabled: true, cost, ...extra };
}

export function variantRows(...efforts: string[]) {
  return efforts.map(id => ({ id, settings: { reasoningEffort: id } }));
}

export function freeCatalog(...ids: string[]) {
  return parseModelCatalog(ids.map(id => catalogRow(id)));
}

export function freeMetadataCatalog(
  ...entries: Array<string | { id: string; efforts?: string[]; capabilities?: { input?: string[]; tools?: boolean } }>
) {
  return parseModelMetadata(entries.map(entry => typeof entry === 'string'
    ? catalogRow(entry)
    : catalogRow(entry.id, [zero], {
        ...(entry.efforts && { variants: variantRows(...entry.efforts) }),
        ...(entry.capabilities && { capabilities: entry.capabilities }),
      })));
}
