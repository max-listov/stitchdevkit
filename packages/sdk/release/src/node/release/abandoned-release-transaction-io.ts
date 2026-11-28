import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  GitShaSchema,
  lstatOrNull,
  parseJsonOrNull,
  presenceOf,
  ReleaseTransactionPlannedStagesSchema,
  ReleaseTransactionStageSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/index.ts';
import { kernelFlock } from '../../../../src/kernel-flock.ts';
import { RecordedGateScopeSchema } from '../../../../src/release-transaction-observation-contract.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import type { StageCapture } from '../../engine/command.ts';
import { ReleaseContentSchema } from '../../release/content-contract.ts';
import { observeRunEnvelopeScope } from '../../run/envelope-stop.ts';

const GATE_SCOPE_MAX_BYTES = 65_536;
const OUTCOME_FILE_MAX_BYTES = 1_048_576;
const MAX_CONTROLLER_OUTCOMES_SCANNED = 64;

export const ReleaseTransactionStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  invocationId: z.uuid(),
  version: ReleaseVersionSchema,
  candidateSha: GitShaSchema,
  intentDigest: Sha256HexSchema,
  state: ReleaseTransactionStageSchema,
  plannedStages: ReleaseTransactionPlannedStagesSchema,
  sealedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  tagObject: GitShaSchema.nullable(),
  suiteDigest: Sha256HexSchema.nullable(),
  releaseDigest: Sha256HexSchema.nullable(),
  receiptDigest: Sha256HexSchema.nullable(),
  channelStatementDigest: Sha256HexSchema.nullable(),
  channelRevision: z.number().int().positive().nullable(),
  verificationAt: UtcInstantSchema.nullable(),
  /** Accepted task composition sealed before packing; older transactions have no seal. */
  taskResultCompositionDigest: Sha256HexSchema.optional(),
  /** Committed source description sealed once; absent on historical transactions. */
  releaseContent: ReleaseContentSchema.optional(),
  transitionRevision: z.number().int().positive(),
  transitionDigest: Sha256HexSchema,
  previousTransitionDigest: Sha256HexSchema.nullable(),
});
export type ReleaseTransactionState = z.infer<typeof ReleaseTransactionStateSchema>;

const ControllerOutcomeDigestSchema = z.looseObject({
  schema: z.literal('canonical-release-controller-outcome/v1'),
  state: z.looseObject({ transitionDigest: Sha256HexSchema }),
});

type OwnedRead =
  | { status: 'ok'; text: string }
  | { status: 'absent' }
  | { status: 'unavailable'; reason: string };

type OwnedDir =
  | { status: 'ok'; dev: number; ino: number }
  | { status: 'absent' }
  | { status: 'unavailable'; reason: string };

export async function readOwnedRegularFile(
  file: string,
  expectedUid: number,
  maxBytes: number,
): Promise<OwnedRead> {
  const opened = await presenceOf(() =>
    open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  if (opened.status === 'absent') return { status: 'absent' };
  if (opened.status === 'unavailable')
    return { status: 'unavailable', reason: String(opened.cause) };
  try {
    const metadata = await opened.value.stat();
    if (
      !metadata.isFile() ||
      metadata.uid !== expectedUid ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0 ||
      metadata.size < 1 ||
      metadata.size > maxBytes
    ) {
      return { status: 'unavailable', reason: `file contract failed: ${file}` };
    }
    return { status: 'ok', text: await opened.value.readFile('utf8') };
  } finally {
    await opened.value.close();
  }
}

export async function statOwnedDirectory(
  dir: string,
  expectedUid: number,
): Promise<OwnedDir> {
  const opened = await presenceOf(() =>
    open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
  );
  if (opened.status === 'absent') return { status: 'absent' };
  if (opened.status === 'unavailable')
    return { status: 'unavailable', reason: String(opened.cause) };
  try {
    const metadata = await opened.value.stat();
    if (
      !metadata.isDirectory() ||
      metadata.uid !== expectedUid ||
      (metadata.mode & 0o022) !== 0
    ) {
      return { status: 'unavailable', reason: `directory contract failed: ${dir}` };
    }
    return { status: 'ok', dev: metadata.dev, ino: metadata.ino };
  } finally {
    await opened.value.close();
  }
}

async function lockMatchesDisk(input: {
  dir: string;
  dirIdentity: { dev: number; ino: number };
  lockFile: string;
  lockDev: number;
  lockIno: number;
}): Promise<boolean> {
  const [liveLock, liveDir] = await Promise.all([
    lstatOrNull(input.lockFile),
    lstatOrNull(input.dir),
  ]);
  return (
    liveLock !== null &&
    liveDir !== null &&
    liveLock.dev === input.lockDev &&
    liveLock.ino === input.lockIno &&
    liveDir.dev === input.dirIdentity.dev &&
    liveDir.ino === input.dirIdentity.ino
  );
}

/**
 * Non-destructively probes whether `transaction.lock` is currently unheld, releasing the flock
 * immediately before returning. Never creates `transaction.lock` and never holds the lock across
 * external commands (`systemctl show`) or journal reads during `--dry-run`.
 */
export async function probeTransactionLockFree(input: {
  dir: string;
  dirIdentity: { dev: number; ino: number };
  lockFile: string;
  expectedUid: number;
}): Promise<boolean> {
  const flock = await kernelFlock();
  const opened = await presenceOf(() =>
    open(
      input.lockFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ),
  );
  if (opened.status === 'absent') {
    const liveDir = await lstatOrNull(input.dir);
    return (
      liveDir !== null &&
      liveDir.dev === input.dirIdentity.dev &&
      liveDir.ino === input.dirIdentity.ino
    );
  }
  if (opened.status === 'unavailable') return false;
  let locked = false;
  try {
    const metadata = await opened.value.stat();
    if (
      !metadata.isFile() ||
      metadata.uid !== input.expectedUid ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0
    )
      return false;
    /* A question, not a claim: a shared lock is refused while a controller holds the file and excludes nobody else who asks. */
    locked = flock.tryLock(opened.value.fd, 'shared');
    if (!locked) return false;
    return await lockMatchesDisk({
      dir: input.dir,
      dirIdentity: input.dirIdentity,
      lockFile: input.lockFile,
      lockDev: metadata.dev,
      lockIno: metadata.ino,
    });
  } finally {
    try {
      if (locked) {
        try {
          flock.unlock(opened.value.fd);
        } catch {
          // tolerates: closing the handle below releases the kernel flock without masking a probe error.
        }
      }
    } finally {
      await opened.value.close();
    }
  }
}

/**
 * Acquires the transaction's exclusive flock in-process with O_NOFOLLOW and (dev, ino)
 * verification for mutating reconciliation.
 */
export async function withTransactionLock<T>(input: {
  dir: string;
  dirIdentity: { dev: number; ino: number };
  lockFile: string;
  expectedUid: number;
  action: () => Promise<T>;
}): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const flock = await kernelFlock();
  const opened = await presenceOf(() =>
    open(
      input.lockFile,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o640,
    ),
  );
  if (opened.status !== 'ok') return { acquired: false };
  let locked = false;
  try {
    const metadata = await opened.value.stat();
    if (
      !metadata.isFile() ||
      metadata.uid !== input.expectedUid ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o022) !== 0
    )
      return { acquired: false };
    locked = flock.tryLock(opened.value.fd, 'exclusive');
    if (!locked) return { acquired: false };
    if (
      !(await lockMatchesDisk({
        dir: input.dir,
        dirIdentity: input.dirIdentity,
        lockFile: input.lockFile,
        lockDev: metadata.dev,
        lockIno: metadata.ino,
      }))
    )
      return { acquired: false };
    return { acquired: true, value: await input.action() };
  } finally {
    try {
      if (locked) {
        try {
          flock.unlock(opened.value.fd);
        } catch {
          // tolerates: closing the handle below releases the kernel flock without masking an action error.
        }
      }
    } finally {
      await opened.value.close();
    }
  }
}

