import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import { inspectRouteLogWriters } from '../route/route-log-writer.ts';
import type { OwnedLogGenerationState } from './log-generation-contract.ts';
import type { OwnedLogGenerationBinding } from './log-generation-owner.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
  snapshotOwnedGeneration,
  writeOwnedLogState,
} from './log-generation-storage.ts';

async function exists(file: string): Promise<boolean> {
  return (await lstatOrNull(file)) !== null;
}

/** Reconciliation accepts proven effects; it never repeats rename, truncate or eviction. */
export async function reconcileOwnedLogAction(
  input: OwnedLogGenerationBinding & {
    reviewedStateDigest: string;
    decision: 'accept-performed' | 'confirm-not-performed';
    /** Native runtime owners must resolve and inspect their own writer processes. */
    inspect?: typeof inspectRouteLogWriters;
  },
): Promise<OwnedLogGenerationState> {
  if (
    input.source.scope !== 'project' ||
    input.source.resetCapability !== 'preserve-inode'
  )
    throw new Error('project reconciliation cannot mutate shared security');
  if (input.source.kind.startsWith('runtime-') && !input.inspect)
    throw new Error('runtime reconciliation requires its owning writer inspector');
  const file = ownedLogStateFile(input.stateRoot, input.source.sourceId);
  return withKernelFileLock(`${file}.lock`, async () => {
    const state = await readOwnedLogState(file);
    if (!state?.pending) throw new Error('no pending generation action');
    if (canonicalDigest(state) !== input.reviewedStateDigest)
      throw new Error('reconciliation state digest mismatch');
    if (
      state.configDigest !== input.configDigest ||
      state.sourceId !== input.source.sourceId ||
      state.writerRevision !== input.source.writerId
    )
      throw new Error('reconciliation owner binding mismatch');
    const capturedAt = (input.now ?? (() => new Date()))().toISOString();
    if (Date.parse(capturedAt) < Date.parse(state.capturedAt))
      throw new Error('reconciliation clock moved backwards');
    const pending = state.pending;
    const recorded = state.generations.find(
      (generation) => generation.file === pending.from,
    );
    if (!recorded) throw new Error('pending generation absent from ledger');
    if (input.decision === 'confirm-not-performed') {
      if (pending.to && (await exists(pending.to)))
        throw new Error('rotation destination exists; action may be performed');
      await snapshotOwnedGeneration({
        file: pending.from,
        ordinal: recorded.ordinal,
        sourceId: state.sourceId,
        sealed: recorded.sealed,
        maxBytes: input.source.maxBytes,
        previous: recorded,
      });
    } else if (pending.action === 'evict') {
      if (await exists(pending.from)) throw new Error('eviction is not proven performed');
      state.generations = state.generations.filter(
        (generation) => generation.file !== pending.from,
      );
      state.retiredBefore = capturedAt;
    } else {
      if (!pending.to) throw new Error('rotation destination absent from intent');
      const writers = await (input.inspect ?? inspectRouteLogWriters)({
        sources: [input.source],
        inventorySha256: input.configDigest,
        capturedAt,
        retired: [{ device: `${recorded.device}`, inode: `${recorded.inode}` }],
      });
      if (writers.status !== 'verified')
        throw new Error(
          `reconciliation writer not verified:${writers.reasons.join(',')}`,
        );
      const sealed = await snapshotOwnedGeneration({
        file: pending.to,
        ordinal: recorded.ordinal,
        sourceId: state.sourceId,
        sealed: true,
        maxBytes: input.source.maxBytes,
        previous: recorded,
      });
      const active = await snapshotOwnedGeneration({
        file: input.source.file,
        ordinal: recorded.ordinal + 1,
        sourceId: state.sourceId,
        sealed: false,
        maxBytes: input.source.maxBytes,
      });
      if (active.device === sealed.device && active.inode === sealed.inode)
        throw new Error('rotation lacks a distinct active inode');
      state.generations = [...state.generations.slice(0, -1), sealed, active];
    }
    state.pending = null;
    state.capturedAt = capturedAt;
    state.revision++;
    await writeOwnedLogState(file, state);
    return state;
  });
}
