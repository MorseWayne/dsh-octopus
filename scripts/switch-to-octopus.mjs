#!/usr/bin/env node
/**
 * One-click external migration script: switches a local DSH profile from
 * `dsh-team-router` + `@morsewayne/dsh-agy-acp` to unified `dsh-octopus`.
 *
 * - Migrates the plugin ID to `octopus` without reformatting `cordis.patch.yml`
 * - Preserves `~/.dsh/agy-acp/` OAuth accounts & `~/.dsh/storages/team-router/` runs
 * - Creates a timestamped backup and supports `--dry-run` and `--rollback <dir>`
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DSH_HOME = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
const OLD_ROUTER_PKG = 'dsh-team-router';
const OLD_AGY_PKG = '@morsewayne/dsh-agy-acp';
const NEW_PKG = 'dsh-octopus';

function usage() {
  console.log(`Usage:
  ./scripts/switch-to-octopus.mjs [options]

Options:
  --profile <name|path>   Target DSH profile name or directory (default: "web")
  --dry-run               Preview changes without modifying any files
  --build                 Force rebuild dsh-octopus before switching
  --skip-pnpm             Update node_modules symlinks directly without running pnpm
  --rollback <backupDir>  Restore a profile from a backup directory created by this script
  -h, --help              Show this help message`);
}

function parseArgs(argv) {
  const opts = {
    profile: 'web',
    dryRun: false,
    forceBuild: false,
    skipPnpm: false,
    rollbackDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--build') {
      opts.forceBuild = true;
    } else if (arg === '--skip-pnpm') {
      opts.skipPnpm = true;
    } else if (arg === '--profile') {
      opts.profile = argv[++i] ?? '';
      if (!opts.profile) throw new Error('Missing value for --profile');
    } else if (arg === '--rollback') {
      opts.rollbackDir = argv[++i] ?? '';
      if (!opts.rollbackDir) throw new Error('Missing value for --rollback');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function resolveProfileDir(profileArg) {
  if (profileArg.includes('/') || profileArg.includes('\\') || profileArg.startsWith('.')) {
    return path.resolve(profileArg);
  }
  return path.join(DSH_HOME, 'profiles', profileArg);
}

function writeAtomicPreservingMode(targetPath, content, fallbackMode = 0o600) {
  const mode = existsSync(targetPath) ? statSync(targetPath).mode & 0o777 : fallbackMode;
  const tmpPath = `${targetPath}.octo-tmp-${process.pid}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, targetPath);
}

function patchCordisYaml(yamlText) {
  // Use the host's YAML parser. Read expression tags as text, never evaluate them.
  const doc = parseDocument(yamlText, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
    keepSourceTokens: true,
    prettyErrors: false,
  });
  const issue = doc.errors[0] ?? doc.warnings[0];
  if (issue) throw new Error(`Invalid cordis.patch.yml: ${issue.message}`);
  const edits = [];
  let routerPatched = 0;
  let agyDisabled = 0;
  let hasLegacyId = false;
  let hasOctopusId = false;
  let inserted = false;

  // Edit only the scalar spans. Re-serializing a document can change comments,
  // block literals and formatting even on unrelated plugins.
  function replace(node, value) {
    if (!isScalar(node) || node.anchor || node.tag || node.type.startsWith('BLOCK')) {
      throw new Error('Cannot safely rewrite a non-literal plugin field in cordis.patch.yml');
    }
    const [start, end] = node.range;
    const quote = typeof value === 'string' && node.type.startsWith('QUOTE') ? yamlText[start] : '';
    const text = start === end ? ` ${value}${yamlText[end] === '#' ? ' ' : ''}` : `${quote}${value}${quote}`;
    edits.push({ start, end, text });
  }

  function visitRows(rows, isInsert) {
    if (!isSeq(rows)) throw new Error('Expected a plugin list in cordis.patch.yml');
    for (const row of rows.items) {
      if (!isMap(row)) throw new Error('Expected a plugin mapping in cordis.patch.yml');
      if (!isInsert && row.has('insert')) {
        visitRows(row.get('insert', true), true);
        continue;
      }

      const id = row.get('id');
      const name = row.get('name');
      if (isAlias(id) || isAlias(name)) {
        throw new Error('Cannot safely migrate aliased plugin IDs or names in cordis.patch.yml');
      }
      // Only top-level overrides may omit the name assertion.
      const override = !isInsert && !row.has('name');
      const router = name === OLD_ROUTER_PKG || name === NEW_PKG;
      if (isInsert && id === 'octopus' && !router) {
        throw new Error('Conflicting plugin already uses id: octopus in cordis.patch.yml');
      }
      if (id === 'octopus') hasOctopusId = true;
      const before = edits.length;
      if ((id === 'team-router' || id === 'octopus') && (override || router)) {
        if (isInsert && inserted) throw new Error('Conflicting team-router/octopus inserts in cordis.patch.yml');
        if (isInsert) inserted = true;
        if (id === 'team-router') {
          hasLegacyId = true;
          replace(row.get('id', true), 'octopus');
        }
        if (name === OLD_ROUTER_PKG) replace(row.get('name', true), NEW_PKG);
        if (id === 'team-router' || name === OLD_ROUTER_PKG) routerPatched++;
      } else if (id === 'agy-acp' && (override || name === OLD_AGY_PKG) && row.get('disabled') !== true) {
        if (row.has('disabled')) {
          replace(row.get('disabled', true), true);
        } else {
          const start = row.range[0] + (row.flow ? 1 : 0);
          const newline = yamlText.includes('\r\n') ? '\r\n' : '\n';
          const separator = row.flow ? ', ' : newline + ' '.repeat(row.srcToken.indent);
          edits.push({ start, end: start, text: 'disabled: true' + separator });
        }
        agyDisabled++;
      }
      if (before !== edits.length && (rows.anchor || row.anchor)) {
        throw new Error('Cannot safely edit shared plugin rows in cordis.patch.yml');
      }
    }
  }

  if (doc.contents) visitRows(doc.contents, false);
  if (hasLegacyId && hasOctopusId) {
    throw new Error('Conflicting team-router and octopus IDs in cordis.patch.yml. Resolve them before switching.');
  }
  let text = yamlText;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  }
  return { text, routerPatched, agyDisabled, inserted };
}

function patchProfilePackageJson(rawJson, inserted) {
  const pkg = JSON.parse(rawJson);
  const changes = [];

  pkg.dependencies ??= {};
  if (typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)) {
    throw new Error('Expected a dependencies object in profile package.json');
  }
  for (const name of [OLD_ROUTER_PKG, OLD_AGY_PKG]) {
    if (Object.hasOwn(pkg.dependencies, name)) {
      delete pkg.dependencies[name];
      changes.push(`dependencies: removed "${name}"`);
    }
  }
  const targetLink = `link:${REPO_DIR}`;
  if (pkg.dependencies[NEW_PKG] !== targetLink) {
    pkg.dependencies[NEW_PKG] = targetLink;
    changes.push(`dependencies: set "${NEW_PKG}": "${targetLink}"`);
  }

  const bundles = pkg?.dsh?.profile?.bundles;
  if (Array.isArray(bundles)) {
    // A manual insert already registers the plugin. Loading its bundle as
    // well would mount a second entry with the same settings namespace.
    const registrations = bundles.filter(item => item === NEW_PKG || item === OLD_ROUTER_PKG);
    if (registrations.length > 1 || (inserted && registrations.includes(NEW_PKG))) {
      throw new Error('Conflicting dsh-team-router/dsh-octopus registrations. Check dsh.profile.bundles and cordis.patch.yml.');
    }
    const nextBundles = [];
    for (const item of bundles) {
      if (item === OLD_AGY_PKG || (inserted && item === OLD_ROUTER_PKG)) {
        changes.push(`dsh.profile.bundles: removed "${item}"`);
      } else if (item === OLD_ROUTER_PKG) {
        nextBundles.push(NEW_PKG);
        changes.push(`dsh.profile.bundles: replaced "${OLD_ROUTER_PKG}" -> "${NEW_PKG}"`);
      } else {
        nextBundles.push(item);
      }
    }
    if (!inserted && !nextBundles.includes(NEW_PKG)) {
      nextBundles.push(NEW_PKG);
      changes.push(`dsh.profile.bundles: added "${NEW_PKG}"`);
    }
    pkg.dsh.profile.bundles = nextBundles;
  }

  return { text: changes.length ? `${JSON.stringify(pkg, null, 2)}\n` : rawJson, changes };
}

function buildChildEnv() {
  const nodeBinDir = path.dirname(process.execPath);
  const currentPath = process.env.PATH || '';
  const parts = currentPath.split(path.delimiter).filter(Boolean);
  if (!parts.includes(nodeBinDir)) {
    parts.unshift(nodeBinDir);
  }
  return { ...process.env, PATH: parts.join(path.delimiter) };
}

function removeLinkOrDirIfPresent(targetPath) {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || st.isFile()) {
      unlinkSync(targetPath);
      return true;
    }
    if (st.isDirectory()) {
      rmSync(targetPath, { recursive: true, force: true });
      return true;
    }
  } catch {
    // does not exist
  }
  return false;
}

function hasPathEntry(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function syncManagedNodeModulesLinks(profileDir) {
  const nmDir = path.join(profileDir, 'node_modules');
  mkdirSync(nmDir, { recursive: true });
  const pkg = JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
  const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};

  for (const pkgName of [OLD_ROUTER_PKG, OLD_AGY_PKG, NEW_PKG]) {
    const linkPath = path.join(nmDir, ...pkgName.split('/'));
    removeLinkOrDirIfPresent(linkPath);
    const spec = typeof deps[pkgName] === 'string' ? deps[pkgName] : '';
    if (spec.startsWith('link:')) {
      const rawTarget = spec.slice('link:'.length);
      const targetDir = path.resolve(profileDir, rawTarget);
      const linkParent = path.dirname(linkPath);
      mkdirSync(linkParent, { recursive: true });
      const relTarget = path.relative(linkParent, targetDir);
      symlinkSync(relTarget, linkPath, 'dir');
    }
  }
}

function resolveBackupParentDir(profileDir) {
  const managedProfilesRoot = path.join(DSH_HOME, 'profiles') + path.sep;
  if (profileDir.startsWith(managedProfilesRoot)) {
    return path.join(DSH_HOME, 'backups');
  }
  return path.dirname(profileDir);
}

function runRollback(profileDir, rollbackArg, opts) {
  const backupDir = path.resolve(rollbackArg);
  if (!existsSync(backupDir)) {
    throw new Error(`Backup directory not found: ${backupDir}`);
  }
  for (const file of ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml']) {
    const src = path.join(backupDir, file);
    const dst = path.join(profileDir, file);
    if (existsSync(src)) {
      const mode = statSync(src).mode & 0o777;
      copyFileSync(src, dst);
      chmodSync(dst, mode);
      console.log(`[rollback] restored ${dst}`);
    }
  }
  let syncedViaPnpm = false;
  if (!opts.skipPnpm && existsSync(path.join(profileDir, 'pnpm-lock.yaml'))) {
    try {
      execFileSync('pnpm', ['install', '--prefer-offline'], {
        cwd: profileDir,
        stdio: 'inherit',
        env: buildChildEnv(),
      });
      syncedViaPnpm = true;
    } catch {
      console.warn('[rollback] pnpm install failed; falling back to direct symlink restoration.');
    }
  }
  if (!syncedViaPnpm) {
    syncManagedNodeModulesLinks(profileDir);
  } else {
    const restored = JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
    if (!restored.dependencies?.[NEW_PKG]) {
      removeLinkOrDirIfPresent(path.join(profileDir, 'node_modules', NEW_PKG));
    }
  }
  console.log('\nRollback complete. Restart DSH to load the restored configuration.');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const profileDir = resolveProfileDir(opts.profile);

  if (opts.rollbackDir) {
    runRollback(profileDir, opts.rollbackDir, opts);
    return;
  }

  console.log(`=== DSH Octopus Profile Switcher ===`);
  console.log(`Repository : ${REPO_DIR}`);
  console.log(`Profile    : ${profileDir}`);
  console.log(`Mode       : ${opts.dryRun ? 'DRY-RUN (no files will be modified)' : 'APPLY'}\n`);

  const repoPkg = JSON.parse(readFileSync(path.join(REPO_DIR, 'package.json'), 'utf8'));
  if (repoPkg.name !== NEW_PKG) {
    throw new Error(`Expected repository package name "${NEW_PKG}", found "${repoPkg.name}"`);
  }

  const pkgPath = path.join(profileDir, 'package.json');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  if (!existsSync(pkgPath)) {
    throw new Error(`Profile package.json not found: ${pkgPath}`);
  }

  const rawPkg = readFileSync(pkgPath, 'utf8');
  const hasPatchFile = existsSync(patchPath);
  const rawPatch = hasPatchFile ? readFileSync(patchPath, 'utf8') : '';
  const patchResult = hasPatchFile ? patchCordisYaml(rawPatch) : { text: '', routerPatched: 0, agyDisabled: 0 };
  const pkgResult = patchProfilePackageJson(rawPkg, patchResult.inserted);

  const requiredArtifacts = [
    path.join(REPO_DIR, 'lib', 'index.js'),
    path.join(REPO_DIR, 'lib', 'client.js'),
    path.join(REPO_DIR, 'lib', 'adapter', 'engines', 'agy', 'mcp', 'bridge.mjs'),
  ];
  const needsBuild = opts.forceBuild || requiredArtifacts.some((p) => !existsSync(p));
  if (needsBuild) {
    if (opts.dryRun) {
      console.log(`[dry-run] Would run \`npm run build\` in ${REPO_DIR}`);
    } else {
      console.log(`[1/5] Building ${NEW_PKG}@${repoPkg.version}...`);
      execFileSync('npm', ['run', 'build'], {
        cwd: REPO_DIR,
        stdio: 'inherit',
        env: buildChildEnv(),
      });
    }
  } else {
    console.log(`[1/5] Build artifacts verified (${NEW_PKG}@${repoPkg.version}).`);
  }

  console.log(`[2/5] Planned profile updates:`);
  if (pkgResult.changes.length === 0) {
    console.log(`  - package.json: already up to date`);
  } else {
    for (const c of pkgResult.changes) console.log(`  - package.json: ${c}`);
  }
  if (hasPatchFile) {
    console.log(
      `  - cordis.patch.yml: ${
        patchResult.routerPatched > 0
          ? `updated ${patchResult.routerPatched} plugin row(s) for id: octopus (${NEW_PKG})`
          : 'no plugin ID or package changes needed'
      }${patchResult.agyDisabled > 0 ? `, disabled ${patchResult.agyDisabled} standalone agy-acp row(s)` : ''}`,
    );
  }

  if (opts.dryRun) {
    console.log(`\n[dry-run] Finished preview. Re-run without --dry-run to apply.`);
    return;
  }

  const nmOctoDir = path.join(profileDir, 'node_modules', NEW_PKG);
  const alreadyLinkedCleanly =
    existsSync(path.join(nmOctoDir, 'package.json')) &&
    realpathSync(nmOctoDir) === realpathSync(REPO_DIR) &&
    !hasPathEntry(path.join(profileDir, 'node_modules', OLD_ROUTER_PKG)) &&
    !hasPathEntry(path.join(profileDir, 'node_modules', '@morsewayne', 'dsh-agy-acp'));

  if (pkgResult.text === rawPkg && (!hasPatchFile || patchResult.text === rawPatch) && alreadyLinkedCleanly) {
    console.log(`\n[3/5] Profile is already switched to ${NEW_PKG}@${repoPkg.version} — no manifest or symlink changes needed.`);
    console.log(`Next step: restart your DSH Web / CLI service if you rebuilt ${NEW_PKG}.`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(
    resolveBackupParentDir(profileDir),
    `octopus-switch-${path.basename(profileDir)}-${stamp}`,
  );
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  for (const file of ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml']) {
    const src = path.join(profileDir, file);
    if (existsSync(src)) {
      const dst = path.join(backupDir, file);
      copyFileSync(src, dst);
      chmodSync(dst, statSync(src).mode & 0o777);
    }
  }
  console.log(`[3/5] Backed up profile manifests to: ${backupDir}`);

  if (pkgResult.text !== rawPkg) {
    writeAtomicPreservingMode(pkgPath, pkgResult.text);
  }
  if (hasPatchFile && patchResult.text !== rawPatch) {
    writeAtomicPreservingMode(patchPath, patchResult.text);
  }

  console.log(`[4/5] Linking ${NEW_PKG} into profile node_modules...`);
  let linkedViaPnpm = false;
  if (!opts.skipPnpm && existsSync(path.join(profileDir, 'pnpm-lock.yaml'))) {
    try {
      execFileSync('pnpm', ['install', '--prefer-offline'], {
        cwd: profileDir,
        stdio: 'inherit',
        env: buildChildEnv(),
      });
      linkedViaPnpm = true;
    } catch (err) {
      console.warn(`  pnpm install warning (${err instanceof Error ? err.message : String(err)}); falling back to direct symlink update.`);
    }
  }
  if (!linkedViaPnpm) {
    syncManagedNodeModulesLinks(profileDir);
  } else {
    // Ensure no stale dsh-team-router or @morsewayne/dsh-agy-acp symlink lingers
    removeLinkOrDirIfPresent(path.join(profileDir, 'node_modules', OLD_ROUTER_PKG));
    removeLinkOrDirIfPresent(path.join(profileDir, 'node_modules', '@morsewayne', 'dsh-agy-acp'));
  }

  const linkedPkgPath = path.join(profileDir, 'node_modules', NEW_PKG, 'package.json');
  if (!existsSync(linkedPkgPath)) {
    syncManagedNodeModulesLinks(profileDir);
  }
  const linkedPkg = JSON.parse(readFileSync(linkedPkgPath, 'utf8'));
  if (linkedPkg.name !== NEW_PKG || realpathSync(path.join(profileDir, 'node_modules', NEW_PKG)) !== realpathSync(REPO_DIR)) {
    throw new Error(`Verification failed: ${linkedPkgPath} does not resolve to ${REPO_DIR}`);
  }
  const accountsFile = [
    path.join(DSH_HOME, 'storages', 'octopus', 'agy-acp', 'accounts.json'),
    path.join(DSH_HOME, 'agy-acp', 'accounts.json'),
  ].find(existsSync);
  const accountsNote = accountsFile
    ? `found ${accountsFile} (unchanged)`
    : 'no file found at default locations (login status not checked)';

  console.log(`[5/5] Verification passed!`);
  console.log(`  - Linked bundle : ${NEW_PKG}@${linkedPkg.version} -> ${REPO_DIR}`);
  console.log(`  - AGY accounts  : ${accountsNote}`);
  console.log(`  - Rollback cmd  : ${path.join(REPO_DIR, 'scripts', 'switch-to-octopus.mjs')} --profile ${JSON.stringify(opts.profile)} --rollback ${JSON.stringify(backupDir)}`);
  console.log(`\nNext step: restart your DSH Web / CLI service now — "Octopus" will appear in the left sidebar!`);
}

main();
