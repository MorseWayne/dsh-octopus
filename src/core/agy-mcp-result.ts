/** Standard MCP CallToolResult content produced by the reverse bridge. */
export type McpTextContent = { type: 'text'; text: string }
export type McpImageContent = { type: 'image'; mimeType: string; data: string }
export interface McpToolResult {
  content: Array<McpTextContent | McpImageContent>
  isError?: boolean
}

/** Internal only. Append control messages after previewing the tool output. */
export interface BridgeToolResult extends McpToolResult {
  controlBlocks?: readonly McpTextContent[]
}

// DSH's own spill files live outside the coordinator workspace, even for short previews.
export function sanitizeHostSpill(text: string): string {
  return text.replace(
    /\(Omitted (\d+) bytes?\. Full (?:formatted )?(?:result|output) stored at:[^\r\n]*?[\\/]dsh-spill-[^\r\n]*?\)(?=[ \t]*$)/gim,
    '[Omitted $1 bytes at host layer. Full output is outside the coordinator workspace and cannot be read or grepped directly. Narrow the request or delegate external inspection.]',
  ).replace(
    /^\[output truncated; full output: [^\r\n]*?[\\/]dsh-subprocess-[^\r\n]*\][ \t]*$/gim,
    '[Output truncated by the host.]',
  )
}
