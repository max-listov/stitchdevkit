import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import {
  readOriginRevisionFloor,
  replicateReleaseOrigin,
} from '../../../../src/release-origin-replica.ts';
import { withRunScratch } from '../../../../src/run-scratch.ts';
import { compareSemanticVersions } from '../../../../src/semantic-version.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { NodeStateLockTimeoutError, withNodeStateLock } from '../state-lock.ts';
import {
  describeNodeUpdateSource,
  NodeUpdateEventSchema,
  type NodeUpdateRequest,
  NodeUpdateRequestSchema,
  type NodeUpdateResult,
  type NodeUpdateStage,
} from './contract.ts';
import { verifyInstalledNodeSurfaceViaTarget } from './delegated-verification.ts';
import { executeGithubReleasesUpdate } from './github-releases-update.ts';
import { readNodeSurfaceHold } from './hold.ts';
import {
  type NodeUpdateDeadlineContext,
  raceNodeUpdateOperation,
  resolveNodeUpdateDeadlineMs,
} from './operation-deadline.ts';
import { NodeUpdateRefusal, nodeUpdateRefusalDetail } from './refusal.ts';
import { freezeNodeUpdateSource } from './source.ts';
import { updateNodeSurfaceUnderAdmission } from './surface-update.ts';
import {
  buildNodeUpdateResult,
  type NodeUpdateInput,
  type NodeUpdateRunState,
  type NodeUpdateWhere,
  preflightNodeUpdate,
  recordAndClassifyNodeUpdateRejection,
  safeDisarmScratch,
  trackNodeUpdateScratch,
  withinNodeUpdateTailStep,
} from './update-lifecycle.ts';
import { verifyInstalledNodeSurface } from './verification.ts';

type NodeUpdateEmitter = (
  value: NodeUpdateStage,
  state: 'started' | 'completed',
  bytes?: number,
) => void;

