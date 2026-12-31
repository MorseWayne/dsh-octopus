import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { SessionSummary } from '../../../core/agent-sessions.ts';
import { hasCheckoutBackups, isMergeOid, pendingPublication, type ResidualBranch } from '../../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from '../local-agent-tracker.ts';
import { directoryIdentity, runNativeGit } from './git-primitives.ts';
import { assertSoleBranchCheckout, reserveCleanup } from './manual-ops.ts';

const hash = (...fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const managed = /^(octopus|team-router)\/lar-[a-f0-9]{12}$/;
const git = async (repo: string, ...args: string[]) => (await runNativeGit(repo, args)).stdout;
type Authorize = (row: SessionSummary) => Promise<() => void>;
type Candidate = { item: ResidualBranch; owner?: SessionSummary; common: string };

// A detached checkout may still reserve its branch for a rebase or bisect.
// Fail closed on incomplete or redirected administration directories.
export function gitWorktreesIdle(common: string, prepared = false, admin = common) {
  const linked = join(common, 'worktrees');
  const dirs = [common];
  if (lstatSync(linked, { throwIfNoEntry: false })) {
    if (realpathSync.native(linked) !== linked) return false;
    for (const name of readdirSync(linked)) dirs.push(join(linked, name));
  }
  return dirs.every(dir => realpathSync.native(dir) === dir &&
    // Verifying the checked-out target in update-ref also reserves its HEAD.
    [...(prepared && dir === admin ? [] : ['HEAD.lock']), 'rebase-apply', 'rebase-merge', 'BISECT_START', 'sequencer', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']
      .every(name => !lstatSync(join(dir, name), { throwIfNoEntry: false })));
}

async function inspectRepository(repoRoot: string, common: string, roots: Set<string>, rows: SessionSummary[],
  tracker: LocalAgentRunTracker, base: string, incomplete: boolean) {
  const refs = new Map<string, string>();
  const symbolic = new Set<string>();
  const [listing, worktrees] = await Promise.all([
    git(repoRoot, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads/'),
    git(repoRoot, 'worktree', 'list', '--porcelain', '-z'),
  ]);
  for (const line of listing.split('\n')) {
    if (!line) continue;
    const [ref, oid, sym] = line.split('\0');
    if (!ref?.startsWith('refs/heads/') || !isMergeOid(oid)) throw new Error('invalid_ref');
    refs.set(ref.slice(11), oid);
    if (sym) symbolic.add(ref.slice(11));
  }
  const checkouts = worktrees.split('\0\0').filter(Boolean).map(row => row.split('\0'));
  const ready = !incomplete && gitWorktreesIdle(common);
  const result: Candidate[] = [];
  const comparisons = new Map<string, ResidualBranch['comparison']>();
  const contained = new Map<string, Set<string>>();
  const project = rows.filter(r => !!r.project && roots.has(r.project));
  for (const [branch, head] of refs) {
    if (!branch.startsWith('octopus/') && !branch.startsWith('team-router/')) continue;
    const registrations = checkouts.filter(fields => fields.includes('branch refs/heads/' + branch));
    const checkout = registrations[0]?.[0]?.slice('worktree '.length);
    const expected = join(base, basename(branch));
    if (checkout === expected && existsSync(expected) && registrations.length === 1 &&
        !registrations[0]!.some(v => v.startsWith('locked'))) continue;
    const id = hash(common, branch);
    const item: ResidualBranch = { id, repoRoot, branch, head, state: 'unknown', ...(checkout && { checkout }) };
    const candidate: Candidate = { item, common };
    result.push(candidate);
    if (registrations.length) {
      item.state = registrations.some(row => row.some(v => v.startsWith('locked'))) ? 'locked'
        : checkout && !existsSync(checkout) ? 'registration_missing' : 'checked_out';
      continue;
    }
    const owners = project.filter(r => r.branch === branch && r.worktreeStatus !== 'handed_off');
    if (owners.length > 1) { item.state = 'shared'; continue; }
    const row = owners[0];
    if (row) item.runId = row.runId;
    if (!ready || !managed.test(branch) || symbolic.has(branch) || lstatSync(expected, { throwIfNoEntry: false }) ||
        checkouts.some(r => r[0] === 'worktree ' + expected) || project.some(r => r.live || r.pending)) {
      item.state = 'protected';
      continue;
    }
    let tree;
    try { tree = row && tracker.sessionWorktree(row.runId); } catch { continue; }
    if (row && (!tree || row.archived || row.recovery || tree.branch !== branch || tree.path !== expected ||
        tree.repoRoot !== row.project || !tree.directoryIdentity || tree.handedOffToRunId ||
        tree.agentMerge?.cleanup === 'partial' || tree.acknowledgedWithoutProof || tree.agentMerge?.revertedBy ||
        tree.agentMerge?.outcome === 'ai_covered' || pendingPublication(tree) || hasCheckoutBackups(tree) ||
        tracker.hasWorktreeReader(row.runId, tree.path))) { item.state = 'protected'; continue; }
    const target = (tree?.agentMerge?.targetBranch ?? tree?.baseBranch ?? (refs.has('main') ? 'main' : 'master'))
      .replace(/^refs\/heads\//, '');
    const targetHead = refs.get(target);
    if (!targetHead || target === branch || symbolic.has(target) || /^(octopus|team-router)\//.test(target)) continue;
    item.target = target;
    item.targetHead = targetHead;
    if (tree && head !== (tree.mergedSourceCommit ?? tree.baselineCommit ?? tree.baseCommit)) {
      item.state = 'changed'; continue;
    }
    // Classify a whole target together. Several task refs often share a
    // single workspace baseline. Pin the target OID, not the moving name.
    let merged = contained.get(targetHead);
    if (!merged) {
      const output = await git(repoRoot, 'for-each-ref', '--merged=' + targetHead,
        '--format=%(refname)%00%(objectname)', 'refs/heads/octopus/', 'refs/heads/team-router/');
      merged = new Set(output.split('\n'));
      contained.set(targetHead, merged);
    }
    if (!merged.has('refs/heads/' + branch + '\0' + head)) {
      item.state = 'unmerged';
      // Keep list latency bounded even for repositories with thousands of
      // unclaimed refs. A summary is informational and never a merge proof.
      const pair = targetHead + '...' + head;
      if (!comparisons.has(pair) && comparisons.size < 12) {
        const stat = await git(repoRoot, 'diff', '--no-ext-diff', '--no-textconv', '--shortstat', pair, '--')
          .catch(() => undefined);
        comparisons.set(pair, stat === undefined ? undefined : {
          files: Number(stat.match(/(\d+) files? changed/)?.[1] ?? 0),
          added: Number(stat.match(/(\d+) insertions?/)?.[1] ?? 0),
          removed: Number(stat.match(/(\d+) deletions?/)?.[1] ?? 0),
        });
      }
      const comparison = comparisons.get(pair);
      if (comparison) item.comparison = comparison;
      continue;
    }
    item.state = row ? 'merged' : 'unclaimed';
    // A legacy prefix is only a discovery hint. Independent adoption requires
    // an exact typed ref, an existing bound owner in this project and fresh
    // workspace write permission. Never accept a client-supplied root.
    if (!row && project.some(other => other.branch === branch || other.runId === basename(branch))) continue;
    const owner = row ?? project.find(r => r.project === repoRoot && r.owner && !r.archived && !r.live &&
      !tracker.get(r.runId, false)?.resumeBlocked);
    if (!owner?.owner) continue;
    candidate.owner = owner;
    if (!row) item.needsClaim = true;
    item.token = hash('branch', common, directoryIdentity(common), directoryIdentity(repoRoot), item, owner.runId,
      owner.owner, owner.turns, owner.phase, tree?.directoryIdentity);
  }
  return result;
}

export async function inspectBranches(tracker: LocalAgentRunTracker, base: string, incomplete: boolean,
  workspaceRoots: Iterable<string> = []) {
  const rows = tracker.sessions();
  const roots = new Set(workspaceRoots);
  for (const row of rows) if (row.project) roots.add(row.project);
  for (const retained of tracker.worktreeInventoryRoots()) roots.add(retained);
  const unavailableRepos: string[] = [];
  const groups = new Map<string, Set<string>>();
  for (const repo of roots) {
    if (!isAbsolute(repo)) continue;
    if (!existsSync(join(repo, '.git'))) {
      if (rows.some(r => r.project === repo && r.branch)) unavailableRepos.push(repo);
      continue;
    }
    try {
      if (realpathSync.native(repo) !== repo) throw new Error('repository_changed');
      const common = (await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trimEnd();
      if (!isAbsolute(common) || realpathSync.native(common) !== common) throw new Error('repository_changed');
      const group = groups.get(common) ?? new Set<string>();
      group.add(repo);
      groups.set(common, group);
    } catch { unavailableRepos.push(repo); }
  }
  const candidates: Candidate[] = [];
  for (const [common, repos] of groups) {
    const root = repos.has(dirname(common)) ? dirname(common) : [...repos][0]!;
    try { candidates.push(...await inspectRepository(root, common, repos, rows, tracker, base, incomplete)); }
    catch { unavailableRepos.push(root); }
  }
  return { candidates, unavailableRepos };
}

export async function removeResidual(candidate: Candidate | undefined, token: string, confirmRef: string | undefined,
  tracker: LocalAgentRunTracker, authorize: Authorize) {
  if (!candidate || !candidate.owner || candidate.item.token !== token) throw new Error('selection_stale');
  const { item, owner, common } = candidate;
  if (!item.target || !item.targetHead || (item.needsClaim && confirmRef !== 'refs/heads/' + item.branch))
    throw new Error('selection_stale');
  const check = await authorize(owner);
  const guard = (prepared = false) => {
    check();
    const current = tracker.sessions().find(r => r.runId === owner.runId);
    if (!current || current.turns !== owner.turns || current.owner !== owner.owner || current.live || current.pending ||
        current.archived || current.project !== owner.project || current.branch !== owner.branch || !gitWorktreesIdle(common, prepared))
      throw new Error('selection_stale');
  };
  guard();
  const proof = { head: item.head, targetRef: 'refs/heads/' + item.target };
  await reserveCleanup(item, proof, item.targetHead, async (finish, locked) => {
    await assertSoleBranchCheckout(item.repoRoot, item.branch, null);
    guard(true);
    locked();
    await finish();
  });
}
