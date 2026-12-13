import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  canonicalDigest,
  mkdirExactMode,
  parseJsonOrNull,
  readTextOrNull,
  UtcInstantSchema,
} from '../../../../src/index.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { ReleaseLifecycleTopicSchema } from '../../release/lifecycle-notification.ts';
import { RUNTIME_OWNER_SERVICE } from '../../runtime/owner/owner-policy.ts';
import { NODE_OBSERVATION_SERVICE } from '../observation/policy.ts';
import {
  describeNodeReleaseLifecycleBinding,
  NodeReleaseLifecycleBindingEvidenceSchema,
} from '../release/lifecycle-notifier.ts';
import { withNodeStateLock } from '../state-lock.ts';

/**
 * The operation vocabulary of resident-node-read/v1 in the persisted manifest.
 * Updaters validate it in the candidate snapshot. Additional reads are advertised
 * through the extensible node capabilities, which those updaters also understand.
 */
const ResidentReadOperationSchema = z.enum([
  'host-app-failure-read',
  'host-apps-snapshot',
  'node-databases-read',
  'node-execution-capability-read',
  'node-plane-read',
  'node-ports-read',
  'node-release-log-read',
  'node-release-observation-read',
  'node-release-receipt-read',
  'node-routes-read',
  'node-targets-read',
]);

/* Sorted from the declaration, so the schema's ordering rule cannot be missed. */
export const RESIDENT_READ_OPERATIONS = ResidentReadOperationSchema.options.toSorted();

/**
 * Operations a node of an earlier DevKit still advertises in the manifest it wrote. Two versions read
 * one manifest while a fleet updates (a node's own update, a peer's snapshot in `devkit apps`), so a
 * retired name is passed over when read and never written. One release long: `node-publications-read`
 * left in 0.313.0, and this list is emptied in the release after it.
 */
const RETIRED_RESIDENT_READ_OPERATIONS: ReadonlySet<string> = new Set([
  'node-publications-read',
]);

const AdvertisedResidentReadOperationsSchema = z.preprocess(
  (value) =>
    Array.isArray(value)
      ? value.filter(
          (operation) =>
            typeof operation !== 'string' ||
            !RETIRED_RESIDENT_READ_OPERATIONS.has(operation),
        )
      : value,
  z.array(ResidentReadOperationSchema).min(1),
);

