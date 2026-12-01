// Optional rc.5 CLI launch overlay. Never imported by the team-router plugin or client.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const name = 'team-router-operator-reviewer-probe';
export const inject = ['loader', 'profileContext', 'llm'];
const ttl = 10 * 60_000;
const targets = new Map([
  ['codex', { provider: 'openai-codex', model: 'gpt-6.2-sol', pkg: 'dsh-codex-subscription', version: '3.2.36' }],
  ['acp', { provider: 'antigravity-acp', model: 'gemini-4-hydrogen', pkg: '@morsewayne/dsh-agy-acp', version: '1.1.2' }],
]);
const profileName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const dirOf = id => join(tmpdir(), `dsh-reviewer-probe-${id}`);
const idOf = id => `reviewer-probe-${id}`;
const stop = code => { throw new Error(code); };

/** Only creates a short-lived launch overlay. No DSH boot, credentials, network, or inference. */
export async function prepare(args) {
  const [op, profile, target, confirm] = args;
  if (args.length !== 4 || op !== 'prepare' || !profileName.test(profile ?? '') || !targets.has(target) || confirm !== '--confirm-one-host-stream') {
    stop('Usage: node scripts/reviewer-probe.mjs prepare EXISTING_PROFILE codex|acp --confirm-one-host-stream');
  }
  if (typeof process.getuid !== 'function') stop('A POSIX operator-owned temporary directory is required.');
  const id = randomUUID(), dir = dirOf(id);
  const config = { profile, target, id, expiresAt: Date.now() + ttl };
  await mkdir(dir, { mode: 0o700 });
  const overlay = join(dir, 'once.yml');
  await writeFile(overlay, JSON.stringify([{ insert: [{ id: idOf(id), name: import.meta.url, config }] }]) + '\n', { flag: 'wx', mode: 0o600 });
  return overlay;
}

async function claim(ctx, config) {
  const { profile, target, id, expiresAt } = config;
  if (!targets.has(target) || !uuid.test(id) || !profileName.test(profile) || !Number.isSafeInteger(expiresAt)
    || Date.now() >= expiresAt || expiresAt > Date.now() + ttl || profile !== ctx.profileContext.name) stop('invalid-or-expired-launch');
  // A persisted plugin row or runtime reload cannot mint consent. Only accept the original
  // launcher-provided overlay with these exact arguments. The OS user also owns its private directory.
  const originalPath = join(dirOf(id), 'once.yml');
  const overlays = ctx.profileContext.overlayPaths === undefined ? ctx.profileContext.overlays
    : ctx.profileContext.overlayPaths.includes(originalPath) ? JSON.parse(await readFile(originalPath,'utf8')) : [];
  if (!overlays?.some(p => p.insert?.some(row => row.id === idOf(id) && row.name === import.meta.url
    && row.config?.id === id && row.config.profile === profile && row.config.target === target && row.config.expiresAt === expiresAt))) stop('not-a-launch-overlay');
  const dir = dirOf(id), stat = await lstat(dir);
  if (typeof process.getuid !== 'function' || !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) stop('not-operator-owned');
  // Atomic and permanent for this ticket. Claim *before* discovery; never retry even on failure/crash/HMR.
  await writeFile(join(dir, 'consumed'), 'one host attempt reserved\n', { flag: 'wx', mode: 0o600 });
  return dir;
}

// rc.5 listModels has no signal argument. Stop waiting at the deadline without running a
// continuation on late discovery. The bridge may still finish its own catalogue refresh.
async function waitFor(promise, signal) {
  signal.throwIfAborted();
  let cancel;
  const aborted = new Promise((_resolve, reject) => { cancel = () => reject(new Error('interrupted')); });
  signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', cancel); }
}
const outcomes = new Set(['approved', 'abstained', 'invalid-response', 'prepare-failed', 'stream-failed', 'timeout', 'cancelled']);
function safeResult(target, r) {
  if (!outcomes.has(r?.outcome) || ['prepared', 'streamInvoked', 'responseObserved'].some(k => typeof r[k] !== 'boolean')) stop('invalid-report');
  return { target, outcome: r.outcome, prepared: r.prepared, streamInvoked: r.streamInvoked, responseObserved: r.responseObserved };
}

