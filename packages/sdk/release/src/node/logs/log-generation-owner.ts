import { rename, unlink } from 'node:fs/promises';
import { lstatOrNull } from '../../../../src/index.ts';
import type { OwnedLogSource } from '../../contract/owned-log.ts';
import type { RouteLogWriterReceipt } from '../../contract/route-logging.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import {
  inspectRouteLogWriters,
  prepareRouteLogSources,
} from '../route/route-log-writer.ts';
import type {
  OwnedLogGenerationState,
  RetainedLogGeneration,
} from './log-generation-contract.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
  snapshotOwnedGeneration,
  writeOwnedLogState,
} from './log-generation-storage.ts';

export interface OwnedLogGenerationBinding {
  stateRoot: string;
  source: OwnedLogSource;
  configDigest: string;
  /**
   * How `initializeOwnedLogGenerations` handles a changed `configDigest` or `writerId` when no
   * rotation is pending: `'refuse'` (default) rejects drift; `'reseal'` archives the superseded
   * ledger and starts a fresh frontier (used after verified route-logging policy cutover).
   */
  onOwnerBindingChange?: 'refuse' | 'reseal';
  now?: () => Date;
}
function now(binding: OwnedLogGenerationBinding): string {
  return (binding.now ?? (() => new Date()))().toISOString();
}
function assertOwner(state: OwnedLogGenerationState, binding: OwnedLogGenerationBinding) {
  if (
    state.sourceId !== binding.source.sourceId ||
    state.configDigest !== binding.configDigest ||
    state.writerRevision !== binding.source.writerId
  )
    throw new Error('generation owner binding changed');
  if (Date.parse(now(binding)) < Date.parse(state.capturedAt))
    throw new Error('generation owner clock moved backwards');
}
function assertBinding(
  state: OwnedLogGenerationState,
  binding: OwnedLogGenerationBinding,
) {
  assertOwner(state, binding);
  if (state.pending) throw new Error('ambiguous owner action requires reconciliation');
}

/** Admission establishes a real frontier; pre-frontier history remains unavailable. */
export async function initializeOwnedLogGenerations(
  binding: OwnedLogGenerationBinding,
): Promise<OwnedLogGenerationState> {
  const file = ownedLogStateFile(binding.stateRoot, binding.source.sourceId);
  return withKernelFileLock(`${file}.lock`, async () => {
    const existing = await readOwnedLogState(file);
    if (existing) {
      if (existing.pending)
        throw new Error('ambiguous owner action requires reconciliation');
      const capturedAt = now(binding);
      if (Date.parse(capturedAt) < Date.parse(existing.capturedAt))
        throw new Error('generation owner clock moved backwards');
      if (existing.sourceId !== binding.source.sourceId)
        throw new Error('generation owner binding changed');
      const bindingChanged =
        existing.configDigest !== binding.configDigest ||
        existing.writerRevision !== binding.source.writerId;
      if (!bindingChanged) return existing;
      if (binding.onOwnerBindingChange !== 'reseal') {
        throw new Error('generation owner binding changed');
      }
      /* Archive the superseded ledger beside it before sealing a new cutover frontier. */
      await writeOwnedLogState(`${file}.superseded-${existing.revision}.json`, existing);
      const generation = await snapshotOwnedGeneration({
        file: binding.source.file,
        ordinal: 0,
        sourceId: binding.source.sourceId,
        sealed: false,
        maxBytes: binding.source.maxBytes,
      });
      const resealed: OwnedLogGenerationState = {
        schema: 'owned-log-generations/v1',
        sourceId: binding.source.sourceId,
        configDigest: binding.configDigest,
        writerRevision: binding.source.writerId,
        startedAt: capturedAt,
        capturedAt,
        retiredBefore: capturedAt,
        revision: existing.revision + 1,
        generations: [generation],
        pending: null,
      };
      await writeOwnedLogState(file, resealed);
      return resealed;
    }
    const generation = await snapshotOwnedGeneration({
      file: binding.source.file,
      ordinal: 0,
      sourceId: binding.source.sourceId,
      sealed: false,
      maxBytes: binding.source.maxBytes,
    });
    const capturedAt = now(binding);
    const state: OwnedLogGenerationState = {
      schema: 'owned-log-generations/v1',
      sourceId: binding.source.sourceId,
      configDigest: binding.configDigest,
      writerRevision: binding.source.writerId,
      startedAt: capturedAt,
      capturedAt,
      retiredBefore: null,
      revision: 0,
      generations: [generation],
      pending: null,
    };
    await writeOwnedLogState(file, state);
    return state;
  });
}

