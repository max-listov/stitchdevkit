import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  type CanonicalReleaseTransactionEvent,
  CanonicalReleaseTransactionEventSchema,
  canonicalDigest,
  mkdirExactMode,
  RELEASE_TRANSACTION_STAGES,
  withFileFence,
} from 'stitchdevkit';
import { durableFiles } from '../../packages/sdk/src/durable-file.ts';
import { publishImmutableManifest } from '../../packages/sdk/src/release-origin-storage-write.ts';
import { RELEASE_VERSION_PATTERN } from '../../packages/sdk/src/release-version.ts';
import {
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
  ReleaseTransitionRecordSchema,
} from './contract.ts';
import {
  eventFromState,
  mirrorProjection,
  readReceiptForState,
} from './observation-events.ts';
import {
  ControllerOutcomeSchema,
  CorruptExistingObservationRecordError,
  compareVersionDirectories,
  eventFiles,
  observationRoot,
  opaque,
  readOwned,
  transactionRoot,
} from './observation-files.ts';
import { createObservationReads } from './observation-reads.ts';

export type CanonicalReleaseObservationStore = ReturnType<
  typeof createCanonicalReleaseObservationStore
>;

export function createCanonicalReleaseObservationStore(input: {
  stateRoot: string;
  expectedUid?: number;
  mirrorEnabled?: boolean;
  observeExistingEventRead?: () => void;
}) {
  const expectedUid = input.expectedUid ?? 0;
  const root = observationRoot(input.stateRoot);

  type EventInventory = {
    eventIds: Set<string>;
    lastSequence: number;
  };

  async function loadEventInventory(): Promise<EventInventory> {
    const files = await eventFiles(root);
    const eventIds = new Set<string>();
    for (const entry of files) {
      let existing: CanonicalReleaseTransactionEvent;
      try {
        existing = CanonicalReleaseTransactionEventSchema.parse(
          JSON.parse(await readOwned(entry.file, expectedUid)),
        );
      } catch {
        throw new CorruptExistingObservationRecordError();
      }
      input.observeExistingEventRead?.();
      eventIds.add(existing.eventId);
    }
    return {
      eventIds,
      lastSequence: files.at(-1)?.sequence ?? 0,
    };
  }

  async function appendStateWithinFence(
    inventory: EventInventory,
    state: ReleaseTransactionState,
    terminalOutcome: CanonicalReleaseTransactionEvent['terminalOutcome'],
    eventKind: CanonicalReleaseTransactionEvent['eventKind'],
    occurredAt: string,
  ): Promise<void> {
    const eventIdentity = {
      invocationId: state.invocationId,
      transitionDigest: state.transitionDigest,
      terminalOutcome,
      eventKind,
    };
    const identityMirror =
      eventKind === 'mirror' && state.state === 'release-verified'
        ? await mirrorProjection({
            stateRoot: input.stateRoot,
            version: state.version,
            expectedUid,
            mirrorEnabled: input.mirrorEnabled ?? false,
            fallbackObservedAt: occurredAt,
          })
        : null;
    const eventId = canonicalDigest(
      eventKind === 'mirror'
        ? {
            ...eventIdentity,
            mirrorProjectionDigest: identityMirror?.projectionDigest ?? null,
          }
        : eventIdentity,
    );
    if (inventory.eventIds.has(eventId)) return;
    const receipt = await readReceiptForState({
      stateRoot: input.stateRoot,
      state,
      expectedUid,
    });
    const mirror =
      state.state === 'release-verified'
        ? (identityMirror ??
          (await mirrorProjection({
            stateRoot: input.stateRoot,
            version: state.version,
            expectedUid,
            mirrorEnabled: input.mirrorEnabled ?? false,
            fallbackObservedAt: occurredAt,
          })))
        : null;
    const ownerSequence = inventory.lastSequence + 1;
    const cursor = opaque({ eventId, ownerSequence });
    const event = eventFromState({
      state,
      ownerSequence,
      cursor,
      eventId,
      eventKind,
      occurredAt:
        eventKind === 'mirror' ? (mirror?.observedAt ?? occurredAt) : occurredAt,
      terminalOutcome,
      receipt,
      mirror,
    });
    const target = path.join(
      root,
      'entries',
      `${ownerSequence.toString().padStart(12, '0')}.json`,
    );
    const staged = `${target}.${process.pid}.next`;
    await durableFiles.replace(`${JSON.stringify(event, null, 2)}\n`, staged);
    try {
      await publishImmutableManifest(staged, target);
    } finally {
      await rm(staged, { force: true });
    }
    inventory.eventIds.add(eventId);
    inventory.lastSequence = ownerSequence;
  }

  async function appendState(
    state: ReleaseTransactionState,
    terminalOutcome: CanonicalReleaseTransactionEvent['terminalOutcome'] = state.state ===
    'release-verified'
      ? 'release-verified'
      : null,
    eventKind: CanonicalReleaseTransactionEvent['eventKind'] = terminalOutcome &&
    terminalOutcome !== 'release-verified'
      ? 'terminal'
      : 'transition',
    occurredAt = state.updatedAt,
  ): Promise<void> {
    await mkdirExactMode(path.join(root, 'entries'), { mode: 0o750, recursive: true });
    const locked = await withFileFence({
      lockFile: path.join(root, 'append.lock'),
      action: async () => {
        const inventory = await loadEventInventory();
        await appendStateWithinFence(
          inventory,
          state,
          terminalOutcome,
          eventKind,
          occurredAt,
        );
      },
    });
    if (!locked.acquired) throw new Error('Canonical observation append is fenced');
  }

  async function recordCaptureFailure(state: ReleaseTransactionState, error: unknown) {
    const failure = {
      schema: 'canonical-release-observation-failure/v1',
      invocationId: state.invocationId,
      transitionDigest: state.transitionDigest,
      failedAt: new Date().toISOString(),
      message: error instanceof Error ? error.message.slice(0, 2_000) : 'unknown failure',
    };
    // tolerates: the failure record is a witness written while another failure is already being handled; losing it changes no transaction state.
    await durableFiles
      .replace(
        `${JSON.stringify(failure, null, 2)}\n`,
        path.join(root, 'failures', `${state.transitionDigest}.json`),
      )
      .catch(() => undefined);
  }

  async function capture(state: ReleaseTransactionState): Promise<void> {
    await appendState(state).catch(async (error: unknown) => {
      await recordCaptureFailure(state, error);
    });
  }

  async function reconcile(): Promise<void> {
    await mkdirExactMode(path.join(root, 'entries'), { mode: 0o750, recursive: true });
    const locked = await withFileFence({
      lockFile: path.join(root, 'append.lock'),
      action: async () => {
        const inventory = await loadEventInventory();
        const appendRecovered = async (
          state: ReleaseTransactionState,
          terminalOutcome: CanonicalReleaseTransactionEvent['terminalOutcome'],
          eventKind: CanonicalReleaseTransactionEvent['eventKind'],
          occurredAt: string,
        ) => {
          await appendStateWithinFence(
            inventory,
            state,
            terminalOutcome,
            eventKind,
            occurredAt,
          ).catch(async (error: unknown) => {
            await recordCaptureFailure(state, error);
          });
        };
        const directories = (
          await readdir(input.stateRoot, { withFileTypes: true })
        ).sort((left, right) => compareVersionDirectories(left.name, right.name));
        for (const directory of directories) {
          if (!directory.isDirectory() || !RELEASE_VERSION_PATTERN.test(directory.name))
            continue;
          const txRoot = transactionRoot(input.stateRoot, directory.name);
          const outcomeFiles = await readdir(
            path.join(txRoot, 'controller-outcomes'),
          ).catch((error: unknown): string[] => {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
              return [];
            throw error;
          });
          const appendOutcomes = async () => {
            for (const outcomeFile of outcomeFiles.sort()) {
              const outcome = ControllerOutcomeSchema.parse(
                JSON.parse(
                  await readOwned(
                    path.join(txRoot, 'controller-outcomes', outcomeFile),
                    expectedUid,
                  ),
                ),
              );
              await appendRecovered(
                outcome.state,
                outcome.outcome,
                'terminal',
                outcome.occurredAt,
              );
            }
          };
          const finalStateRaw = await readOwned(
            path.join(txRoot, 'state.json'),
            expectedUid,
          ).catch((error: unknown) => {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
              return null;
            throw error;
          });
          if (!finalStateRaw) {
            if (outcomeFiles.length > 0) {
              await appendOutcomes();
              continue;
            }
            throw new Error(`Canonical transaction ${directory.name} has no state`);
          }
          const finalState = ReleaseTransactionStateSchema.parse(
            JSON.parse(finalStateRaw),
          );
          for (
            let revision = 1;
            revision <= finalState.transitionRevision;
            revision += 1
          ) {
            const record = ReleaseTransitionRecordSchema.parse(
              JSON.parse(
                await readOwned(
                  path.join(
                    txRoot,
                    'journal',
                    `${revision.toString().padStart(12, '0')}.json`,
                  ),
                  expectedUid,
                ),
              ),
            );
            const stageIndex = RELEASE_TRANSACTION_STAGES.indexOf(record.state);
            const state = ReleaseTransactionStateSchema.parse({
              ...finalState,
              state: record.state,
              updatedAt: record.recordedAt,
              transitionRevision: record.revision,
              transitionDigest: record.recordDigest,
              previousTransitionDigest: record.previousDigest,
              suiteDigest: stageIndex >= 4 ? finalState.suiteDigest : null,
              releaseDigest: stageIndex >= 4 ? finalState.releaseDigest : null,
              receiptDigest: stageIndex >= 6 ? finalState.receiptDigest : null,
              channelStatementDigest:
                stageIndex >= 6 ? finalState.channelStatementDigest : null,
              channelRevision: stageIndex >= 6 ? finalState.channelRevision : null,
            });
            await appendRecovered(
              state,
              state.state === 'release-verified' ? 'release-verified' : null,
              'transition',
              state.updatedAt,
            );
          }
          await appendOutcomes();
        }
      },
    });
    if (!locked.acquired) throw new Error('Canonical observation reconcile is fenced');
  }

  return {
    appendState,
    capture,
    reconcile,
    ...createObservationReads({
      stateRoot: input.stateRoot,
      root,
      expectedUid,
      reconcile,
    }),
  };
}