async function executeNodeUpdateBody(input: {
  request: NodeUpdateRequest;
  updateInput: NodeUpdateInput;
  state: NodeUpdateRunState;
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  where: NodeUpdateWhere;
  emit: NodeUpdateEmitter;
  deadline: NodeUpdateDeadlineContext;
}): Promise<NodeUpdateResult> {
  const { request, updateInput, state, paths, where, emit, deadline } = input;
  const signal = deadline.signal;
  emit('preflight', 'started');
  const preflight = await preflightNodeUpdate({
    request,
    updateInput,
    state,
    paths,
    where,
    signal,
  });
  if ('early' in preflight) return preflight.early;
  if (updateInput.deadlineMs === undefined && preflight.source.timeoutMs !== undefined) {
    deadline.extendDeadline(
      resolveNodeUpdateDeadlineMs({
        mode: request.mode,
        sourceTimeoutMs: preflight.source.timeoutMs,
      }),
    );
  }
  emit('preflight', 'completed');
  if (preflight.authority === 'github-releases') {
    return executeGithubReleasesUpdate({
      source: preflight.source,
      request,
      updateInput,
      state,
      paths,
      where,
      emit,
      signal,
    });
  }
  const { binding, source } = preflight;
  let unregisterOuterScratch: (() => void) | undefined;
  try {
    return await withRunScratch(
      { prefix: 'devkit-node-update', handleSignals: false, signal },
      async (scratch) => {
        unregisterOuterScratch = trackNodeUpdateScratch(state, scratch);
        emit('delivery', 'started');
        const sourceRoot = path.join(scratch.root, 'origin');
        const frozen = await freezeNodeUpdateSource({
          source,
          destination: sourceRoot,
          publicKeyPem: binding.publicKeyPem,
          signal,
          ...(updateInput.now ? { now: updateInput.now } : {}),
        });
        if (!state.abandoned) state.transferredBytes = frozen.bytes;
        emit('delivery', 'completed', frozen.bytes);
        emit('verification', 'started');
        if (frozen.head.channel === null) throw new NodeUpdateRefusal('channel-missing');
        const resolvedTarget = {
          version: frozen.head.manifest.version,
          revision: frozen.head.channel.revision,
          releaseDigest: frozen.head.manifest.releaseDigest,
        };
        if (!state.abandoned) state.target = resolvedTarget;
        emit('verification', 'completed');
        const highestRevision = await readOriginRevisionFloor({
          signal,
          originRoot: binding.profile.originRoot,
          publicKeyPem: binding.publicKeyPem,
        });
        if (resolvedTarget.revision < highestRevision)
          return buildNodeUpdateResult(
            state,
            'origin-behind',
            'The delivery source is behind the highest signed revision already seen by this node.',
          );
        signal.throwIfAborted();
        if (request.mode === 'apply') {
          const beforeDeliveryCommit = await readNodeSurfaceHold(paths.stateRoot);
          if (beforeDeliveryCommit)
            return buildNodeUpdateResult(
              state,
              'held',
              `held since ${beforeDeliveryCommit.heldAt}: ${beforeDeliveryCommit.reason}`,
            );
          emit('replication', 'started');
          const replica = await replicateReleaseOrigin({
            expectedStatementDigest: frozen.head.channel.statementDigest,
            sourceRoot,
            targetRoot: binding.profile.originRoot,
            publicKeyPem: binding.publicKeyPem,
            source: describeNodeUpdateSource(source),
            signal,
            ...(updateInput.now ? { now: updateInput.now } : {}),
          });
          if (replica.status !== 'replicated' && replica.status !== 'already-current')
            throw new NodeUpdateRefusal('replica-refused', { qualifier: replica.status });
          emit('replication', 'completed');
        }
        const surface = await updateNodeSurfaceUnderAdmission({
          ...where,
          head: frozen.head,
          ...(request.mode === 'check' ? { dryRun: true } : {}),
          ...(request.runtime ? { runtime: request.runtime } : {}),
          signal,
          handleScratchSignals: false,
          onScratch: (inner) => trackNodeUpdateScratch(state, inner),
          ...(updateInput.apply ? { apply: updateInput.apply } : {}),
          ...(updateInput.verify ? { verify: updateInput.verify } : {}),
          onProof: (verified) => {
            if (!state.abandoned) state.proof = verified;
          },
          ...(updateInput.previousWriters
            ? { previousWriters: updateInput.previousWriters }
            : {}),
          ...(updateInput.loadRetry ? { loadRetry: updateInput.loadRetry } : {}),
          ...(updateInput.recordFailure
            ? { recordFailure: updateInput.recordFailure }
            : {}),
          ...(updateInput.onError ? { onError: updateInput.onError } : {}),
          operationId: state.operationId,
          ...(updateInput.now ? { now: updateInput.now } : {}),
          onStage: emit,
        });
        if (!state.abandoned) state.observedVersion = surface.installedVersion;
        if (
          surface.status !== 'updated' &&
          surface.status !== 'current' &&
          surface.status !== 'available'
        )
          return buildNodeUpdateResult(state, surface.status, surface.detail);
        const expectedVersion =
          surface.status === 'updated' ? surface.availableVersion : state.fromVersion;
        if (expectedVersion === null)
          throw new NodeUpdateRefusal('installed-version-unavailable');
        if (state.proof === null) {
          emit('self-verification', 'started');
          const verifyFallback =
            updateInput.verify ??
            (surface.status === 'updated'
              ? verifyInstalledNodeSurfaceViaTarget
              : verifyInstalledNodeSurface);
          const verified = await verifyFallback({
            paths,
            targetRoot: where.targetRoot,
            homeDirectory: where.homeDirectory,
            version: expectedVersion,
            ...(surface.status === 'updated' ? {} : { signal }),
          });
          if (!state.abandoned) state.proof = verified;
          emit('self-verification', 'completed');
        }
        const advanced =
          state.proof?.available &&
          surface.status === 'current' &&
          compareSemanticVersions(state.proof.version, state.proof.available.version) < 0;
        return buildNodeUpdateResult(
          state,
          advanced ? 'available' : surface.status,
          advanced
            ? 'A newer signed release arrived while verifying the installed generation.'
            : surface.detail,
          'verified',
        );
      },
    );
  } finally {
    unregisterOuterScratch?.();
  }
}

