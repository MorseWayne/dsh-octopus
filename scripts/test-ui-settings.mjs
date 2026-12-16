import pkg from '../package.json' with { type: 'json' };
// Run from any cwd: node scripts/test-ui-settings.mjs
// Requires the existing esbuild dependency, a local DSH Web npm installation
// (override DSH_INSTALL_DIR), and installed Chromium (override DTR_TEST_CHROME).
// No production server, settings files, lib build, or package installs are involved.
// Set DTR_TEST_SCREENSHOTS=1 to retain Chinese desktop and mobile preview PNGs in a new temp directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { build } from 'esbuild';

const selected = process.env.DTR_TEST_SCENARIOS?.split(',').map(s => s.trim()).filter(Boolean);
if (selected) assert(selected.length, 'DTR_TEST_SCENARIOS must select at least one scenario');

const repo = fileURLToPath(new URL('../', import.meta.url));

async function executable(names) {
  for (const name of names) {
    for (const path of name.includes('/') || isAbsolute(name)
      ? [resolve(name)] : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, name))) {
      try { await access(path, constants.X_OK); return path; } catch { /* try next */ }
    }
  }
  return undefined;
}

const dsh = await executable(['dsh']);
const cli = process.env.DSH_INSTALL_DIR || (dsh && dirname(dirname(await realpath(dsh))));
assert(cli, 'No installed DSH found; point DSH_INSTALL_DIR to the @deepseek-ai/dsh package');
const fromDsh = createRequire(join(resolve(cli), 'package.json'));
assert.equal(fromDsh('./package.json').version, pkg.engines.dsh, 'Expected the declared DSH Web host');
const renderer = dirname(fromDsh.resolve('@deepseek-ai/dsh-client-ui-react/client'));
const themes = dirname(fromDsh.resolve('@deepseek-ai/dsh-client-ui-theme/package.json'));
const theme = (await Promise.all(['base.css', 'design-platform.css'].map(file => readFile(join(themes, 'src', 'styles', file), 'utf8')))).join('\n');
assert(!/@import\b|\burl\s*\(|<\/style/i.test(theme), 'The offline theme must not load any external resources');
const chrome = await executable(process.env.DTR_TEST_CHROME ? [process.env.DTR_TEST_CHROME] : ['google-chrome', 'chromium', 'chromium-browser']);
assert(chrome, 'Use an already installed Chromium via DTR_TEST_CHROME; no browser was run');
const chromeEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_RUNTIME_DIR', 'TZ']
  .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));

// DSH ships its browser React and ReactDOM in the shared UI React plugin, not as
// standalone packages. Recover only the matching React/ReactDOM/scheduler CJS
// modules from the installed source map; do not boot or contact the Web shell.
const modules = new Map();
for (const file of (await readdir(renderer)).filter(name => /^client\.react.*\.js\.map$/.test(name))) {
  const { sources, sourcesContent } = JSON.parse(await readFile(join(renderer, file), 'utf8'));
  for (const [index, source] of sources.entries()) {
    const id = /(?:^|\/)node_modules\/((?:react|react-dom|scheduler)\/.+\.js)$/.exec(source)?.[1];
    const content = sourcesContent?.[index];
    if (id && content) modules.set(id, content);
  }
}
assert(modules.has('react-dom/client.js') && modules.has('react/jsx-runtime.js'),
  'Installed DSH UI React plugin lacks the expected React CJS source map; no real-DOM test was run');
const react = (await build({
  stdin: { contents: `globalThis.dtrTestRuntime = {
    react: require('react'), 'react/jsx-runtime': require('react/jsx-runtime'), dom: require('react-dom/client'), 'react-dom/client': require('react-dom/client'), 'react-dom': require('react-dom'),
  };` },
  bundle: true, write: false, target: 'es2022', platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'installed-dsh-react', setup(build) {
    build.onResolve({ filter: /.*/ }, ({ path, importer }) => {
      const id = path.startsWith('./') ? posix.join(posix.dirname(importer), path)
        : ['react', 'react-dom', 'scheduler'].includes(path) ? `${path}/index.js` : `${path}.js`;
      assert(modules.has(id), 'Missing module from the host renderer: ' + id);
      return {path:id, namespace:'dsh-react'};
    });
    build.onLoad({ filter: /.*/, namespace: 'dsh-react' }, ({ path }) => ({ contents: modules.get(path), loader: 'js' }));
  } }],
})).outputFiles[0].text;

