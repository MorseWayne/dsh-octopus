import type { RequestPermissionParams } from '../acp/protocol.ts';
import { type DecidePermissionOptions, type FilePolicy, type NativeAutoReviewResult, type SessionPolicy } from './permission-manager.ts';
export interface SessionAgent {
    session: {
        id: string;
    };
}
export interface PermissionHost {
    agents: {
        get(id: string): SessionAgent | undefined;
    };
    workingDirectory: {
        environment(session: SessionAgent['session']): {
            id: string;
            cwd: string;
        } | undefined;
    };
    sandboxPolicy: {
        resolve(r: {
            session: SessionAgent['session'];
        }): FilePolicy;
    };
    permissionPresets: {
        current(session: SessionAgent['session']): string;
    };
    approval: {
        overrideOf(session: SessionAgent['session']): string | undefined;
        config: {
            policy?: string;
        };
        request(r: {
            agent: SessionAgent;
            toolName: string;
            reason: string;
            signal: AbortSignal;
        }): Promise<string>;
    };
    sandbox?: {
        confine(argv: readonly string[], policy: FilePolicy, signal?: AbortSignal): Promise<{
            argv: string[];
            enforcement: string;
        }>;
    };
}
export interface QuestionService {
    ask(request: {
        agent: SessionAgent;
        signal: AbortSignal;
        questions: Array<{
            id: string;
            question: string;
            options: Array<{
                label: string;
            }>;
        }>;
    }): Promise<{
        answers: Array<{
            id: string;
            selected: string[];
            custom?: string;
        }>;
    }>;
}
export type HostNativeAutoReviewer = (agent: SessionAgent, req: RequestPermissionParams, policy: SessionPolicy, signal: AbortSignal) => Promise<NativeAutoReviewResult>;
export declare function hostPermissions(host: PermissionHost, questions?: () => QuestionService | undefined, autoReview?: HostNativeAutoReviewer): {
    agent: (key: string) => SessionAgent;
    readPolicy: (key: string) => SessionPolicy;
    prepareArgv(argv: string[], file: FilePolicy, signal?: AbortSignal): Promise<string[]>;
    onPermission(req: RequestPermissionParams, key: string, signal: AbortSignal, launchPolicy?: SessionPolicy, opts?: DecidePermissionOptions): Promise<import("../acp/protocol.ts").RequestPermissionResult>;
};