export const NodePlaneManifestSchema = z
  .strictObject({
    schema: z.literal('node-plane-manifest/v1'),
    nodeId: z.string().regex(/^[a-z0-9-]+$/),
    /**
     * The names this node answered to before, newest first.
     *
     * A rename is not a local event: the node's identity moves, and everything
     * watching it keeps the old name. Measured twice on the same day from opposite
     * sides — releases stopped being delivered to a renamed node, and a consumer's
     * state carried two bands for one machine, one of them stuck in
     * `dead-until-external-wake` because nobody publishes into the old name any
     * more. The consumer swept its ghost, which is cleaning up after a mechanism
     * rather than a mechanism.
     *
     * So the node says it: a reader that finds a band under a name listed here knows
     * it is the same node under a new name, instead of guessing. Absent, not empty,
     * when there were no renames — an empty list would state that renames were
     * looked for, and a node installed before this field said nothing either way.
     */
    previousNodeIds: z
      .array(z.string().regex(/^[a-z0-9-]+$/))
      .max(16)
      .optional(),
    revision: z.number().int().nonnegative(),
    engineVersion: ReleaseVersionSchema,
    plane: z.strictObject({
      invocation: z.literal('on-demand-multicall'),
      managerRead: z.literal('batched-rpc'),
      residentDaemon: z.boolean(),
    }),
    residentRead: z
      .strictObject({
        schema: z.literal('resident-node-read/v1'),
        /**
         * The socket this machine's resident reader actually listens on.
         *
         * This was the literal `/run/stitchdevkit/node-read.sock`, which no
         * installation has ever used: the Linux unit passes
         * `/run/stitchdevkit/resident-read.sock`, and a macOS node keeps its
         * sockets under the application support directory, where `/run` does not
         * exist at all. So a consumer that took the manifest at its word got a
         * connection refused on Linux and a missing directory on macOS. The path
         * now comes from the same layout the installer wires into the service.
         */
        socket: z.string().regex(/^\//, 'resident read socket must be absolute'),
        /** The observation ingress beside it, from the same layout. */
        observationSocket: z
          .string()
          .regex(/^\//, 'observation socket must be absolute')
          .nullable()
          .default(null),
        /** The runtime owner door, which this block never mentioned at all. */
        ownerSocket: z
          .string()
          .regex(/^\//, 'runtime owner socket must be absolute')
          .nullable()
          .default(null),
        /*
         * The advertised subset of the manifest's operation vocabulary.
         *
         * This was a union of two exact tuples, so every operation added to the
         * contract had to be answered by a third alternative — and a manifest
         * written by a newer reader failed to parse on an older one with
         * `node-plane-manifest-corrupt`, which names the file and not the
         * reason. The bound that matters is the same one `capabilities` below
         * already carries: the names are real operations, and the list is
         * unique and canonically sorted so two readers serving the same set
         * cannot write two different manifests.
         */
        operations: AdvertisedResidentReadOperationsSchema,
        transport: z.literal('local-unix'),
      })
      .nullable(),
    capabilities: z.array(z.string().regex(/^[a-z0-9-]+$/)),
    lifecycle: z.strictObject({
      delivery: z.enum(['episodic-topic', 'cursor-read']),
      topic: ReleaseLifecycleTopicSchema.nullable(),
      binding: NodeReleaseLifecycleBindingEvidenceSchema,
    }),
    logFollow: z
      .strictObject({
        operation: z.literal('node-release-log-follow'),
        profile: z.literal('release-log-follow'),
        stableCursor: z.literal(true),
      })
      .default({
        operation: 'node-release-log-follow',
        profile: 'release-log-follow',
        stableCursor: true,
      }),
    /**
     * Services this node does NOT declare, each with the reason it does not.
     *
     * An absence and a cause are different answers, and only the second one tells
     * a reader what to do. A node whose profile declares no observation service
     * presents, without this, exactly what a broken install presents: a missing
     * capability and a null socket — so the reader concludes the software is wrong
     * for the platform and reinstalls, when four lines in the node's profile were
     * the whole of it. Measured from the other side: a Mac read as «the service for
     * this read is not on the node — the install declares it», and the install was
     * the one word in that sentence that was false.
     *
     * Absent, not empty, when nothing is undeclared: an empty list would state that
     * the question was asked, and a node installed before this field said nothing
     * either way.
     */
    undeclared: z
      .array(
        z.strictObject({
          service: z.string().min(1).max(128),
          reason: z.string().min(1).max(200),
        }),
      )
      .max(8)
      .optional(),
    publishedAt: UtcInstantSchema,
  })
  .superRefine((value, context) => {
    if (value.residentRead) {
      const operations = value.residentRead.operations;
      const canonicalOperations = [...new Set(operations)].sort();
      if (
        canonicalOperations.length !== operations.length ||
        canonicalOperations.some((entry, index) => entry !== operations[index])
      ) {
        context.addIssue({
          code: 'custom',
          path: ['residentRead', 'operations'],
          message: 'resident read operations must be unique and canonically sorted',
        });
      }
    }
    const canonical = [...new Set(value.capabilities)].sort();
    if (
      canonical.length !== value.capabilities.length ||
      canonical.some((entry, index) => entry !== value.capabilities[index])
    ) {
      context.addIssue({
        code: 'custom',
        path: ['capabilities'],
        message: 'node plane capabilities must be unique and canonically sorted',
      });
    }
  });
export type NodePlaneManifest = z.infer<typeof NodePlaneManifestSchema>;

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