/** Manual facade, protocol and scheduler share one read/deliver/verify/install owner. */
export async function runNodeUpdate(input: NodeUpdateInput): Promise<NodeUpdateResult> {
  const request = NodeUpdateRequestSchema.parse(input.request);
  const where: NodeUpdateWhere = {
    platform: input.platform ?? process.platform,
    homeDirectory: input.homeDirectory ?? homedir(),
    targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
  };
  const paths = hostAppsPlatformPaths(where);
  const state: NodeUpdateRunState = {
    operationId: randomUUID(),
    started: performance.now(),
    checkedAt: (input.now ?? new Date()).toISOString(),
    mode: request.mode,
    phase: { stage: 'preflight' },
    fromVersion: null,
    transferredBytes: 0,
    target: null,
    proof: null,
    observedVersion: null,
    enteredInstall: false,
    abandoned: false,
    activeScratches: new Set(),
  };
  const emit: NodeUpdateEmitter = (value, stateKind, bytes) => {
    if (state.abandoned) return;
    state.phase.stage = value;
    if (value === 'install' && stateKind === 'started') state.enteredInstall = true;
    input.onEvent?.(
      NodeUpdateEventSchema.parse({
        schema: 'node-update-event/v1',
        operationId: state.operationId,
        stage: value,
        state: stateKind,
        elapsedMs: performance.now() - state.started,
        ...(bytes === undefined ? {} : { bytes }),
      }),
    );
  };
  const executeSafely = async () => {
    try {
      return await raceNodeUpdateOperation(
        {
          deadlineMs: resolveNodeUpdateDeadlineMs({
            mode: request.mode,
            ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
          }),
          ...(input.abortGraceMs === undefined
            ? {}
            : { abortGraceMs: input.abortGraceMs }),
          ...(input.signal ? { callerSignal: input.signal } : {}),
          onAbandon: () => {
            state.abandoned = true;
            for (const scratch of [...state.activeScratches]) safeDisarmScratch(scratch);
          },
        },
        (deadline) =>
          executeNodeUpdateBody({
            request,
            updateInput: input,
            state,
            paths,
            where,
            emit: (value, stateKind, bytes) => {
              if (value === 'install' && !state.abandoned)
                deadline.installBoundary(stateKind);
              emit(value, stateKind, bytes);
            },
            deadline,
          }),
      );
    } catch (error) {
      return recordAndClassifyNodeUpdateRejection({
        updateInput: input,
        state,
        paths,
        error,
      });
    }
  };
  if (request.mode === 'check') return executeSafely();
  let entered = false;
  try {
    return await withNodeStateLock(
      {
        stateRoot: paths.stateRoot,
        name: 'node-update',
        ...(input.signal ? { signal: input.signal } : {}),
      },
      async () => {
        entered = true;
        const terminal = await executeSafely();
        try {
          await withinNodeUpdateTailStep(
            { step: 'terminal-receipt', boundMs: input.tailStepMs },
            () =>
              writeFileAtomic(
                path.join(paths.stateRoot, 'node-update.json'),
                `${JSON.stringify(terminal, null, 2)}\n`,
                { mode: 0o640 },
              ),
          );
        } catch (error) {
          input.onError?.(error);
          return buildNodeUpdateResult(
            state,
            'failed',
            nodeUpdateRefusalDetail('terminal-receipt-write-failed'),
            terminal.selfVerification,
          );
        }
        return terminal;
      },
    );
  } catch (error) {
    if (
      !entered &&
      error instanceof NodeStateLockTimeoutError &&
      error.lockName === 'node-update'
    )
      return buildNodeUpdateResult(
        state,
        'busy',
        'node-update-busy',
        'not-run',
        error.holder ?? undefined,
      );
    /* Cancelled while queued for the lock: nothing ran and nothing of this node was written. */
    if (!entered && input.signal?.aborted)
      return buildNodeUpdateResult(
        state,
        'cancelled',
        'Cancelled while waiting for another update on this node; nothing ran.',
      );
    return recordAndClassifyNodeUpdateRejection({
      updateInput: input,
      state,
      paths,
      error,
    });
  }
}
