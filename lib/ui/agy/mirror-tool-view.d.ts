import React from 'react';
import { type AgyToolBlockLike } from './mirror-tool-model.ts';
export interface PrimitivesModule {
    DisclosureRow?: React.ComponentType<Record<string, unknown>>;
    TextShimmer?: React.ComponentType<Record<string, unknown>>;
    TerminalBlock?: React.ComponentType<Record<string, unknown>>;
    DiffBlock?: React.ComponentType<Record<string, unknown>>;
    ReadBlock?: React.ComponentType<Record<string, unknown>>;
    SearchBlock?: React.ComponentType<Record<string, unknown>>;
    WebBlock?: React.ComponentType<Record<string, unknown>>;
    Tag?: React.ComponentType<Record<string, unknown>>;
    diffTotals?: (diffs: ReadonlyArray<{
        path: string;
        oldText: string | null;
        newText: string;
    }>) => {
        added: number;
        removed: number;
    };
    IconApiOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconBrowseOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconEditOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconSearchOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconGlobeOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconChecklistOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconUsersOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconClockOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconSparkleRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconInspectOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconCheckOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
    IconPlayOutlineRegular?: React.ComponentType<{
        size?: number;
    }>;
}
export interface AgyToolViewSlotProps {
    primitives?: PrimitivesModule;
    useDisclosure?: () => {
        expanded: boolean;
        toggle: () => void;
    };
    callId: string;
    toolName: string;
    cwd?: string | undefined;
    home?: string | undefined;
    openFile?: (path: string, options?: {
        line?: number;
    }) => void;
    inspect?: () => void;
    phase: 'preparing' | 'start' | 'result';
    block: AgyToolBlockLike;
}
/**
 * Keyed `tool.call.toolview` renderer for `agy_acp_tool`.
 * Replaces the generic `工具调用 · agy_acp_tool · <runId>` fallback with native DSH
 * per-tool rows (Read, Edit/Write Diff, Terminal, Search, Web, Steps, Subagent, etc.).
 */
export declare const AgyAcpToolRow: React.NamedExoticComponent<AgyToolViewSlotProps>;
