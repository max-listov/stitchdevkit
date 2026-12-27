import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  EPOCH_BASELINE_SCHEMA,
  type EpochBaseline,
  type EpochBaselineField,
  EpochBaselineSchema,
  type EpochOpenRequest,
  type EpochOpenResult,
} from './baseline-contract.ts';

const BASELINE_FILE_MODE = 0o640;
const STORE_DIRECTORY_MODE = 0o750;

/** Which epoch this is: an open request always states these, and a repeat must match all of them. */
const IDENTITY_FIELDS: readonly EpochBaselineField[] = [
  'epochId',
  'subject',
  'cadence',
  'scope',
];
/** Facts of the moment the epoch began: compared only when a request states them, never recomputed. */
const STATED_FIELDS: readonly EpochBaselineField[] = [
  'releaseSha',
  'startedAt',
  'auditNotBefore',
  'openedBy',
];
/** No audit before two days of data: the floor under an unscheduled slice. */
const AUDIT_NOT_BEFORE_DAYS = 2;
const MS_PER_DAY = 86_400_000;

/** Two days after the epoch began. */
export function auditNotBeforeOf(startedAt: string): string {
  return new Date(
    Date.parse(startedAt) + AUDIT_NOT_BEFORE_DAYS * MS_PER_DAY,
  ).toISOString();
}

export class EpochBaselineConflictError extends Error {
  readonly fields: readonly EpochBaselineField[];
  constructor(epochId: string, fields: readonly EpochBaselineField[]) {
    super(`${epochId} is already open with other ${fields.join(', ')}`);
    this.name = 'EpochBaselineConflictError';
    this.fields = fields;
  }
}

export function epochStoreRoot(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state', 'runtime', 'epochs');
}

export function activeBaselineFile(runtimeRoot: string): string {
  return path.join(epochStoreRoot(runtimeRoot), 'active.json');
}

/** `/` is the only separator an epoch id has and `_` is outside its alphabet, so this is injective. */
export function closedBaselineFile(runtimeRoot: string, epochId: string): string {
  return path.join(
    epochStoreRoot(runtimeRoot),
    'closed',
    `${epochId.replaceAll('/', '_')}.json`,
  );
}

async function readBaselineFile(file: string): Promise<EpochBaseline | null> {
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (text === null) return null;
  try {
    return EpochBaselineSchema.parse(JSON.parse(text));
  } catch (cause) {
    throw new Error(`epoch-baseline-corrupt: ${file}`, { cause });
  }
}

export function readActiveBaseline(runtimeRoot: string): Promise<EpochBaseline | null> {
  return readBaselineFile(activeBaselineFile(runtimeRoot));
}

async function writeBaseline(file: string, baseline: EpochBaseline): Promise<void> {
  await mkdirExactMode(path.dirname(file), {
    mode: STORE_DIRECTORY_MODE,
    recursive: true,
  });
  await writeFileAtomic(
    file,
    `${JSON.stringify(EpochBaselineSchema.parse(baseline))}\n`,
    {
      mode: BASELINE_FILE_MODE,
      durability: 'directory',
    },
  );
}

/**
 * The fields of the request that differ from what is recorded; absent and present differ.
 * A fact of the epoch's beginning that the request leaves to the host is not a difference:
 * the host's clock moves between two attempts, the record does not.
 */
function changedFields(
  recorded: EpochBaseline,
  request: EpochOpenRequest,
): EpochBaselineField[] {
  const compared = [
    ...IDENTITY_FIELDS,
    ...STATED_FIELDS.filter((field) => request[field] !== undefined),
  ];
  return compared.filter(
    (field) =>
      canonicalJson(recorded[field] ?? null) !== canonicalJson(request[field] ?? null),
  );
}

/** A closed record is evidence: the same epoch may be archived again unchanged, never rewritten. */
async function archive(runtimeRoot: string, previous: EpochBaseline): Promise<string> {
  const file = closedBaselineFile(runtimeRoot, previous.epochId);
  const existing = await readBaselineFile(file);
  if (existing && canonicalJson(existing) !== canonicalJson(previous))
    throw new Error(`epoch-closed-baseline-differs: ${file}`);
  if (!existing) await writeBaseline(file, previous);
  return file;
}

/**
 * Record the start of an epoch, once.
 *
 * Opening the epoch that is already active changes nothing when every field of the
 * request matches the record, and is refused by field name when any differs: a repeated
 * open must not move the point the window is measured from. Opening another epoch
 * archives the previous point under `closed/` before the new one replaces it.
 * The host's clock stamps `startedAt`, inside the same lock as the write, unless the
 * request states it (an adoption); `auditNotBefore` follows from it unless stated too.
 */
export function openBaseline(input: {
  runtimeRoot: string;
  request: EpochOpenRequest;
  now?: () => Date;
}): Promise<EpochOpenResult> {
  const { runtimeRoot, request } = input;
  const lock = path.join(epochStoreRoot(runtimeRoot), '.lock');
  return withKernelFileLock(lock, async () => {
    const previous = await readActiveBaseline(runtimeRoot);
    if (previous?.epochId === request.epochId) {
      const changed = changedFields(previous, request);
      if (changed.length > 0)
        throw new EpochBaselineConflictError(request.epochId, changed);
      return { schema: 'epoch-open-result/v1', outcome: 'unchanged', baseline: previous };
    }
    const archived = previous ? await archive(runtimeRoot, previous) : undefined;
    const startedAt =
      request.startedAt ?? (input.now ?? (() => new Date()))().toISOString();
    const baseline: EpochBaseline = {
      schema: EPOCH_BASELINE_SCHEMA,
      ...request,
      startedAt,
      auditNotBefore: request.auditNotBefore ?? auditNotBeforeOf(startedAt),
    };
    await writeBaseline(activeBaselineFile(runtimeRoot), baseline);
    return {
      schema: 'epoch-open-result/v1',
      outcome: archived ? 'replaced' : 'opened',
      baseline,
      ...(archived ? { archived } : {}),
    };
  });
}
