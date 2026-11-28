import path from 'node:path';
import { z } from 'zod';
import { readdirOrNull } from '../../../../src/fs-presence.ts';
import { lstatOrNull, readTextOrNull } from '../../../../src/index.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { type WireSocketState, wireSocketState } from './socket-state.ts';
import {
  readWireAgentDeclarations,
  snapshotWireAgent,
  type WireAgentFact,
  type WireAgentReader,
  wireAgentFact,
  wireAgentSocketOf,
} from './wire-agent-state.ts';
import { serviceInWireNamespace } from './wire-service-policy.ts';

/**
 * What this node publishes for the applications and stands that serve a Wire service, and whether each is
 * answerable right now.
 *
 * A service is one that has a declaration file in the service root under a namespace the node was granted;
 * the node's own services are not listed. For each: whether the descriptor file is there, whether the
 * wire configuration lists the declaration, whether the node's wire agent loaded it, whether a private
 * socket accepts a bounded connection, and how many callers the declaration admits. Files and a
 * configuration row only say where the agent will look; `agent` is what the agent itself reports for the
 * declaration, with its reason when it did not accept it. A socket left by a crashed process is stale;
 * inability to probe the socket or the agent is unavailable or unknown, never a quiet success.
 */
const DeclarationFileSchema = z.looseObject({
  binding: z.looseObject({
    service: z.string(),
    socketPath: z.string(),
    descriptorPath: z.string(),
  }),
  callers: z.array(z.unknown()).default([]),
});

export type WireServiceState = WireSocketState &
  WireAgentFact & {
    service: string;
    declarationPath: string;
    descriptor: 'present' | 'absent';
    /** Whether the wire configuration lists the declaration file; `null` when it cannot be read. */
    inNodeConfig: boolean | null;
    callers: number;
  };

export type WireServiceStatus =
  | { schema: 'node-wire-service-status/v1'; status: 'not-declared'; detail: string }
  | {
      schema: 'node-wire-service-status/v1';
      status: 'read';
      services: WireServiceState[];
      unreadable: string[];
    };

type Platform = ReturnType<typeof hostAppsPlatformPaths>;

export async function readWireServiceStatus(input: {
  profile: HostAppsProfile;
  paths: Platform;
  targetRoot: string;
  /** Limit health reads to this service's canonical declaration; ordinary status lists all services. */
  service?: string;
  /** Asks the node's wire agent; the default is the agent the profile names (`wireAgentSocketOf`). */
  agent?: WireAgentReader;
}): Promise<WireServiceStatus> {
  const policy = input.profile.wireServices;
  if (!policy)
    return {
      schema: 'node-wire-service-status/v1',
      status: 'not-declared',
      detail:
        'this node profile declares no wireServices, so it admits no application service',
    };
  const configFile =
    input.targetRoot === '/'
      ? policy.nodeConfigFile
      : path.join(path.resolve(input.targetRoot), policy.nodeConfigFile.slice(1));
  const configText = await readTextOrNull(configFile);
  let listedFiles: string[] | null = null;
  if (configText !== null) {
    const parsed = z
      .looseObject({
        services: z
          .looseObject({ descriptors: z.array(z.string()).optional() })
          .optional(),
      })
      .safeParse(safeJson(configText));
    listedFiles = parsed.success ? (parsed.data.services?.descriptors ?? []) : null;
  }
  const names = (await readdirOrNull(input.paths.serviceRoot)) ?? [];
  const agent = await snapshotWireAgent(
    wireAgentSocketOf(input.profile),
    input.agent ?? readWireAgentDeclarations,
  );
  const services: WireServiceState[] = [];
  const unreadable: string[] = [];
  for (const name of names
    .filter(
      (entry) =>
        entry.endsWith('.json') &&
        !entry.endsWith('.descriptor.json') &&
        (input.service === undefined || entry === `${input.service}.json`),
    )
    .sort()) {
    const file = path.join(input.paths.serviceRoot, name);
    const parsed = DeclarationFileSchema.safeParse(
      safeJson((await readTextOrNull(file)) ?? ''),
    );
    if (!parsed.success) {
      unreadable.push(name);
      continue;
    }
    const { binding } = parsed.data;
    if (
      !policy.namespaces.some((namespace) =>
        serviceInWireNamespace(namespace, binding.service),
      )
    )
      continue;
    services.push({
      service: binding.service,
      declarationPath: file,
      descriptor:
        (await lstatOrNull(binding.descriptorPath)) === null ? 'absent' : 'present',
      inNodeConfig: listedFiles === null ? null : listedFiles.includes(file),
      ...wireAgentFact(agent, file),
      ...(await wireSocketState(binding.socketPath)),
      callers: parsed.data.callers.length,
    });
  }
  return { schema: 'node-wire-service-status/v1', status: 'read', services, unreadable };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // tolerates: a file that is not JSON is reported by name as unreadable, never read as an empty service.
    return null;
  }
}
