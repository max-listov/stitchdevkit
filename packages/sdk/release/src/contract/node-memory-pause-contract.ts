import { RUN_PROGRESS_KINDS } from '../../../src/run-progress-kinds.ts';
import {
  contractBoolean,
  contractInt,
  contractNonEmptyString,
  contractString,
  contractUtcInstant,
} from './node-contract-primitives.ts';
import {
  contractArray,
  contractLiteral,
  contractNullable,
  contractObject,
  contractRecord,
  contractUnion,
  openEnum,
} from './node-contract-shape.ts';

/*
 * The stand pauses of a node, declared once. `node-stand-pauses-read --json` writes through
 * `.writer`, the node snapshot's memory section carries the same history records, and an observer
 * parses with `.reader` (`CompatibleNodeMemoryPauseSnapshotSchema`). A second, hand-kept reader
 * once expected `stands: string[]`, `returnedAt` and `recordedAt` in each history record while the
 * command wrote `stands: [{ name, reason }]`, `endedAt` and `interrupted`, and refused every real
 * answer that had a history. Pure browser-safe module: `zod` through `node-contract-shape.ts`.
 */

/** What a run is for, as it recorded itself; an older reader maps a newer kind to unknown. */
export const RunKindContract = openEnum(RUN_PROGRESS_KINDS);

/** A development stand declared pausable in `release-memory.json`, with the machine's stated reason. */
export const NodeMemoryPauseConfiguredStandContract = contractObject({
  name: contractNonEmptyString(256),
  reason: contractString(),
});

/** One recorded stand pause on this node, held now or waiting to settle after its return. */
export const NodeMemoryPauseEntryContract = contractObject({
  pid: contractInt({ min: 1 }),
  stands: contractArray(contractNonEmptyString(256)),
  pausedAt: contractUtcInstant(),
  returnedAt: contractNullable(contractUtcInstant()),
  state: openEnum(['active', 'returned', 'orphaned', 'unknown']),
  admissionId: contractNullable(contractNonEmptyString(64)),
  label: contractNullable(contractString({ min: 1 })),
  project: contractNullable(contractString({ min: 1 })),
  kind: contractNullable(RunKindContract),
  reasons: contractRecord(contractString()),
  expectedDurationMs: contractNullable(contractInt({ min: 1 })),
  expectedReturnAt: contractNullable(contractUtcInstant()),
});

/** How a paused stand left its pause, as the run that paused it or a later settle recorded. */
const NodeMemoryPauseOutcomeContract = openEnum([
  'returned',
  'started-again',
  'left-down',
  'started-externally',
]);

/** One run's pause, closed: the stands it held, when it ended and how they came back. */
export const NodeMemoryPauseHistoryEntryContract = contractObject({
  schema: contractLiteral('release-memory-pause-history/v1'),
  pid: contractInt({ min: 1 }),
  admissionId: contractNullable(contractNonEmptyString(64)),
  label: contractNullable(contractString({ min: 1 })),
  project: contractNullable(contractString({ min: 1 })),
  kind: contractNullable(RunKindContract),
  stands: contractArray(
    contractObject({
      name: contractNonEmptyString(256),
      reason: contractNullable(contractString()),
    }),
  ),
  pausedAt: contractUtcInstant(),
  endedAt: contractUtcInstant(),
  interrupted: contractBoolean(),
  outcome: NodeMemoryPauseOutcomeContract,
  detail: contractNullable(contractString({ min: 1 })),
});

/** The answer of `node-stand-pauses-read --json`. */
export const NodeMemoryPauseSnapshotContract = contractUnion([
  contractObject({
    status: contractLiteral('ok'),
    observedAt: contractUtcInstant(),
    pauses: contractArray(NodeMemoryPauseEntryContract),
    history: contractArray(NodeMemoryPauseHistoryEntryContract),
    configuredStands: contractArray(NodeMemoryPauseConfiguredStandContract),
  }),
  contractObject({
    status: contractLiteral('unmanaged'),
    observedAt: contractUtcInstant(),
  }),
  contractObject({
    status: contractLiteral('unavailable'),
    observedAt: contractUtcInstant(),
    reason: openEnum(['policy-unreadable', 'records-unreadable', 'record-invalid']),
    detail: contractString({ min: 1 }),
  }),
]);
