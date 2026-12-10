import pkg from '../package.json' with { type: 'json' };
import { copyFile } from 'node:fs/promises';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/ui/client.tsx'],
  outfile: 'lib/client.js',
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/dsh-client-ui-primitives/client'],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory(require){var module={exports:{}};var exports=module.exports;` },
  footer: { js: ';return module.exports;}});' },
  sourcemap: true,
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
