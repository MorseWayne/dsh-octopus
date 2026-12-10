import { registerHooks } from 'node:module';

// This preload is staged next to the packed host's test/ and node_modules/.
// Route test imports to the shipped JS without copying checkout sources.
const tests = new URL('./test/', import.meta.url).href;
const lib = new URL('./node_modules/dsh-octopus/lib/', import.meta.url);
const publicModules = new Map([
  ['index', 'dsh-octopus'],
  ['core/categories', 'dsh-octopus/categories'],
  ['core/active-registry', 'dsh-octopus/active-registry'],
  ['core/routing-policy', 'dsh-octopus/routing-policy'],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const match = context.parentURL?.startsWith(tests) && /^\.\.\/src\/(.+)\.ts$/.exec(specifier);
    if (!match) return nextResolve(specifier, context);
    const id = match[1];
    return nextResolve(publicModules.get(id) ?? new URL(`${id}.js`, lib).href, context);
  },
});
