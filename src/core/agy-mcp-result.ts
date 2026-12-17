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
