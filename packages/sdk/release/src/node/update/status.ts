import { homedir } from 'node:os';
import path from 'node:path';
import { createManagedFileBoundary, ManagedFileError } from 'stitchkit/files';
import { z } from 'zod';
import packageMetadata from '../../../../package.json' with { type: 'json' };
import { ConsumerUpdateOwnerStatusSchema } from '../../../../src/consumer-update/owner-contract.ts';
import { readConsumerUpdateOwnerStatus } from '../../../../src/consumer-update/owner-proof.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import {
  inspectNodeConsumerUpdateController,
  installedConsumerUpdateControllerFile,
} from '../../consumer-update/controller-install.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import {
  NodeUpdateProofSchema,
  NodeUpdateResultSchema,
  NodeUpdateSourceSchema,
} from './contract.ts';
import { inspectNodeDevBuildStatus, NodeDevBuildRecordSchema } from './dev-build.ts';
import {
  NodeEngineFreshnessSchema,
  readNodeEngineFreshness,
} from './engine-freshness.ts';
import { NodeSurfaceHoldSchema, readNodeSurfaceHold } from './hold.ts';
import {
  inspectReleaseKeyRingStatus,
  ReleaseKeyRingStatusSchema,
} from './release-key-ring.ts';
import { NodeUpdateSchedulerSchema } from './scheduler-contract.ts';
import { readNodeUpdateScheduler } from './scheduler-read.ts';
import { verifyInstalledNodeSurface } from './verification.ts';

export const NodeUpdateStatusSchema = z.strictObject({
  schema: z.literal('node-update-status/v1'),
  /** Version of the executing `devkit` CLI binary itself. */
  binaryVersion: z.string().min(1),
  /** Whether the host runtime surface and update source are configured and verified. */
  configured: z.boolean(),
  /** Distinguishes a binary-only/unconfigured install from a configured resident node surface. */
  installationState: z.enum([
    'installed-unconfigured',
    'installed-configured',
    'installed-degraded',
  ]),
  installedVersion: z.string().nullable(),
  freshness: NodeEngineFreshnessSchema,
  hold: NodeSurfaceHoldSchema.nullable(),
  source: NodeUpdateSourceSchema.nullable(),
  automaticUpdates: NodeUpdateSchedulerSchema,
  selfVerification: z.enum(['verified', 'failed', 'not-installed']),
  /** Why `selfVerification` is `failed`: the verifier's error and its causes. */
  selfVerificationFailure: z.string().optional(),
  proof: NodeUpdateProofSchema.nullable(),
  lastUpdate: NodeUpdateResultSchema.nullable(),
  lastReceipt: z.enum(['readable', 'missing', 'unreadable']),
  /** Why `lastReceipt` is `unreadable`. */
  lastReceiptFailure: z.string().optional(),
  consumerUpdates: ConsumerUpdateOwnerStatusSchema.optional(),
  /**
   * The program that runs a consumer update, against what the node has installed now. `stale` is a
   * runtime replaced after the node installed (Bun updated): `devkit update` records it again.
   */
  consumerUpdateController: z
    .strictObject({
      status: z.enum(['current', 'stale', 'unavailable']),
      detail: z.string().optional(),
    })
    .optional(),
  /** Last verified signed release key-ring floor, when key-ring rotation is active. */
  keyRing: ReleaseKeyRingStatusSchema.nullable().optional(),
  /** Why `keyRing` could not be read from the node state root. */
  keyRingFailure: z.string().optional(),
  /** Active tree dev-delivery build installed on this owned node, or null for signed releases. */
  devBuild: NodeDevBuildRecordSchema.nullable().optional(),
  /** Why `devBuild` could not be read from the node state root. */
  devBuildFailure: z.string().optional(),
});

