// Run the production validation pipeline on a disposable copy of a source directory.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { checkDirectoryAgainstCommit } from '../src/adapter/dsh/local-agent-worktree.ts';

const source = realpathSync(resolve(process.argv[2] ?? '.'));
const target = resolve(process.argv[3] ?? (existsSync(join(source, '.git')) ? source : process.cwd()));
const git = (...args) => execFileSync('git', ['-C', target, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const repo = git('rev-parse', '--show-toplevel');
const head = git('rev-parse', '--verify', 'refs/heads/main');
const temp = mkdtempSync(join(tmpdir(), 'octopus-check-directory-'));
try {
  const checkout = join(temp, 'candidate');
  cpSync(source, checkout, { recursive: true, verbatimSymlinks: true,
    filter: path => basename(path) !== '.git' && !(path === join(source, 'node_modules') && (source === repo || lstatSync(path).isSymbolicLink())) });
  const checks = await checkDirectoryAgainstCommit(checkout, repo, head, new AbortController().signal);
  console.log(JSON.stringify({ targetCommit: head, checks, spotCheck: checks.some(c => c.status === 'unverified') }, null, 2));
  if (checks.some(c => c.status === 'regression')) process.exitCode = 1;
} finally { rmSync(temp, { recursive: true, force: true }); }
