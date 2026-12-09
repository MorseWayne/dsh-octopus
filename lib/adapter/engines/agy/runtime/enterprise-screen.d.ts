import type { LoginTerminalKey } from '../../../../core/agy-types.ts';
type Line = {
    text: string;
    link?: string | false | undefined;
    mixedDoc?: true;
};
export declare class EnterpriseScreen {
    private grid;
    private x;
    private y;
    private inverse;
    private link?;
    private unsafe;
    private syncing;
    private mode;
    private sequence;
    private oversized;
    get incomplete(): boolean;
    reset(): void;
    private down;
    private erase;
    private csi;
    private collect;
    feed(text: string): void;
    lines(): Line[];
    rows(): string[];
}
export type MenuKind = 'initial' | 'continue' | 'billing' | 'subscription' | 'license' | 'region' | 'confirm';
type Item = {
    label: string;
    enter: boolean;
    manual?: boolean;
    projectId?: string;
    location?: string;
};
type Menu = {
    kind: MenuKind;
    rows: string[];
    keys: LoginTerminalKey[];
    items: Item[];
    focus: number;
};
export type LoginPage = Menu | {
    kind: 'auth';
    url: string;
    echoed: boolean;
} | {
    kind: 'project' | 'location' | 'self';
} | {
    kind: 'complete';
    boundProject?: string | undefined;
};
export declare function hasPendingLogin(text: string): boolean;
export declare function recognizePage(screen: EnterpriseScreen, submittedCode?: string): LoginPage | undefined;
export {};