export async function readNodeUpdateStatus(
  input: {
    platform?: NodeJS.Platform;
    targetRoot?: string;
    homeDirectory?: string;
    now?: Date;
    signal?: AbortSignal;
    verify?: typeof verifyInstalledNodeSurface;
    consumerUpdates?: typeof readConsumerUpdateOwnerStatus;
  } = {},
) {
  input.signal?.throwIfAborted();
  const where = {
    platform: input.platform ?? process.platform,
    homeDirectory: input.homeDirectory ?? homedir(),
    targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
  };
  const paths = hostAppsPlatformPaths(where);
  const [installedVersion, freshness, hold, profile, automaticUpdates] =
    await Promise.all([
      readInstalledAppsVersion(paths.libraryRoot),
      readNodeEngineFreshness({
        ...where,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
      readNodeSurfaceHold(paths.stateRoot),
      readHostAppsProfile({ profileFile: paths.profileFile }).catch((error: unknown) => {
        // tolerates: missing host-apps profile on a fresh or binary-only machine where the node surface is not configured yet.
        if (isMissing(error)) return null;
        throw error;
      }),
      readNodeUpdateScheduler({
        ...where,
        ...(input.now ? { now: input.now } : {}),
      }),
    ]);
  input.signal?.throwIfAborted();
  let proof = null;
  let selfVerificationFailure: string | undefined;
  let selfVerification: 'verified' | 'failed' | 'not-installed' = installedVersion
    ? 'failed'
    : 'not-installed';
  if (installedVersion) {
    try {
      proof = await (input.verify ?? verifyInstalledNodeSurface)({
        paths,
        ...where,
        version: installedVersion,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      selfVerification = 'verified';
    } catch (error) {
      input.signal?.throwIfAborted();
      selfVerification = 'failed';
      selfVerificationFailure = describeFailure(error);
    }
  }
  let lastUpdate = null;
  let lastReceipt: 'readable' | 'missing' | 'unreadable' = 'missing';
  let lastReceiptFailure: string | undefined;
  try {
    const boundary = await createManagedFileBoundary({
      root: paths.stateRoot,
      maxReadBytes: 262_144,
    });
    const file = await boundary.read('node-update.json', {
      rejectSymlinks: true,
      singleLink: true,
      stable: true,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    lastUpdate = NodeUpdateResultSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)),
    );
    lastReceipt = 'readable';
  } catch (error) {
    if (input.signal?.aborted) throw error;
    if (!(error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND')) {
      lastReceipt = 'unreadable';
      lastReceiptFailure = describeFailure(error);
    }
  }
  input.signal?.throwIfAborted();
  const consumerUpdates = await (input.consumerUpdates ?? readConsumerUpdateOwnerStatus)({
    stateRoot: path.dirname(installedConsumerUpdateControllerFile(paths)),
    controllerBin: paths.nodeReleaseExecutables.devkit,
    profileInput: where,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const consumerUpdateController = await inspectNodeConsumerUpdateController(
    paths,
    input.signal,
  );
  const keyRingState = await inspectReleaseKeyRingStatus(paths.stateRoot);
  const devBuildState = await inspectNodeDevBuildStatus(paths.stateRoot);
  input.signal?.throwIfAborted();
  const source = profile?.surfaceUpdateSource ?? null;
  const configured =
    profile !== null &&
    source !== null &&
    installedVersion !== null &&
    selfVerification === 'verified';
  const installationState =
    selfVerification === 'failed'
      ? 'installed-degraded'
      : configured
        ? 'installed-configured'
        : 'installed-unconfigured';
  return NodeUpdateStatusSchema.parse({
    schema: 'node-update-status/v1',
    binaryVersion: packageMetadata.version,
    configured,
    installationState,
    installedVersion,
    freshness,
    hold,
    source,
    automaticUpdates,
    selfVerification,
    ...(selfVerificationFailure === undefined ? {} : { selfVerificationFailure }),
    proof,
    lastUpdate,
    lastReceipt,
    ...(lastReceiptFailure === undefined ? {} : { lastReceiptFailure }),
    consumerUpdates,
    consumerUpdateController,
    keyRing: keyRingState.keyRing,
    ...(keyRingState.keyRingFailure === undefined
      ? {}
      : { keyRingFailure: keyRingState.keyRingFailure }),
    devBuild: devBuildState.devBuild,
    ...(devBuildState.devBuildFailure === undefined
      ? {}
      : { devBuildFailure: devBuildState.devBuildFailure }),
  });
}
