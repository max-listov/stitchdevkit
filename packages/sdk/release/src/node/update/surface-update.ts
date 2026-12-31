import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readConsumerOriginProfile } from '../../../../src/consumer-update/origin-profile.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import type { ReleaseOriginReadOutcome } from '../../../../src/release-origin-contract.ts';
import { materializeReleaseOriginSuite } from '../../../../src/release-origin-materialize.ts';
import { readReleaseOrigin } from '../../../../src/release-origin-read.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import type { RunScratch } from '../../../../src/run-scratch.ts';
import { withRunScratch } from '../../../../src/run-scratch.ts';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { inspectNodeConsumerUpdateController } from '../../consumer-update/controller-install.ts';
import { describeOriginBinding } from '../../host-apps/origin-binding.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import { withNodeStateLock } from '../state-lock.ts';
import { type NodeSurfaceApply, nodeSurfaceApply } from './apply.ts';
import type { NodeUpdateProof, NodeUpdateStage } from './contract.ts';
import { verifyInstalledNodeSurfaceViaTarget } from './delegated-verification.ts';
import {
  cleanupDevGenerations,
  decideNodeUpdateWithDevBuild,
  removeNodeDevBuild,
} from './dev-build.ts';
import type { recordNodeUpdateFailure } from './failure-records.ts';
import {
  type NodeSurfaceHold,
  NodeSurfaceHoldReadError,
  NodeSurfaceHoldSchema,
  readNodeSurfaceHold,
} from './hold.ts';
import {
  applyCandidateWithLoadRetry,
  formatLoadRecoveredDetail,
  type NodeUpdateLoadRetryOptions,
  recordLoadRetryAttemptFailure,
} from './load-retry.ts';
import {
  awaitPreviousGenerationQuiescence,
  type PreviousWritersOptions,
} from './previous-writers.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { verifyInstalledNodeSurface } from './verification.ts';

/** One signed-authority decision and installer path for every node update caller. */

/** A read of the origin that threw rather than answered. */
interface OriginReadFailure {
  status: 'failed';
  error: unknown;
}

export const NodeSurfaceUpdateSchema = z.strictObject({
  schema: z.literal('node-surface-update/v1'),
  status: z.enum([
    /* The surface moved to the version the authority offers. */
    'updated',
    /* Installed and offered agree; nothing to do. */
    'current',
    /* An update is available and would be taken, but this was a dry run. */
    'available',
    /* No signed authority, so nothing decides what this node should run. */
    'unbound',
    /* An operator pinned this node. */
    'held',
    /* The authority offers less than what is installed. */
    'origin-behind',
    /* Bound, but the store cannot answer right now. */
    'unavailable',
    /* The install was attempted and did not take. */
    'failed',
  ]),
  installedVersion: ReleaseVersionSchema.nullable(),
  availableVersion: ReleaseVersionSchema.nullable(),
  /** Where the decision came from, never inferred by the reader. */
  resolvesFrom: z.enum(['signed-origin', 'public-mirror', 'nothing']),
  detail: z.string().min(1),
  checkedAt: UtcInstantSchema,
  hold: NodeSurfaceHoldSchema.nullable(),
});
export type NodeSurfaceUpdate = z.infer<typeof NodeSurfaceUpdateSchema>;

export function nodeSurfaceUpdatePath(stateRoot: string): string {
  return path.join(path.resolve(stateRoot), 'surface-update.json');
}

async function writeJsonAtomically(target: string, value: unknown): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
}

interface UpdateDecision {
  status: NodeSurfaceUpdate['status'];
  detail: string;
}

type SurfaceUpdateAnswer = (
  value: Omit<NodeSurfaceUpdate, 'schema' | 'checkedAt' | 'installedVersion' | 'hold'>,
) => NodeSurfaceUpdate;

