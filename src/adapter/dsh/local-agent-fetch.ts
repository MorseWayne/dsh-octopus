import type { Context } from '@deepseek-ai/cordis';

export type LocalAgentFetchRoute = {
  path: string;
  methods: readonly ('GET' | 'HEAD' | 'POST')[];
  requestBody: 'buffered' | 'streaming';
  fetch(request: Request): Promise<Response>;
};

type LocalAgentFetchRegistry = { register(route: LocalAgentFetchRoute): () => unknown };

export function localAgentFetchRegistry(scope: Context): LocalAgentFetchRegistry | undefined {
  // Only resolve the Host service from the injected Cordis scope. Connection
  // owns exact-route authorization and checks the admitted Peer before calling fetch.
  const connection = scope.get('connection') as { fetch?: Partial<LocalAgentFetchRegistry> } | undefined;
  const registry = connection?.fetch;
  return typeof registry?.register === 'function' ? registry as LocalAgentFetchRegistry : undefined;
}