// Keep the same CJS external/runtime contract as scripts/build-client.mjs;
// build the source in memory rather than using or regenerating a stale lib.
const client = (await build({
  absWorkingDir: repo, entryPoints: ['src/ui/client.tsx'], bundle: true, write: false,
  platform: 'browser', format: 'cjs', target: 'es2022',
  // file: and srcdoc have opaque origins. Only this test bundle sees the fixture's
  // web origin. Production URL validation and the offline CSP stay intact.
  define: { 'document.baseURI': 'window.dtrBase', 'location.origin': 'window.dtrOrigin', 'window.location.origin': 'window.dtrOrigin' },
  external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom'],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory(require){var module={exports:{}};var exports=module.exports;` },
  footer: { js: ';return module.exports;}});' },
})).outputFiles[0].text;
const fixture = (await build({
  absWorkingDir: repo, entryPoints: ['test/ui-flow-settings.browser.ts'], bundle: true, write: false,
  platform: 'browser', format: 'iife', target: 'es2022', globalName: 'dtrTestFixture',
})).outputFiles[0].text;
const inline = source => source.replace(/<\/script/gi, '<\\/script');
const policy = "default-src 'none'; connect-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
// Only the attachment fixture renders inline thumbnails. Keep all network requests blocked.
const pagePolicy = scenario => scenario.startsWith('accounts-native-login') ? policy + '; img-src data:' : policy;
const page = scenario => `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${pagePolicy(scenario)}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>${theme}</style>
<style>
  html { font-size: 16px; }
  body { margin: 0; font: 14px var(--dsw-font-family); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
  #fixture { max-width: ${scenario === 'medium' ? 619 : ['wide', 'atlas-preview'].includes(scenario) ? 1080 : 780}px; margin-inline: auto; padding: 12px; }
  ${scenario.startsWith('accounts-opencode-picker') ? `
    /* Keep the screenshot viewport fixed. Only the settings pane scrolls. */
    html, body { height: 100%; overflow: hidden; }
    #fixture { box-sizing: border-box; height: 100%; overflow: auto; overflow-anchor: none; max-width: 980px; }
    .oct-sel-menu { animation: none !important; }
  ` : ''}
  #result { display: none; }
</style></head><body${['narrow', 'work-style-preview', 'accounts-providers-preview', 'accounts-native-text-preview', 'accounts-native-login-narrow', 'accounts-native-login-preview'].includes(scenario) ? ' data-ds-dark-theme' : ''}><div id="fixture"></div><pre id="result"></pre>
<script>${inline(react)}</script>
<script>${inline(fixture)}</script>
<script>window.__ModuleLoader__ = { load(entry) { window.dtrTestClient = entry; } };</script>
<script>
  window.dtrOrigin = ${JSON.stringify(scenario === 'accounts-http' || scenario === 'accounts-native-login'
    ? 'http://192.168.1.50:3080' : 'https://settings.test')};
  window.dtrBase = window.dtrOrigin + '/';
</script>
<script>${inline(client)}</script>
<script>dtrTestFixture.run(${JSON.stringify(scenario)});</script></body></html>`;
// Chromium headless clamps non-emulated top-level windows to 500px. A 360px
// srcdoc frame supplies a genuine viewport for media queries and popover layout.
const wideFrames = new Set(['accounts-preview','accounts-providers-preview','accounts-native-text-preview','accounts-native-login-preview']);
const framedPage = scenario => `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${pagePolicy(scenario)}; frame-src about:">
<style>body { margin: 0; } #result { display: none; } iframe { display:block; margin-inline:auto; border:0; }</style>
<iframe title="Settings viewport" id="preview" style="${wideFrames.has(scenario) ? 'width:1080px;height:920px' : 'width:360px;height:690px'}"></iframe><pre id="result"></pre>
<script>
  const frame = document.getElementById('preview');
  window.addEventListener('message', event => {
    if (event.source === frame.contentWindow && typeof event.data === 'string' && /^[0-9a-f]+$/.test(event.data)) {
      document.getElementById('result').textContent = event.data;
    }
  });
  frame.srcdoc = ${JSON.stringify(page(scenario)).replace(/</g, '\\u003c')};
</script>`;

