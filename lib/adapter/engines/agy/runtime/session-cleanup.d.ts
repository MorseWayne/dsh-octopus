export declare function detectLinuxCaBundle(baseEnv: NodeJS.ProcessEnv): string | undefined;
export declare function delegatedStateRoots(home: string, workspace: string): string[];
/** Detects `bwrap ... --tmpfs /tmp ... -- <cmd>` where host `/tmp` is shadowed by a fresh tmpfs. */
export declare function hasPrivateTmpMount(argv: readonly string[] | undefined, hostTmpRoot: string): boolean;
/** Each process gets an exclusive temp root. Never use an account's TMP, scan sibling roots,
 * or delete shared agy profile artifacts: a session UUID and matching cwd alone do not prove ownership.
 * When `bwrap --tmpfs /tmp` already isolates `/tmp`, keep `/tmp` inside the mount namespace instead
 * of pointing TMPDIR at a host-only directory invisible inside the sandbox.
 * Call cleanup exactly when the child has exited (or launch definitively failed). */
export declare function createPrivateProcessTemp(baseEnv?: NodeJS.ProcessEnv, opts?: {
    argv?: readonly string[];
}): {
    env: NodeJS.ProcessEnv;
    cleanup(): boolean;
};
