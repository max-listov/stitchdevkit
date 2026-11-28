import { createWireClient, type StatusResult } from '@stitchwire/client';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { createFittingWireClient } from './wire-client-socket.ts';

/**
 * What the node's wire agent says about a declaration file, as opposed to what this node wrote.
 *
 * A declaration on disk and a row in the wire configuration say the file is where the agent will look.
 * The agent decides whether to accept it: it re-reads the bound files on a fixed interval, and a document
 * it refuses (an endpoint it does not allow, a socket outside its namespaces, a limit past its maximum)
 * stays on disk looking published. Its `status()` carries the verdict per file, which is the only honest
 * source for "loaded".
 */
export type WireAgentDeclarations = StatusResult['services']['declarations'];

/** Asks the agent behind `socketPath` for its declarations; a failure to answer throws. */
export type WireAgentReader = (socketPath: string) => Promise<WireAgentDeclarations>;

/** How often the agent re-reads its bound declaration files; the agent exports no constant for it. */
export const WIRE_AGENT_DECLARATION_POLL_MS = 5_000;

/**
 * How long a freshly written declaration may wait for the agent to load it: one full re-read interval and
 * room for the read itself, so a declaration written just after a poll is still seen by the next one.
 */
export const WIRE_AGENT_LOAD_WAIT_MS = WIRE_AGENT_DECLARATION_POLL_MS + 2_500;

export type WireAgentFact = {
  /**
   * `loaded`, `invalid` and `missing` are the agent's own states for the file; `refused` is the agent
   * turning the declaration away before it was loaded; `absent` is a file the agent does not list;
   * `unknown` covers unavailable or unrecognized agent state. Only `loaded` confirms acceptance.
   */
  agent: 'loaded' | 'invalid' | 'missing' | 'refused' | 'absent' | 'unknown';
  /** The agent's own reason, or why the agent could not be asked. */
  agentDetail?: string;
};

export type WireAgentSnapshot =
  | { kind: 'read'; declarations: WireAgentDeclarations }
  | { kind: 'unavailable'; reason: string };

const AGENT_ANSWER_MS = 2_000;

export const readWireAgentDeclarations: WireAgentReader = async (socketPath) => {
  const client = await createFittingWireClient(
    { socketPath, timeoutMs: AGENT_ANSWER_MS, openTimeoutMs: AGENT_ANSWER_MS },
    'wire-agent-status',
    createWireClient,
  );
  try {
    return (await client.status()).services.declarations;
  } finally {
    client.close();
  }
};

/**
 * The node's wire agent is the one its profile already names for lifecycle wake-ups. The profile is read
 * strictly by every engine on the node, so it gains no second field for the same socket.
 */
export function wireAgentSocketOf(
  profile: Pick<HostAppsProfile, 'releaseLifecycleTransport'>,
): string | undefined {
  const transport = profile.releaseLifecycleTransport;
  return transport && 'socketPath' in transport ? transport.socketPath : undefined;
}

/** An agent that cannot be asked is `unknown`, never a quiet success. */
export async function snapshotWireAgent(
  socketPath: string | undefined,
  reader: WireAgentReader,
): Promise<WireAgentSnapshot> {
  if (socketPath === undefined)
    return {
      kind: 'unavailable',
      reason:
        'the node profile names no wire agent socket (releaseLifecycleTransport.socketPath)',
    };
  try {
    return { kind: 'read', declarations: await reader(socketPath) };
  } catch (error) {
    // tolerates: an agent that cannot answer is reported as unknown with its reason, not thrown into a status read.
    return {
      kind: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function wireAgentFact(
  snapshot: WireAgentSnapshot,
  declarationPath: string,
): WireAgentFact {
  if (snapshot.kind === 'unavailable')
    return { agent: 'unknown', agentDetail: snapshot.reason };
  const listed = snapshot.declarations.descriptors.find(
    (entry) => entry.path === declarationPath,
  );
  if (listed?.state === 'unrecognized')
    return {
      agent: 'unknown',
      agentDetail:
        listed.detail ?? 'the wire agent returned an unrecognized declaration state',
    };
  if (listed)
    return {
      agent: listed.state,
      ...(listed.detail === null ? {} : { agentDetail: listed.detail }),
    };
  const refused = snapshot.declarations.refused.find(
    (entry) => entry.path === declarationPath,
  );
  if (refused) return { agent: 'refused', agentDetail: refused.detail };
  return { agent: 'absent', agentDetail: 'the agent lists no declaration at this path' };
}
