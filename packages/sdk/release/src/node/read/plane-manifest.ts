import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { readTextOrNull } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { RUNTIME_OWNER_SERVICE } from '../../runtime/owner/owner-policy.ts';
import { NODE_OBSERVATION_SERVICE } from '../observation/policy.ts';
import { describeNodeReleaseLifecycleBinding } from '../release/lifecycle-notifier.ts';
import { withNodeStateLock } from '../state-lock.ts';
import {
  type NodePlaneManifest,
  NodePlaneManifestSchema,
  RESIDENT_READ_OPERATIONS,
} from './plane-manifest-schema.ts';

export function nodePlaneManifestFile(stateRoot: string): string {
  return path.join(path.resolve(stateRoot), 'node-plane.json');
}

export async function readNodePlaneManifest(
  stateRoot: string,
): Promise<NodePlaneManifest | null> {
  const raw = await readTextOrNull(nodePlaneManifestFile(stateRoot));
  if (raw === null) return null;
  const parsed = NodePlaneManifestSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) throw new Error('node-plane-manifest-corrupt');
  return parsed.data;
}

async function readNodePlaneRevision(stateRoot: string): Promise<number | null> {
  const raw = await readTextOrNull(nodePlaneManifestFile(stateRoot));
  if (raw === null) return null;
  const parsed = z
    .looseObject({
      schema: z.literal('node-plane-manifest/v1'),
      revision: z.number().int().nonnegative(),
    })
    .safeParse(parseJsonOrNull(raw));
  if (!parsed.success) throw new Error('node-plane-manifest-corrupt');
  return parsed.data.revision;
}

export function nodePlaneManifestDigest(manifest: NodePlaneManifest): string {
  return canonicalDigest(manifest);
}

export async function publishNodePlaneManifest(input: {
  stateRoot: string;
  nodeId: string;
  /** Names this node answered to before, oldest first, as the identity keeps them. */
  previousNodeIds?: readonly string[];
  engineVersion: string;
  profile: HostAppsProfile;
  capabilities: readonly string[];
  residentRead?: boolean;
  /** The exact socket paths this installation wired into the service. */
  sockets?: {
    residentRead: string;
    nodeObservation?: string | null;
    runtimeOwner?: string | null;
  };
  now?: () => Date;
}): Promise<{ manifest: NodePlaneManifest; sha256: string }> {
  return withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'node-plane',
    },
    async () => {
      const previousRevision = await readNodePlaneRevision(input.stateRoot);
      const lifecycleBinding = await describeNodeReleaseLifecycleBinding(input.profile);
      /*
       * The cause, stated by the only party that knows it. Each line names the
       * profile field to write, because "declare it" without the field name sends
       * the reader back to the documentation for one word.
       */
      const undeclared = [
        ...(input.profile.observationService
          ? []
          : [
              {
                service: NODE_OBSERVATION_SERVICE,
                reason:
                  'the node profile declares no observationService, so no binding is published',
              },
            ]),
        ...(input.profile.runtimeOwnerService
          ? []
          : [
              {
                service: RUNTIME_OWNER_SERVICE,
                reason:
                  'the node profile declares no runtimeOwnerService, so no binding is published',
              },
            ]),
      ];
      const manifest = NodePlaneManifestSchema.parse({
        schema: 'node-plane-manifest/v1',
        nodeId: input.nodeId,
        ...(input.previousNodeIds && input.previousNodeIds.length > 0
          ? { previousNodeIds: [...input.previousNodeIds].reverse() }
          : {}),
        revision: (previousRevision ?? -1) + 1,
        engineVersion: input.engineVersion,
        plane: {
          invocation: 'on-demand-multicall',
          managerRead: 'batched-rpc',
          residentDaemon: input.residentRead === true,
        },
        residentRead:
          input.residentRead === true
            ? {
                schema: 'resident-node-read/v1',
                socket:
                  input.sockets?.residentRead ??
                  hostAppsPlatformPaths({}).residentReadSocket,
                observationSocket: input.sockets?.nodeObservation ?? null,
                ownerSocket: input.sockets?.runtimeOwner ?? null,
                operations: RESIDENT_READ_OPERATIONS,
                transport: 'local-unix',
              }
            : null,
        capabilities: [...new Set(input.capabilities)].sort(),
        ...(undeclared.length > 0 ? { undeclared } : {}),
        lifecycle: input.profile.releaseLifecycleTopic
          ? lifecycleBinding.status === 'available'
            ? {
                delivery: 'episodic-topic',
                topic: input.profile.releaseLifecycleTopic,
                binding: lifecycleBinding,
              }
            : {
                delivery: 'cursor-read',
                topic: input.profile.releaseLifecycleTopic,
                binding: lifecycleBinding,
              }
          : { delivery: 'cursor-read', topic: null, binding: lifecycleBinding },
        logFollow: {
          operation: 'node-release-log-follow',
          profile: 'release-log-follow',
          stableCursor: true,
        },
        publishedAt: (input.now ?? (() => new Date()))().toISOString(),
      });
      const target = nodePlaneManifestFile(input.stateRoot);
      await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
      await writeFileAtomic(target, `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: 0o640,
      });
      return { manifest, sha256: nodePlaneManifestDigest(manifest) };
    },
  );
}