/** What a rotation needs beyond the ledger: where the writer's logs live and how it reopens them. */
export type OwnedRouteLogRotation = OwnedLogGenerationBinding & {
  logRoot: string;
  reopen: () => Promise<void>;
  inspect?: typeof inspectRouteLogWriters;
};

function assertRotatable(binding: OwnedRouteLogRotation) {
  if (
    binding.source.scope !== 'project' ||
    binding.source.resetCapability !== 'preserve-inode'
  )
    throw new Error('project rotation cannot mutate shared security');
  if (binding.source.kind.startsWith('runtime-') && !binding.inspect)
    throw new Error('runtime rotation requires its owning writer inspector');
}

/**
 * Renames the active generation aside and has the writer open a fresh one.
 *
 * The writer is made able to reach its directory before anything moves, so a node whose writer
 * could not reopen is refused untouched. A rename the writer then does not follow is undone while
 * the fresh file is still empty (`settleRotation`), so a failed rotation leaves the log where it was.
 */
export async function rotateOwnedRouteLog(
  binding: OwnedRouteLogRotation,
): Promise<OwnedLogGenerationState> {
  assertRotatable(binding);
  const file = ownedLogStateFile(binding.stateRoot, binding.source.sourceId);
  return withKernelFileLock(`${file}.lock`, async () => {
    const state = await readOwnedLogState(file);
    if (!state) throw new Error('generation owner was not initialized');
    assertBinding(state, binding);
    const active = state.generations.at(-1);
    if (!active || active.file !== binding.source.file || active.sealed)
      throw new Error('active generation absent');
    await prepareRouteLogSources([binding.source], { logRoot: binding.logRoot });
    await snapshotOwnedGeneration({
      file: active.file,
      ordinal: active.ordinal,
      sourceId: state.sourceId,
      sealed: false,
      maxBytes: binding.source.maxBytes,
      previous: active,
    });
    const rotatedFile = `${active.file}.epoch-${active.ordinal}`;
    state.pending = {
      action: 'rotate',
      from: active.file,
      to: rotatedFile,
      recordedAt: now(binding),
    };
    await writeOwnedLogState(file, state);
    await rename(active.file, rotatedFile);
    return settleRotation(binding, file, state, active);
  });
}

/**
 * Finishes a rotation whose rename is proven and whose reopen never was.
 *
 * The rename is proven when the destination the intent recorded is the very inode the ledger holds
 * as active; then the only step missing is the writer's reopen, which repeats safely. A pending
 * action that proves less — an eviction, a rename that may not have happened — stays for an operator
 * to reconcile by digest, and this returns `null`.
 */
export async function resumeOwnedRouteLogRotation(
  binding: OwnedRouteLogRotation,
): Promise<OwnedLogGenerationState | null> {
  assertRotatable(binding);
  const file = ownedLogStateFile(binding.stateRoot, binding.source.sourceId);
  return withKernelFileLock(`${file}.lock`, async () => {
    const state = await readOwnedLogState(file);
    const pending = state?.pending;
    if (!state || pending?.action !== 'rotate' || pending.to === null) return null;
    assertOwner(state, binding);
    const active = state.generations.at(-1);
    if (!active || active.file !== pending.from || active.sealed) return null;
    const moved = await lstatOrNull(pending.to);
    if (moved?.dev !== active.device || moved.ino !== active.inode) return null;
    return settleRotation(binding, file, state, active);
  });
}

