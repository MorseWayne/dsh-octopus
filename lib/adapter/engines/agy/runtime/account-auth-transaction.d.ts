/** Only explicit auth leaves may be replaced. Never move the managed HOME, settings tree or brain. */
export interface AuthLeaf {
    dir: string;
    name: 'antigravity-oauth-token' | 'settings.json' | 'acp-auth-state.json';
    json?: unknown;
}
export declare function replaceAuthLeaves(root: string, leaves: AuthLeaf[], publish: () => void): void;
