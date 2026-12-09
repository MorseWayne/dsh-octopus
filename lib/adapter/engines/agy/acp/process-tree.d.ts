import { type ChildProcessWithoutNullStreams } from 'node:child_process';
export declare function linuxLeaderIdentity(raw: string, pid: number): string | undefined;
/** Start in an owned process group; use cgroup.kill for setsid descendants where delegated.
 * Without delegation no detached descendant PID is signalled: /proc starttime + numeric
 * kill alone cannot close the PID-reuse race. Cleanup is not a containment boundary.
 */
export declare function spawnOwnedProcess(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, { useDelegation }?: {
    useDelegation?: boolean;
}): {
    child: ChildProcessWithoutNullStreams;
    stop: () => void;
};