export async function checkGateScopeGone(input: {
  dir: string;
  expectedUid: number;
  captureScope?: StageCapture;
}): Promise<{ ok: true; unit: string | null } | { ok: false; reason: string }> {
  const read = await readOwnedRegularFile(
    path.join(input.dir, 'gate-scope.json'),
    input.expectedUid,
    GATE_SCOPE_MAX_BYTES,
  );
  if (read.status === 'absent') return { ok: true, unit: null };
  if (read.status === 'unavailable') return { ok: false, reason: read.reason };
  const parsed = RecordedGateScopeSchema.safeParse(parseJsonOrNull(read.text));
  if (!parsed.success) return { ok: false, reason: 'gate-scope.json is invalid' };
  const state = await observeRunEnvelopeScope({
    unit: parsed.data.unit,
    manager: parsed.data.manager,
    ...(input.captureScope ? { capture: input.captureScope } : {}),
  });
  if (state !== 'gone')
    return { ok: false, reason: `gate scope ${parsed.data.unit} is ${state}` };
  return { ok: true, unit: parsed.data.unit };
}

/**
 * Checks whether `recordTransactionFailure` already persisted a terminal controller outcome for
 * this exact transition. Fails closed as `unreadable` on any unreadable/symlinked/corrupt JSON
 * entry so a potential `evidenceRoot` is never moved aside without proof.
 */
export async function hasRecordedControllerOutcome(
  dir: string,
  transitionDigest: string,
  expectedUid: number,
): Promise<'present' | 'absent' | 'unreadable'> {
  const outcomesDir = path.join(dir, 'controller-outcomes');
  const checked = await statOwnedDirectory(outcomesDir, expectedUid);
  if (checked.status === 'absent') return 'absent';
  if (checked.status === 'unavailable') return 'unreadable';
  const listed = await presenceOf(() => readdir(outcomesDir, { withFileTypes: true }));
  if (listed.status === 'absent') return 'absent';
  if (listed.status === 'unavailable') return 'unreadable';
  let scanned = 0;
  for (const entry of listed.value) {
    if (!entry.name.endsWith('.json')) continue;
    if (!entry.isFile()) return 'unreadable';
    if (++scanned > MAX_CONTROLLER_OUTCOMES_SCANNED) return 'unreadable';
    const read = await readOwnedRegularFile(
      path.join(outcomesDir, entry.name),
      expectedUid,
      OUTCOME_FILE_MAX_BYTES,
    );
    if (read.status === 'absent') continue;
    if (read.status === 'unavailable') return 'unreadable';
    const parsed = ControllerOutcomeDigestSchema.safeParse(parseJsonOrNull(read.text));
    if (!parsed.success) return 'unreadable';
    if (parsed.data.state.transitionDigest === transitionDigest) return 'present';
  }
  return 'absent';
}