/** Materializes, installs with load-aware retry, verifies and cleans up a surface update. */
async function installVerifiedSurfaceUpdate(context: {
  input: Parameters<typeof updateNodeSurface>[0];
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  stateRoot: string;
  libraryRoot: string;
  installedVersion: string | null;
  availableVersion: string;
  head: Extract<ReleaseOriginReadOutcome, { status: 'ok' }>;
  decision: UpdateDecision;
  runtime: string;
  answer: SurfaceUpdateAnswer;
}): Promise<NodeSurfaceUpdate> {
  const {
    input,
    paths,
    stateRoot,
    libraryRoot,
    installedVersion,
    availableVersion,
    head,
    decision,
    runtime,
    answer,
  } = context;
  let unregisterScratch: (() => void) | undefined;
  try {
    return await withRunScratch(
      {
        prefix: 'devkit-surface-update',
        ...(input.handleScratchSignals === undefined
          ? {}
          : { handleSignals: input.handleScratchSignals }),
        ...(input.signal ? { signal: input.signal } : {}),
      },
      async (scratch) => {
        unregisterScratch = input.onScratch?.(scratch);
        const scratchRoot = scratch.root;
        const suiteRoot = path.join(scratchRoot, 'suite');
        input.onStage?.('materialize', 'started');
        input.signal?.throwIfAborted();
        await materializeReleaseOriginSuite({
          destination: suiteRoot,
          manifest: head.manifest,
          objectPaths: head.objectPaths,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        input.onStage?.('materialize', 'completed');
        const beforeSwitch = async () => {
          input.signal?.throwIfAborted();
          const latestHold = await readNodeSurfaceHold(stateRoot);
          if (latestHold !== null) throw new NodeUpdateRefusal('held-before-switch');
          await awaitPreviousGenerationQuiescence({
            libraryRoot,
            targetVersion: availableVersion,
            platform: paths.platform,
            profileFile: paths.profileFile,
            ...(input.signal ? { signal: input.signal } : {}),
            ...input.previousWriters,
          });
          await input.revalidateAuthority?.();
        };
        await beforeSwitch();
        const installOutcome = await applyCandidateWithLoadRetry({
          apply: input.apply ?? nodeSurfaceApply(runtime),
          applyInput: {
            version: availableVersion,
            suiteRoot,
            targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
            ...(head.channel
              ? {
                  authority: {
                    version: head.manifest.version,
                    revision: head.channel.revision,
                    releaseDigest: head.manifest.releaseDigest,
                  },
                }
              : {}),
            ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
            ...(input.signal ? { signal: input.signal } : {}),
            ...(input.onStage ? { onStage: input.onStage } : {}),
            beforeSwitch,
          },
          scratchRoot,
          beforeSwitch,
          ...(input.loadRetry ? { options: input.loadRetry } : {}),
          onAttemptFailure: (notice) =>
            recordLoadRetryAttemptFailure({
              notice,
              stateRoot,
              operationId: input.operationId ?? '00000000-0000-0000-0000-000000000000',
              fromVersion: installedVersion,
              targetVersion: availableVersion,
              ...(input.recordFailure ? { recordFailure: input.recordFailure } : {}),
              ...(input.onError ? { onError: input.onError } : {}),
            }),
        });
        const applied = installOutcome.applied;
        const observed = await readInstalledAppsVersion(libraryRoot);
        if (!applied.ok || observed !== availableVersion) {
          const result = answer({
            status: 'failed',
            availableVersion,
            resolvesFrom: 'signed-origin',
            detail: applied.ok
              ? `the installer reported success but the surface is ${observed ?? 'unreadable'}`
              : applied.detail,
          });
          await writeJsonAtomically(nodeSurfaceUpdatePath(stateRoot), result);
          return result;
        }
        input.onStage?.('self-verification', 'started');
        const verified = await (input.verify ?? verifyInstalledNodeSurfaceViaTarget)({
          paths,
          targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
          version: availableVersion,
          ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
        });
        input.onProof?.(verified);
        input.onStage?.('self-verification', 'completed');
        await removeNodeDevBuild(stateRoot);
        await cleanupDevGenerations(libraryRoot);
        const result = NodeSurfaceUpdateSchema.parse({
          ...answer({
            status: 'updated',
            availableVersion,
            resolvesFrom: 'signed-origin',
            detail: formatLoadRecoveredDetail(decision.detail, installOutcome),
          }),
          installedVersion: observed,
        });
        await writeJsonAtomically(nodeSurfaceUpdatePath(stateRoot), result);
        return result;
      },
    );
  } finally {
    unregisterScratch?.();
  }
}

export async function updateNodeSurface(input: {
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  targetRoot?: string;
  stateRoot?: string;
  libraryRoot?: string;
  runtime?: string;
  dryRun?: boolean;
  now?: Date;
  apply?: NodeSurfaceApply;
  signal?: AbortSignal;
  /** Disable run-scratch signal handlers when the caller owns process signals. */
  handleScratchSignals?: boolean;
  /** Track the active surface-update scratch so an outer deadline can disarm it on abandonment. */
  onScratch?: (scratch: RunScratch) => (() => void) | undefined;
  head?: Extract<ReleaseOriginReadOutcome, { status: 'ok' }>;
  /** The owner checks its independently frozen source again at the installation boundary. */
  revalidateAuthority?: () => Promise<void>;
  onStage?: (stage: NodeUpdateStage, state: 'started' | 'completed') => void;
  onError?: (error: unknown) => void;
  recordFailure?: typeof recordNodeUpdateFailure;
  operationId?: string;
  loadRetry?: NodeUpdateLoadRetryOptions;
  verify?: typeof verifyInstalledNodeSurface;
  onProof?: (proof: NodeUpdateProof) => void;
  previousWriters?: PreviousWritersOptions;
}): Promise<NodeSurfaceUpdate> {
  if (input.dryRun) return updateNodeSurfaceUnderAdmission(input);
  const paths = hostAppsPlatformPaths(input);
  try {
    if (await readNodeSurfaceHold(input.stateRoot ?? paths.stateRoot))
      return updateNodeSurfaceUnderAdmission(input);
  } catch (error) {
    if (error instanceof NodeSurfaceHoldReadError)
      return updateNodeSurfaceUnderAdmission(input);
    throw error;
  }
  return withNodeStateLock(
    {
      stateRoot: input.stateRoot ?? paths.stateRoot,
      name: 'node-update',
      ...(input.signal ? { signal: input.signal } : {}),
    },
    () => updateNodeSurfaceUnderAdmission(input),
  );
}

/** Called only while the node update owner holds its admission. Check is read-only. */
export async function updateNodeSurfaceUnderAdmission(
  input: Parameters<typeof updateNodeSurface>[0],
): Promise<NodeSurfaceUpdate> {
  input.signal?.throwIfAborted();
  const where = {
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
  };
  const paths = hostAppsPlatformPaths(where);
  const stateRoot = input.stateRoot ?? paths.stateRoot;
  const libraryRoot = input.libraryRoot ?? paths.libraryRoot;
  const now = input.now ?? new Date();
  const checkedAt = now.toISOString();
  let installedVersion: string | null;
  try {
    installedVersion = await readInstalledAppsVersion(libraryRoot);
  } catch (error) {
    input.signal?.throwIfAborted();
    return NodeSurfaceUpdateSchema.parse({
      schema: 'node-surface-update/v1',
      status: 'unavailable',
      checkedAt,
      installedVersion: null,
      availableVersion: null,
      resolvesFrom: 'nothing',
      hold: null,
      detail: `surface update refused: installed-version-unavailable: ${describeFailure(error)}`,
    });
  }
  let hold: NodeSurfaceHold | null;
  try {
    hold = await readNodeSurfaceHold(stateRoot);
  } catch (error) {
    if (!(error instanceof NodeSurfaceHoldReadError)) throw error;
    return NodeSurfaceUpdateSchema.parse({
      schema: 'node-surface-update/v1',
      status: 'unavailable',
      checkedAt,
      installedVersion,
      availableVersion: null,
      resolvesFrom: 'nothing',
      hold: null,
      detail: `surface update refused: ${error.code}`,
    });
  }
  const answer = (
    value: Omit<NodeSurfaceUpdate, 'schema' | 'checkedAt' | 'installedVersion' | 'hold'>,
  ): NodeSurfaceUpdate =>
    NodeSurfaceUpdateSchema.parse({
      schema: 'node-surface-update/v1',
      checkedAt,
      installedVersion,
      hold,
      ...value,
    });
  if (hold !== null) {
    return answer({
      status: 'held',
      availableVersion: null,
      resolvesFrom: 'nothing',
      detail: `held since ${hold.heldAt}: ${hold.reason}`,
    });
  }
  const binding = await describeOriginBinding({
    ...where,
    now,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (binding.status !== 'bound') {
    return answer({
      status: 'unbound',
      availableVersion: null,
      resolvesFrom: binding.resolvesFrom,
      detail:
        binding.status === 'unbound'
          ? `no signed origin is bound at ${binding.profilePath}, so this node has no authority to update from`
          : `the origin profile at ${binding.profilePath} is unusable: ${binding.detail}`,
    });
  }
  const profile = await readConsumerOriginProfile(where);
  if (profile.status !== 'installed') {
    return answer({
      status: 'unbound',
      availableVersion: null,
      resolvesFrom: 'nothing',
      detail: `the origin profile became unreadable while checking: ${profile.status}`,
    });
  }
  const head =
    input.head ??
    (await readReleaseOrigin({
      originRoot: profile.profile.originRoot,
      publicKeyPem: profile.publicKeyPem,
      now,
      ...(input.signal ? { signal: input.signal } : {}),
    }).catch((error: unknown): OriginReadFailure => {
      if (input.signal?.aborted) throw error;
      return { status: 'failed', error };
    }));
  if (head.status !== 'ok') {
    const answers =
      head.status === 'failed' ? `nothing (${describeFailure(head.error)})` : head.status;
    return answer({
      status: 'unavailable',
      availableVersion: null,
      resolvesFrom: 'signed-origin',
      detail: `the bound origin ${profile.profile.originRoot} answers ${answers}`,
    });
  }
  const availableVersion = head.manifest.version;
  let decision: UpdateDecision = await decideNodeUpdateWithDevBuild({
    paths: { libraryRoot, stateRoot },
    installedVersion,
    availableVersion,
  });
  /*
   * The version is the one offered, and the program that runs a consumer update is not the one the
   * node recorded: the runtime was replaced under it. Only the installer records it, so the release
   * is installed again, which writes the runtime now in place. Without this every consumer update
   * would be refused until a newer release arrived, while `devkit update` said the node was current.
   */
  if (decision.status === 'current') {
    const controller = await inspectNodeConsumerUpdateController(paths, input.signal);
    if (controller.status === 'stale')
      decision = {
        status: 'updated',
        detail: `${installedVersion} is installed again: ${controller.detail}`,
      };
  }
  if (decision.status === 'current') {
    await input.revalidateAuthority?.();
    input.onStage?.('self-verification', 'started');
    try {
      const verified = await (input.verify ?? verifyInstalledNodeSurface)({
        paths,
        targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
        version: availableVersion,
        ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      input.onProof?.(verified);
      input.onStage?.('self-verification', 'completed');
    } catch (error) {
      /*
       * The resident did not answer for the whole proof window. On one node a resident stopped
       * answering and the scheduled check failed 122 times over thirty hours, doing nothing else.
       * Installing the release again starts the resident afresh and proves it, and a candidate
       * whose resident still does not answer is rolled back by the installer as any other.
       */
      if (
        !(error instanceof NodeUpdateRefusal && error.code === 'resident-reader-unproved')
      )
        throw error;
      decision = {
        status: 'updated',
        detail: `${installedVersion} is installed again: its resident did not answer (${describeFailure(error)})`,
      };
    }
  }
  if (decision.status !== 'updated') {
    return answer({
      status: decision.status,
      availableVersion,
      resolvesFrom: 'signed-origin',
      detail: decision.detail,
    });
  }
  if (input.dryRun === true) {
    return answer({
      status: 'available',
      availableVersion,
      resolvesFrom: 'signed-origin',
      detail: decision.detail,
    });
  }
  const runtime = input.apply
    ? 'injected'
    : input.runtime
      ? (await Bun.file(input.runtime).exists())
        ? input.runtime
        : null
      : Bun.which('bun');
  if (runtime === null) {
    return answer({
      status: 'failed',
      availableVersion,
      resolvesFrom: 'signed-origin',
      detail:
        'no runtime able to build the surface was found; declare one with --runtime',
    });
  }
  return installVerifiedSurfaceUpdate({
    input,
    paths,
    stateRoot,
    libraryRoot,
    installedVersion,
    availableVersion,
    head,
    decision,
    runtime,
    answer,
  });
}
