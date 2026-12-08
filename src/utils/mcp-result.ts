export function formatToolResult(result: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return {
    content: [{ type: 'text', text: result !== undefined ? JSON.stringify(result, null, 2) : '{"success": true}' }],
  };
}

export function toolResultBytes(result: unknown): number {
  return Buffer.byteLength(JSON.stringify(formatToolResult(result)), 'utf8');
}
