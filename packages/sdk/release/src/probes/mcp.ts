import { z } from 'zod';
import { callMcpTool } from '../adapters/mcp/client.ts';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';
import { McpRequestHeadersSchema } from './request-headers.ts';

/**
 * Reached through its own entry point — `stitchdevkit/release/probes/mcp`.
 *
 * This is the one probe that needs a heavy third-party client. Exporting it
 * from the shared probe barrel put the MCP SDK into the bundled runner of every
 * consumer, including the ones that never call it, so
 * it is imported only by the projects that actually verify an MCP tool.
 */
export function createMcpToolProbe(input: {
  id: string;
  dependsOn?: string[];
  url: string;
  requestHeaders?: Record<string, string>;
  tokenEnv: string;
  tool: string;
  arguments: Record<string, unknown>;
  phase: ReleaseProbe['phase'];
  requirement: 'required' | 'optional';
}): ReleaseProbe {
  const config = z
    .strictObject({
      id: z.string().min(1),
      dependsOn: z.array(z.string().min(1)).default([]),
      url: z.url(),
      requestHeaders: McpRequestHeadersSchema.optional(),
      tokenEnv: z.string().min(1),
      tool: z.string().min(1),
      arguments: z.record(z.string(), z.unknown()),
      phase: ReleaseProbePhaseSchema,
      requirement: z.enum(['required', 'optional']),
    })
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    availability: {
      environmentNames: [config.tokenEnv],
      requirement: config.requirement,
      remediation: `Configure ${config.tokenEnv} in the release environment`,
    },
    async verify(context) {
      const token = context.environment[config.tokenEnv];
      if (!token) throw new Error(`Required probe env is missing: ${config.tokenEnv}`);
      await callMcpTool({
        clientName: `${context.project.id}-release-verifier`,
        url: config.url,
        token,
        requestHeaders: config.requestHeaders,
        tool: config.tool,
        arguments: config.arguments,
      });
    },
  };
}
