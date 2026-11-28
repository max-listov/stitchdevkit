import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  McpRequestHeadersSchema,
  redactRequestFailure,
} from '../../probes/request-headers.ts';

/** One bound for the handshake and for the call: a verifier that waits forever verifies nothing. */
const MCP_REQUEST_TIMEOUT_MS = 30_000;

export async function callMcpTool(input: {
  clientName: string;
  url: string;
  token: string;
  requestHeaders?: Record<string, string>;
  tool: string;
  arguments: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<void> {
  const requestHeaders = McpRequestHeadersSchema.optional().parse(input.requestHeaders);
  const timeout = input.timeoutMs ?? MCP_REQUEST_TIMEOUT_MS;
  const client = new Client({ name: input.clientName, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(input.url), {
    requestInit: {
      headers: { ...requestHeaders, Authorization: `Bearer ${input.token}` },
    },
  });
  try {
    try {
      await client.connect(transport, { timeout });
      const result = await client.callTool(
        { name: input.tool, arguments: input.arguments },
        { timeout },
      );
      if (result.isError) throw new Error(`MCP ${input.tool} returned an error result`);
    } finally {
      await client.close();
    }
  } catch (error) {
    throw redactRequestFailure(error, [
      input.token,
      ...Object.values(requestHeaders ?? {}),
    ]);
  }
}
