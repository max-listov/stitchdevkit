import path from 'node:path';
import { compareSemanticVersions, withRunScratch } from '../../../../src/index.ts';
import { inspectNodeConsumerUpdateController } from '../../consumer-update/controller-install.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import { nodeSurfaceApply } from './apply.ts';
import type { NodeUpdateRequest, NodeUpdateResult, NodeUpdateStage } from './contract.ts';
import { readNodeSurfaceHold } from './hold.ts';
import { awaitPreviousGenerationQuiescence } from './previous-writers.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import {
  type GithubReleasesNodeUpdateSource,
  materializeGithubReleaseSuite,
  readGithubReleaseHead,
} from './source-github-releases.ts';
import {
  buildNodeUpdateResult,
  type NodeUpdateInput,
  type NodeUpdateRunState,
  type NodeUpdateWhere,
  trackNodeUpdateScratch,
} from './update-lifecycle.ts';
import { verifyInstalledNodeSurface } from './verification.ts';

type NodeUpdateEmitter = (
  value: NodeUpdateStage,
  state: 'started' | 'completed',
  bytes?: number,
) => void;

/**
 * Check and apply updates from signed public GitHub Releases (`SHA256SUMS` + Ed25519
 * `SHA256SUMS.sig`) without requiring a local private origin profile.
 */
export async function executeGithubReleasesUpdate(input: {
  source: GithubReleasesNodeUpdateSource;
  request: NodeUpdateRequest;
  updateInput: NodeUpdateInput;
  state: NodeUpdateRunState;
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  where: NodeUpdateWhere;
  emit: NodeUpdateEmitter;
  signal: AbortSignal;
}): Promise<NodeUpdateResult> {
  const { source, request, updateInput, state, paths, where, emit, signal } = input;
  const verifySurface = updateInput.verify ?? verifyInstalledNodeSurface;

  emit('delivery', 'started');
  const head = await readGithubReleaseHead({ source, signal });
  if (!state.abandoned) state.transferredBytes = head.metadataBytes;
  emit('delivery', 'completed', head.metadataBytes);

  emit('verification', 'started');
  const resolvedTarget = {
    version: head.version,
    revision: 1,
    releaseDigest: head.archiveSha256,
  };
  if (!state.abandoned) state.target = resolvedTarget;
  emit('verification', 'completed');

  const installedVersion = state.fromVersion;
  const order =
    installedVersion === null
      ? 1
      : compareSemanticVersions(head.version, installedVersion);

  if (order < 0) {
    return buildNodeUpdateResult(
      state,
      'origin-behind',
      `signed GitHub Releases (${head.repository}) offers ${head.version}, which is behind installed ${installedVersion}`,
    );
  }

  let needsInstall = order > 0;
  let detail =
    installedVersion === null
      ? `no surface is installed yet; ${head.version} is available from ${head.repository}`
      : order > 0
        ? `${installedVersion} -> ${head.version} (${head.repository})`
        : `installed ${installedVersion} matches signed GitHub release ${head.tagName} (${head.repository})`;

  if (!needsInstall) {
    const controller = await inspectNodeConsumerUpdateController(paths, signal);
    if (controller.status === 'stale') {
      needsInstall = true;
      detail = `${installedVersion} is installed again: ${controller.detail}`;
    } else {
      emit('self-verification', 'started');
      try {
        const verified = await verifySurface({
          paths,
          targetRoot: where.targetRoot,
          homeDirectory: where.homeDirectory,
          version: head.version,
          signal,
        });
        if (!state.abandoned) state.proof = verified;
        emit('self-verification', 'completed');
        return buildNodeUpdateResult(state, 'current', detail, 'verified');
      } catch (error) {
        if (
          !(
            error instanceof NodeUpdateRefusal &&
            error.code === 'resident-reader-unproved'
          )
        ) {
          throw error;
        }
        needsInstall = true;
        detail = `${installedVersion} is installed again: its resident did not answer (${describeFailure(error)})`;
      }
    }
  }

  if (request.mode === 'check') {
    if (installedVersion !== null && state.proof === null) {
      emit('self-verification', 'started');
      const verified = await verifySurface({
        paths,
        targetRoot: where.targetRoot,
        homeDirectory: where.homeDirectory,
        version: installedVersion,
        signal,
      });
      if (!state.abandoned) state.proof = verified;
      emit('self-verification', 'completed');
    }
    return buildNodeUpdateResult(
      state,
      'available',
      detail,
      state.proof ? 'verified' : 'not-run',
    );
  }

  const beforeDownloadHold = await readNodeSurfaceHold(paths.stateRoot);
  if (beforeDownloadHold) {
    return buildNodeUpdateResult(
      state,
      'held',
      `held since ${beforeDownloadHold.heldAt}: ${beforeDownloadHold.reason}`,
    );
  }

  const runtime = updateInput.apply
    ? 'injected'
    : request.runtime
      ? (await Bun.file(request.runtime).exists())
        ? request.runtime
        : null
      : Bun.which('bun');
  if (runtime === null) {
    throw new NodeUpdateRefusal('build-runtime-unavailable');
  }

  let unregisterScratch: (() => void) | undefined;
  try {
    return await withRunScratch(
      { prefix: 'devkit-github-update', handleSignals: false, signal },
      async (scratch) => {
        unregisterScratch = trackNodeUpdateScratch(state, scratch);
        const suiteRoot = path.join(scratch.root, 'suite');
        emit('materialize', 'started');
        const materialized = await materializeGithubReleaseSuite({
          source,
          head,
          destination: suiteRoot,
          signal,
        });
        if (!state.abandoned) state.transferredBytes += materialized.bytes;
        emit('materialize', 'completed', materialized.bytes);

        const beforeSwitch = async () => {
          signal.throwIfAborted();
          const latestHold = await readNodeSurfaceHold(paths.stateRoot);
          if (latestHold !== null) throw new NodeUpdateRefusal('held-before-switch');
          await awaitPreviousGenerationQuiescence({
            libraryRoot: paths.libraryRoot,
            targetVersion: head.version,
            platform: paths.platform,
            signal,
            ...updateInput.previousWriters,
          });
        };
        await beforeSwitch();

        const applied = await (updateInput.apply ?? nodeSurfaceApply(runtime))({
          version: head.version,
          suiteRoot,
          scratchRoot: scratch.root,
          targetRoot: where.targetRoot,
          homeDirectory: where.homeDirectory,
          signal,
          onStage: emit,
          beforeSwitch,
        });
        const observed = await readInstalledAppsVersion(paths.libraryRoot);
        if (!state.abandoned) state.observedVersion = observed;
        if (!applied.ok || observed !== head.version) {
          return buildNodeUpdateResult(
            state,
            'failed',
            applied.ok
              ? `the installer reported success but the surface is ${observed ?? 'unreadable'}`
              : applied.detail,
          );
        }

        emit('self-verification', 'started');
        const verified = await verifySurface({
          paths,
          targetRoot: where.targetRoot,
          homeDirectory: where.homeDirectory,
          version: head.version,
        });
        if (!state.abandoned) state.proof = verified;
        emit('self-verification', 'completed');
        return buildNodeUpdateResult(state, 'updated', detail, 'verified');
      },
    );
  } finally {
    unregisterScratch?.();
  }
}
