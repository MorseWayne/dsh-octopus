import pkg from '../package.json' with { type: 'json' };
import { copyFile } from 'node:fs/promises';
import { build } from 'esbuild';

const minify = process.env.OCTOPUS_CLIENT_UNMINIFIED !== '1';
const sourcemap = process.env.OCTOPUS_CLIENT_SOURCEMAP === '1';

// `capability-atlas.ts` + `model-evidence.ts` (~75.5 KiB) are server-only static tables
// reachable solely through `src/core/local-agents.ts` (never used in browser previews).
const browserServerOnlyStub = {
  name: 'browser-server-only-stub',
  setup(b) {
    b.onResolve({ filter: /capability-atlas\.ts$/ }, () => ({
      path: 'capability-atlas-browser-stub',
      namespace: 'octopus-stub',
    }));
    b.onLoad({ filter: /.*/, namespace: 'octopus-stub' }, () => ({
      contents: 'export const atlasForRoute = () => undefined;',
      loader: 'js',
    }));
  },
};

await build({
  entryPoints: ['src/ui/client.tsx'],
  outfile: 'lib/client.js',
  bundle: true,
  minify,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/dsh-client-ui-primitives/client'],
  plugins: [browserServerOnlyStub],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory(require){var module={exports:{}};var exports=module.exports;` },
  footer: { js: ';return module.exports;}});' },
  sourcemap,
  metafile: true,
}).then((result) => {
  if (Object.keys(result.metafile.inputs).some(path => /node_modules\/(react|react-dom|scheduler)\//.test(path))) {
    throw new Error('React runtime was bundled into the client');
  }
  const runtimeImports = Object.values(result.metafile.outputs).flatMap((output) => output.imports);
  if (runtimeImports.some((entry) => !['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/dsh-client-ui-primitives/client'].includes(entry.path))) {
    throw new Error('Client bundle contains a non-baseline external import');
  }
});

await copyFile('src/adapter/engines/agy/mcp/bridge.mjs', 'lib/adapter/engines/agy/mcp/bridge.mjs');