/** Local invocation boundary. A fixed-data smoke test is NOT an owner attestation or a production reviewer grant. */
export async function runOnce(ctx, config, lifetime, { audit, probe, versions }) {
  const dir = await claim(ctx, config);
  const target = targets.get(config.target), tuple = { provider: target.provider, model: target.model };
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(45_000)]);
  let stage = 'startup', result;
  try {
    signal.throwIfAborted();
    await waitFor(audit(), signal);
    signal.throwIfAborted();
    stage = 'unsupported-installation';
    const activePackage = () => [...ctx.loader.entries()].some(e => e.options.name === target.pkg && e.fiber?.state === 2);
    if (!versions(target) || !activePackage()) stop(stage);
    const llm = ctx.llm;
    const registration = () => llm.registration?.(tuple.provider);
    stage = 'missing-live-route';
    const registered = registration();
    if (!registered?.adapter || !llm.listProviders().some(p => p.id === tuple.provider)) stop(stage);
    stage = 'missing-exact-model';
    // A model list may run bridge discovery; it is NOT a sampled inference. Do not retry or
    // choose a default. If the owner unloads or the registration changes while awaiting, stop.
    const models = await waitFor(llm.listModels(tuple.provider), signal);
    signal.throwIfAborted();
    if (!activePackage() || !models.some(m => m.provider === tuple.provider && m.id === tuple.model) || registration() !== registered) stop(stage);
    if (Date.now() >= config.expiresAt) stop('expired');
    stage = 'probe';
    result = safeResult(tuple, await probe(ctx, tuple, signal));
  } catch {
    // Do not persist provider errors, prompts, completions, account names or URLs. If a
    // function unexpectedly threw during the probe, the stream/charge is UNKNOWN, not false.
    result = { target: tuple, outcome: signal.aborted ? 'interrupted' : stage, attemptedProbe: stage === 'probe' };
  }
  await writeFile(join(dir, 'result.json'), JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
  console.info('[reviewer-probe]', JSON.stringify(result));
  return result;
}

export function apply(ctx, config) {
  const cancellation = new AbortController();
  ctx.effect(() => () => cancellation.abort());
  // Do not await the Loader inside apply(): our own activation is part of its settlement.
  // Use the launcher's installed rc.5 startup audit, like web-app, not a second host.
  void (async () => {
    const host = createRequire(ctx.profileContext.installAnchor);
    const installed = createRequire(join(ctx.profileContext.dir, 'package.json'));
    let runReviewerProbe;
    await runOnce(ctx, config, cancellation.signal, {
      audit: async () => {
        await ctx.loader.await();
        await host('@deepseek-ai/dsh-app-boot').auditStartupEntries(ctx.root, 'reviewer-probe', () => {});
        ({ runReviewerProbe } = await import('../lib/adapter/dsh/reviewed-dispatch.js'));
        if (typeof runReviewerProbe !== 'function') stop('missing-built-probe');
      },
      versions: target => host('@deepseek-ai/dsh-llm/package.json').version === '0.2.2-rc.5'
        && installed(`${target.pkg}/package.json`).version === target.version,
      probe: (...args) => runReviewerProbe(...args),
    });
  })().catch(() => console.warn('[reviewer-probe] Not armed, already consumed, incompatible build, or receipt unavailable. Do not retry.'));
}

if (import.meta.main) {
  try { console.log(await prepare(process.argv.slice(2))); }
  catch (error) { console.error(error?.message?.startsWith('Usage:') ? error.message : 'Could not prepare the one-shot launch overlay.'); process.exitCode = 1; }
}
