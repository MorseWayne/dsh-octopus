interface ToolSchema {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    deferLoading?: true;
}
export type McpToolView = () => readonly ToolSchema[];
/** Preserve the step's projected schemas. A host root may offer more tools or broader parameters. */
export declare function stepToolSchemas(tools: readonly ToolSchema[], bindings?: ReadonlySet<string>): readonly ToolSchema[];
export declare function scopedToolView(declared: readonly ToolSchema[], codeMode: boolean, available: (name: string) => boolean): McpToolView;
export {};