// A DOM result alone cannot detect an empty compositor frame. Check the actual
// menu area in Chromium's 8-bit RGB(A) PNG for text contrast along scanlines.
function assertPaintedPicker(png, rect, framed) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const stride = png[25] === 6 ? 4 : 3;
  assert(png[24] === 8 && [2,6].includes(png[25]) && png[28] === 0, 'Unexpected screenshot format');
  const left = Math.ceil(rect.x + (framed ? (width - 360) / 2 : 0)) + 5;
  const right = left + Math.floor(rect.width) - 10;
  const top = Math.ceil(rect.y) + 5, bottom = top + Math.floor(rect.height) - 10;
  assert(left >= 0 && right <= width && top >= 0 && bottom <= height, 'Picker outside the captured frame');
  const chunks = [];
  for (let pos = 8; pos < png.length;) {
    const size = png.readUInt32BE(pos);
    if (png.toString('ascii',pos+4,pos+8) === 'IDAT') chunks.push(png.subarray(pos+8,pos+8+size));
    pos += 12 + size;
  }
  const pixels = inflateSync(Buffer.concat(chunks));
  const green = new Uint8Array(width);
  let textLines = 0;
  for (let y = 0; y < bottom; ++y) {
    const start = y * (1 + width * stride), filter = pixels[start];
    let diagonal = 0, edges = 0;
    for (let x = 0; x < right; ++x) {
      const a = green[x-1] ?? 0, b = green[x], c = diagonal;
      const pa = Math.abs(b-c), pb = Math.abs(a-c), pc = Math.abs(a+b-2*c);
      const predictor = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a+b)>>1
        : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      green[x] = pixels[start + 2 + x*stride] + predictor;
      if (x >= left && Math.abs(green[x]-a) > 32) edges++;
      diagonal = b;
    }
    if (y >= top && edges >= 12) textLines++;
  }
  assert(textLines >= 12, 'Picker screenshot is blank or missing readable model rows');
}