async function verifiedReopen(
  binding: OwnedRouteLogRotation,
  retired: RetainedLogGeneration,
): Promise<string[]> {
  try {
    await prepareRouteLogSources([binding.source], { logRoot: binding.logRoot });
    await binding.reopen();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const deadline = Date.now() + 3000;
  let evidence: RouteLogWriterReceipt | undefined;
  do {
    evidence = await (binding.inspect ?? inspectRouteLogWriters)({
      sources: [binding.source],
      inventorySha256: binding.configDigest,
      capturedAt: now(binding),
      retired: [{ device: `${retired.device}`, inode: `${retired.inode}` }],
    });
    if (evidence.status === 'verified') return [];
    await Bun.sleep(10);
  } while (Date.now() < deadline);
  return evidence.reasons;
}

/**
 * The rename is done; the writer either follows it and the generation is sealed, or it is undone.
 *
 * Undoing renames the retired file back over the fresh one, which loses nothing only while the fresh
 * file is empty — no writer followed the rename into it. A fresh file that already holds bytes is
 * not overwritten, and the action stays pending with the reason, for the next run or an operator.
 */
async function settleRotation(
  binding: OwnedRouteLogRotation,
  file: string,
  state: OwnedLogGenerationState,
  active: RetainedLogGeneration,
): Promise<OwnedLogGenerationState> {
  const pending = state.pending;
  if (pending?.action !== 'rotate' || pending.to === null)
    throw new Error('no pending rotation to settle');
  const reasons = await verifiedReopen(binding, active);
  if (reasons.length > 0) {
    const fresh = await lstatOrNull(pending.from);
    if (fresh !== null && (!fresh.isFile() || fresh.size > 0))
      throw new Error(`rotation-reopen-unverified:${reasons.join(',')}; still pending`);
    await rename(pending.to, pending.from);
    state.pending = null;
    state.revision++;
    state.capturedAt = now(binding);
    await writeOwnedLogState(file, state);
    throw new Error(`rotation-reopen-unverified:${reasons.join(',')}; rolled back`);
  }
  const sealed = await snapshotOwnedGeneration({
    file: pending.to,
    ordinal: active.ordinal,
    sourceId: state.sourceId,
    sealed: true,
    maxBytes: binding.source.maxBytes,
    previous: active,
  });
  const next = await snapshotOwnedGeneration({
    file: binding.source.file,
    ordinal: active.ordinal + 1,
    sourceId: state.sourceId,
    sealed: false,
    maxBytes: binding.source.maxBytes,
  });
  state.generations = [...state.generations.slice(0, -1), sealed, next];
  state.pending = null;
  state.revision++;
  state.capturedAt = now(binding);
  await writeOwnedLogState(file, state);
  while (state.generations.length > binding.source.maxGenerations) {
    const oldest = state.generations[0];
    if (!oldest?.sealed) throw new Error('retention refuses active generation eviction');
    state.pending = {
      action: 'evict',
      from: oldest.file,
      to: null,
      recordedAt: now(binding),
    };
    await writeOwnedLogState(file, state);
    await unlink(oldest.file);
    state.generations.shift();
    state.pending = null;
    state.retiredBefore = state.capturedAt;
    state.revision++;
    await writeOwnedLogState(file, state);
  }
  return state;
}

/**
 * After the active file was truncated in place, the ledger begins again from it.
 *
 * Truncation shrinks a file the ledger recorded at a larger size, which every later
 * capture would report as a truncation drift, and it leaves the ledger naming sealed
 * generations that were deleted. The ledger therefore keeps one generation, the active
 * file at its present state, with its frontier moved to now: history before it is
 * unavailable, exactly as it is before a first admission.
 */
export async function restartOwnedLogGenerations(
  binding: OwnedLogGenerationBinding,
): Promise<OwnedLogGenerationState> {
  if (
    binding.source.scope !== 'project' ||
    binding.source.resetCapability !== 'preserve-inode'
  )
    throw new Error('project reset cannot mutate shared security');
  const file = ownedLogStateFile(binding.stateRoot, binding.source.sourceId);
  return withKernelFileLock(`${file}.lock`, async () => {
    const state = await readOwnedLogState(file);
    if (!state) throw new Error('generation owner was not initialized');
    assertBinding(state, binding);
    const active = state.generations.at(-1);
    if (!active || active.file !== binding.source.file || active.sealed)
      throw new Error('active generation absent');
    const frontier = await snapshotOwnedGeneration({
      file: active.file,
      ordinal: active.ordinal + 1,
      sourceId: state.sourceId,
      sealed: false,
      maxBytes: binding.source.maxBytes,
    });
    const restartedAt = now(binding);
    const restarted: OwnedLogGenerationState = {
      ...state,
      startedAt: restartedAt,
      capturedAt: restartedAt,
      retiredBefore: restartedAt,
      revision: state.revision + 1,
      generations: [frontier],
    };
    await writeOwnedLogState(file, restarted);
    return restarted;
  });
}
