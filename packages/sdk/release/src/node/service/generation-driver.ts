import { stat } from 'node:fs/promises';
import path from 'node:path';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import type { ReleaseProcessContext } from '../../contract/adapters.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import {
  WIRE_AGENT_DECLARATION_POLL_MS,
  WIRE_AGENT_LOAD_WAIT_MS,
  type WireAgentReader,
} from './wire-agent-state.ts';
import {
  checkWireServicePublication,
  declareWireService,
  type WireServiceAnswer,
  withdrawWireService,
} from './wire-service.ts';
import type { WireServiceFence } from './wire-service-fence.ts';
import { assertWireServiceFence, withWireServiceLock } from './wire-service-fence.ts';
import type { GenerationWireService } from './wire-service-generation.ts';
import { readWireServiceStatus } from './wire-service-status.ts';

/** A test or embedded node supplies this adapter; project source never supplies callers or grants. */
export interface GenerationWireServiceDriver {
  check(
    binding: GenerationWireService,
    allowed: readonly WireServiceFence[],
  ): Promise<WireServiceAnswer>;
  publish(
    binding: GenerationWireService,
    allowed: readonly WireServiceFence[],
  ): Promise<WireServiceAnswer>;
  withdraw(binding: GenerationWireService): Promise<WireServiceAnswer>;
  assertPublished(binding: GenerationWireService): Promise<void>;
}

const LOAD_POLL_MS = 250;

export function createGenerationWireServiceDriver(
  context: Pick<ReleaseProcessContext, 'nodeProfileFile'>,
  options: {
    /** Asks the node's wire agent; the default asks the agent the profile names (`wireAgentSocketOf`). */
    agent?: WireAgentReader;
    /** How long the agent may take to load a published declaration. */
    loadWaitMs?: number;
    /** How often the agent re-reads its declaration files; a `loaded` older than one re-read is not trusted. */
    agentPollMs?: number;
    /** The node this driver acts on, when the caller already holds it instead of the process environment. */
    node?: () => Promise<{
      targetRoot: string;
      paths: ReturnType<typeof hostAppsPlatformPaths>;
      profile: HostAppsProfile;
    }>;
  } = {},
): GenerationWireServiceDriver {
  const loadWaitMs = options.loadWaitMs ?? WIRE_AGENT_LOAD_WAIT_MS;
  const agentPollMs = options.agentPollMs ?? WIRE_AGENT_DECLARATION_POLL_MS;
  async function resolveNode() {
    const targetRoot = nodeTargetRoot();
    const paths = hostAppsPlatformPaths({ targetRoot });
    const profileFile = await resolveHostAppsProfileFile({
      profileFile: context.nodeProfileFile ?? paths.profileFile,
    });
    if (path.resolve(profileFile) !== path.resolve(paths.profileFile))
      throw new Error(
        'wire-service-node-context-mismatch: profile and service paths must name the same rooted node',
      );
    return { targetRoot, paths, profile: await readHostAppsProfile({ profileFile }) };
  }
  const node = options.node ?? resolveNode;
  const declaration = (
    binding: GenerationWireService,
    allowedBindings: readonly WireServiceFence[],
  ) => ({
    service: binding.service.id,
    descriptorFile: binding.descriptorFile,
    descriptorRoot: binding.generation.releaseRoot,
    descriptorSha256: binding.fence.descriptorSha256,
    socketPath: binding.socketPath,
    endpointPath: binding.service.endpointPath,
    allowedBindings,
  });
  return {
    async check(binding, allowed) {
      return checkWireServicePublication({
        ...(await node()),
        ...declaration(binding, allowed),
      });
    },
    async publish(binding, allowed) {
      return declareWireService({
        ...(await node()),
        ...declaration(binding, allowed),
        check: false,
      });
    },
    async withdraw(binding) {
      return withdrawWireService({
        ...(await node()),
        service: binding.service.id,
        expectedBinding: binding.fence,
        check: false,
      });
    },
    /**
     * Healthy means the agent loaded the declaration, not that the files are in place. The agent re-reads
     * its bound files on an interval, so a declaration written a moment ago is waited for; one the agent
     * refuses, or cannot be asked about, is still unhealthy when that time runs out, with the agent's own
     * reason. Files, configuration row and socket are checked at every attempt, under the service lock.
     */
    async assertPublished(binding) {
      const owned = await node();
      const deadline = Date.now() + loadWaitMs;
      while (true) {
        let writtenAt = 0;
        const service = await withWireServiceLock(
          owned.profile.stateRoot,
          binding.service.id,
          async () => {
            const file = path.join(owned.paths.serviceRoot, `${binding.service.id}.json`);
            await assertWireServiceFence({
              service: binding.service.id,
              declarationPath: file,
              descriptorPath: path.join(
                owned.paths.serviceRoot,
                `${binding.service.id}.descriptor.json`,
              ),
              allowed: [binding.fence],
              requirePresent: true,
            });
            writtenAt = (await stat(file)).mtimeMs;
            const status = await readWireServiceStatus({
              ...owned,
              service: binding.service.id,
              ...(options.agent ? { agent: options.agent } : {}),
            });
            return status.status === 'read'
              ? status.services.find(
                  (entry) =>
                    entry.service === binding.service.id &&
                    entry.declarationPath === file,
                )
              : undefined;
          },
        );
        if (
          service?.descriptor !== 'present' ||
          service.inNodeConfig !== true ||
          service.socket !== 'listening'
        )
          throw new Error(`wire-service-publication-unhealthy: ${binding.service.id}`);
        /*
         * The agent reports a state per path, not per content: until it has re-read the file once
         * since this write, `loaded` may describe the declaration this publication replaced.
         */
        if (service.agent === 'loaded' && Date.now() >= writtenAt + agentPollMs) return;
        if (Date.now() >= deadline)
          throw new Error(
            service.agent === 'loaded'
              ? `wire-service-publication-unhealthy: ${binding.service.id}: the wire agent has not re-read the declaration since it was written`
              : `wire-service-publication-unhealthy: ${binding.service.id}: the wire agent reports ${service.agent}${service.agentDetail ? `: ${service.agentDetail}` : ''}`,
          );
        await Bun.sleep(Math.min(LOAD_POLL_MS, Math.max(0, deadline - Date.now())));
      }
    },
  };
}