const scratch = await mkdtemp(join(tmpdir(), 'dtr-ui-flow-'));
try {
  const previews = process.env.DTR_TEST_SCREENSHOTS === '1' ? await mkdtemp(join(tmpdir(), 'dtr-ui-previews-')) : undefined;
  const browsers = [
    { scenario: 'wide', window: '1300,900' },
    { scenario: 'desktop', window: '960,850' },
    { scenario: 'medium', window: '960,850' },
    { scenario: 'narrow', window: '960,920' },
    { scenario: 'paired', window: '960,900' },
    { scenario: 'availability', window: '960,850' },
    { scenario: 'legacy', window: '960,850' },
    { scenario: 'shared', window: '1100,920' },
    { scenario: 'guard', window: '960,850' },
    { scenario: 'accounts-signed-only', window: '1100,940' },
    { scenario: 'accounts-native-text', window: '1100,940' },
    { scenario: 'accounts-native-text-narrow', window: '960,920' },
    { scenario: 'accounts-native-login', window: '1100,940' },
    { scenario: 'accounts-native-login-narrow', window: '960,920' },
    { scenario: 'accounts-first', window: '1100,940' },
    { scenario: 'accounts-verify', window: '1100,940' },
    { scenario: 'accounts', window: '1100,940' },
    { scenario: 'accounts-http', window: '960,850' },
    { scenario: 'accounts-narrow', window: '960,920' },
    ...(!previews ? [] : [
      { scenario: 'accounts-preview', window: '1100,1080', png: join(previews, 'accounts-preview.png') },
      { scenario: 'accounts-providers-preview', window: '1100,1080', png: join(previews, 'accounts-providers.png') },
      { scenario: 'accounts-native-text-preview', window: '1100,1080', png: join(previews, 'native-text.png') },
      { scenario: 'accounts-native-text-mobile-preview', window: '960,920', png: join(previews, 'native-text-mobile.png') },
      { scenario: 'accounts-native-login-preview', window: '1100,1080', png: join(previews, 'native-login.png') },
      { scenario: 'accounts-native-login-mobile-preview', window: '960,920', png: join(previews, 'native-login-mobile.png') },
      { scenario: 'accounts-mobile-preview', window: '960,920', png: join(previews, 'accounts-mobile-preview.png') },
      { scenario: 'accounts-opencode-picker-preview', window: '1280,1050', png: join(previews, 'opencode-picker.png') },
      { scenario: 'accounts-opencode-picker-mobile-preview', window: '960,920', png: join(previews, 'opencode-picker-mobile.png') },
      { scenario: 'accounts-opencode-access-mobile-preview', window: '960,920', png: join(previews, 'opencode-access-mobile.png') },
      { scenario: 'routing-preview', window: '1300,1220', png: join(previews, 'routing-preview.png') },
      { scenario: 'picker-preview', window: '1120,1080', png: join(previews, 'picker-preview.png') },
      { scenario: 'work-style-preview', window: '1100,940', png: join(previews, 'work-style.png') },
      { scenario: 'work-style-mobile-preview', window: '960,920', png: join(previews, 'work-style-mobile.png') },
    ]),
  ];
  if (selected) {
    for (const name of selected) assert(browsers.some(b => b.scenario === name), 'Unknown scenario ' + name);
  }
  const scenarios = browsers.filter(b => !selected || selected.includes(b.scenario));
  assert(scenarios.length, 'No browser scenarios to run');
  const version = spawnSync(chrome, ['--version'], { env: chromeEnv, encoding: 'utf8', timeout: 5_000 });
  assert.equal(version.status, 0, version.error?.message ?? version.stderr);
  console.log(`${version.stdout.trim()} | offline settings.section fixture`);
  let failed = false;
  for (const { scenario, window, png } of scenarios) {
    const html = join(scratch, `${scenario}.html`);
    const framed = wideFrames.has(scenario) || ['narrow','accounts-narrow','accounts-native-text-narrow','accounts-native-login-narrow'].includes(scenario) || scenario.endsWith('-mobile-preview');
    await writeFile(html, framed ? framedPage(scenario) : page(scenario));
    const url = pathToFileURL(html);
    const result = spawnSync(chrome, [
      '--headless', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--disable-extensions', '--metrics-recording-only', '--no-first-run', '--no-default-browser-check',
      '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-smooth-scrolling', '--run-all-compositor-stages-before-draw',
      ...(scenario.startsWith('accounts-opencode-picker') ? ['--force-device-scale-factor=1'] : []),
      '--dump-dom', '--virtual-time-budget=12000', `--window-size=${window}`,
      ...(png ? [`--screenshot=${png}`] : []),
      `--user-data-dir=${join(scratch, scenario)}`, url.href,
    ], { env: chromeEnv, encoding: 'utf8', timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
    if (result.status !== 0 || result.error) {
      console.error(`${scenario}: Chromium failed (${result.error?.message ?? result.status})\n${result.stderr}`);
      failed = true;
      if (/Operation not permitted|No usable sandbox/i.test(result.stderr ?? '')) break;
      continue;
    }
    // Browser emits ASCII-only hex to avoid HTML escaping and avoid scraping markup as a success condition.
    const data = result.stdout.match(/<pre id="result">([0-9a-f]+)<\/pre>/)?.[1];
    if (!data) {
      console.error(`${scenario}: no assertion result from the browser\n${result.stderr}`);
      failed = true;
      continue;
    }
    const report = JSON.parse(Buffer.from(data, 'hex').toString());
    assert.match(report.react ?? '', /^19\.3\./, 'Expected shared React 19.3');
    assert.equal(report.renderer, report.react, 'Expected matching host ReactDOM renderer');
    if (report.ok) assert(Array.isArray(report.steps) && report.steps.length, scenario + ': no completed assertion steps');
    if (report.ok && png) {
      await access(png, constants.R_OK);
      if (scenario.startsWith('accounts-opencode-picker')) {
        try { assertPaintedPicker(await readFile(png), report.picker, framed); }
        catch (error) { report.ok = false; report.error = `${error.message} · ${png}`; }
      }
    }
    if (!report.ok) failed = true;
    console[report.ok ? 'log' : 'error'](`${scenario}: ${report.ok ? 'PASS' : 'FAIL'} (React ${report.react}, viewport ${report.viewport})`);
    for (const step of report.steps) console.log(`  ${step}`);
    if (report.error) console.error(report.error);
    if (report.ok && png) console.log(`  Offline preview: ${png}`);
  }
  if (failed) process.exitCode = 1;
} finally {
  // mkdtemp returns our verified absolute, uniquely owned directory.
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
