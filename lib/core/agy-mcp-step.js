import { WRAPPER_TOOL_NAME } from "./agy-types.js";
/** Preserve the step's projected schemas. A host root may offer more tools or broader parameters. */
export function stepToolSchemas(tools, bindings) {
    if (!bindings)
        return tools;
    return Array.from(bindings, name => ({
        name,
        description: `Use the arguments declared for ${name} in the host TypeScript ToolArgsMap.`,
        parameters: { type: 'object', additionalProperties: true },
    }));
}
export function scopedToolView(declared, codeMode, available) {
    return () => codeMode
        ? (available(WRAPPER_TOOL_NAME) ? declared : [])
        : declared.filter(tool => available(tool.name));
}
//# sourceMappingURL=agy-mcp-step.js.map