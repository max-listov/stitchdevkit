import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { type WorkOwner, WorkOwnerSchema } from 'stitchkit/service-host/work';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  type RunProgressKind,
  RunProgressKindSchema,
} from '../../../src/run-progress-contract.ts';
import { removeRunCwd, writeRunCwd } from './run-cwd.ts';
import {
  type RunDescription,
  removeRunDescription,
  writeRunDescription,
} from './run-description.ts';
import { type RunExpected, removeRunExpected, writeRunExpected } from './run-expected.ts';
import { removeRunNeeds, writeRunNeeds } from './run-needs.ts';
import { type RunOrigin, removeRunOrigin, writeRunOrigin } from './run-origin.ts';
import { removeRunRepeat } from './run-supersede.ts';
import { RunScopeUnitSchema } from './workload/scope.ts';

/**
 * Whom a node's run place was given to: the project it stands for and the scope its processes
 * live in, beside the admission that counts it.
 *
 * The admission registry (`run-admissions/v2`) and queue (`run-queue/v1`) are read strictly by
 * every DevKit installed on the node, and a field or unit shape an older version does not know
 * makes the shared registry unreadable to it, blocking other projects on the same host. So all
 * observer metadata — place attribution (`<admissionId>.json`), verified launcher
 * (`launcher-<admissionId>.json`) and waiter scope/launcher (`waiter-<waitId>.json`) — lives as
 * per-id sidecar files under `run-places/`: older readers never open them, and `readNodeQueue()`
 * joins them to each live holder and waiter.
 */
const RunPlaceRecordSchema = z.strictObject({
  schema: z.literal('run-place/v1'),
  admissionId: z.uuid(),
  /** The project the run stands in line for, `null` when neither the caller nor a passport names one. */
  project: z.string().min(1).nullable(),
  /** The scope the run's processes are started in. */
  unit: z.string().regex(/^devkit-run-[0-9a-f]{12}\.scope$/),
  manager: z.enum(['user', 'system']),
});
type RunPlaceRecord = z.infer<typeof RunPlaceRecordSchema>;

/** What a place is given for, before its admission id exists. */
export type RunPlaceOwner = Omit<RunPlaceRecord, 'schema' | 'admissionId'>;

const RunLauncherRecordSchema = z.strictObject({
  schema: z.literal('run-launcher/v1'),
  admissionId: z.uuid(),
  /** Optional project attribution for queue-only holders that have no systemd cgroup scope. */
  project: z.string().min(1).nullable().optional(),
  launchedBy: WorkOwnerSchema.optional(),
  kind: RunProgressKindSchema.optional(),
});
type RunLauncherRecord = z.infer<typeof RunLauncherRecordSchema>;

const RunWaiterScopeSchema = z.strictObject({
  unit: RunScopeUnitSchema,
  manager: z.enum(['user', 'system']),
});

const RunWaiterMetaSchema = z.strictObject({
  schema: z.literal('run-waiter-meta/v1'),
  waitId: z.uuid(),
  scope: RunWaiterScopeSchema.optional(),
  launchedBy: WorkOwnerSchema.optional(),
  kind: RunProgressKindSchema.optional(),
});
type RunWaiterMeta = z.infer<typeof RunWaiterMetaSchema>;

function runPlacesDirMode(): number {
  return process.platform === 'linux' ? 0o2770 : 0o770;
}

function runPlaceFile(stateRoot: string, admissionId: string): string {
  return path.join(stateRoot, 'run-places', `${z.uuid().parse(admissionId)}.json`);
}

function runLauncherFile(stateRoot: string, admissionId: string): string {
  return path.join(
    stateRoot,
    'run-places',
    `launcher-${z.uuid().parse(admissionId)}.json`,
  );
}

function runWaiterMetaFile(stateRoot: string, waitId: string): string {
  return path.join(stateRoot, 'run-places', `waiter-${z.uuid().parse(waitId)}.json`);
}

/** Written before the admission that names it, so a reader that sees the holder finds its record. */
export async function writeRunPlaceRecord(
  stateRoot: string,
  admissionId: string,
  owner: RunPlaceOwner,
): Promise<void> {
  const file = runPlaceFile(stateRoot, admissionId);
  /* Two users share the admission root, as the registry beside it explains: group-writable setgid so either user creates and renames records beside the registry. */
  await mkdirExactMode(path.dirname(file), {
    mode: runPlacesDirMode(),
    recursive: true,
  });
  await writeFileAtomic(
    file,
    `${JSON.stringify(
      RunPlaceRecordSchema.parse({ schema: 'run-place/v1', admissionId, ...owner }),
      null,
      2,
    )}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/**
 * The record of a held place, or `null` when it has none: a place taken by a DevKit that wrote
 * none, or one taken outside a bounded envelope. A record that exists and does not parse is a
 * failure of the reader, not a place without an owner.
 */
export async function readRunPlaceRecord(
  stateRoot: string,
  admissionId: string,
): Promise<RunPlaceRecord | null> {
  const raw = await readFile(runPlaceFile(stateRoot, admissionId), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  return raw === null ? null : RunPlaceRecordSchema.parse(JSON.parse(raw));
}

/** Removed with the admission it describes, whether the place was given back or reclaimed. */
export async function removeRunPlaceRecord(
  stateRoot: string,
  admissionId: string,
): Promise<void> {
  await rm(runPlaceFile(stateRoot, admissionId), { force: true });
}

/** Written beside the admission so older readers of `run-admissions/v2` stay compatible. */
export async function writeRunLauncherRecord(
  stateRoot: string,
  admissionId: string,
  meta: {
    project?: string | null;
    cwd?: string | null;
    launchedBy?: WorkOwner;
    kind?: RunProgressKind;
    origin?: RunOrigin;
    expected?: RunExpected;
    needs?: readonly string[];
  },
): Promise<void> {
  if (
    meta.project === undefined &&
    !meta.cwd &&
    meta.launchedBy === undefined &&
    meta.kind === undefined &&
    meta.origin === undefined &&
    meta.expected === undefined &&
    (meta.needs === undefined || meta.needs.length === 0)
  )
    return;
  const file = runLauncherFile(stateRoot, admissionId);
  await mkdirExactMode(path.dirname(file), {
    mode: runPlacesDirMode(),
    recursive: true,
  });
  if (meta.cwd) await writeRunCwd(stateRoot, admissionId, meta.cwd);
  if (meta.origin) await writeRunOrigin(stateRoot, admissionId, meta.origin);
  if (meta.expected) await writeRunExpected(stateRoot, admissionId, meta.expected);
  if (meta.needs && meta.needs.length > 0)
    await writeRunNeeds(stateRoot, admissionId, meta.needs);
  await writeFileAtomic(
    file,
    `${JSON.stringify(
      RunLauncherRecordSchema.parse({
        schema: 'run-launcher/v1',
        admissionId,
        ...(meta.project === undefined ? {} : { project: meta.project }),
        ...(meta.launchedBy ? { launchedBy: meta.launchedBy } : {}),
        ...(meta.kind ? { kind: meta.kind } : {}),
      }),
      null,
      2,
    )}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** The verified launcher and typed kind sidecar of a held place, or `null` when absent. */
export async function readRunLauncherRecord(
  stateRoot: string,
  admissionId: string,
): Promise<RunLauncherRecord | null> {
  const raw = await readFile(runLauncherFile(stateRoot, admissionId), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  return raw === null ? null : RunLauncherRecordSchema.parse(JSON.parse(raw));
}

/** Removed with the admission it describes. */
export async function removeRunLauncherRecord(
  stateRoot: string,
  admissionId: string,
): Promise<void> {
  await rm(runLauncherFile(stateRoot, admissionId), { force: true });
  await removeRunCwd(stateRoot, admissionId);
  await removeRunOrigin(stateRoot, admissionId);
  await removeRunExpected(stateRoot, admissionId);
  await removeRunNeeds(stateRoot, admissionId);
  await removeRunDescription(stateRoot, admissionId);
}

/** Written beside `run-queue/v1` so older readers of the queue never see unknown keys. */
export async function writeRunWaiterMeta(
  stateRoot: string,
  waitId: string,
  meta: {
    scope?: z.input<typeof RunWaiterScopeSchema>;
    cwd?: string | null;
    launchedBy?: WorkOwner;
    kind?: RunProgressKind;
    origin?: RunOrigin;
    /** Written for every waiter: one without it was put in the line by an earlier DevKit. */
    expected: RunExpected;
    needs?: readonly string[];
    /** What it is for and will do; absent for a waiter that does not read it again at its start. */
    description?: RunDescription;
  },
): Promise<void> {
  const file = runWaiterMetaFile(stateRoot, waitId);
  await mkdirExactMode(path.dirname(file), {
    mode: runPlacesDirMode(),
    recursive: true,
  });
  if (meta.cwd) await writeRunCwd(stateRoot, waitId, meta.cwd);
  if (meta.origin) await writeRunOrigin(stateRoot, waitId, meta.origin);
  await writeRunExpected(stateRoot, waitId, meta.expected);
  if (meta.needs && meta.needs.length > 0)
    await writeRunNeeds(stateRoot, waitId, meta.needs);
  if (meta.description) await writeRunDescription(stateRoot, waitId, meta.description);
  if (
    meta.scope === undefined &&
    meta.launchedBy === undefined &&
    meta.kind === undefined &&
    meta.origin === undefined
  )
    return;
  await writeFileAtomic(
    file,
    `${JSON.stringify(
      RunWaiterMetaSchema.parse({
        schema: 'run-waiter-meta/v1',
        waitId,
        ...(meta.scope ? { scope: meta.scope } : {}),
        ...(meta.launchedBy ? { launchedBy: meta.launchedBy } : {}),
        ...(meta.kind ? { kind: meta.kind } : {}),
      }),
      null,
      2,
    )}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** The planned scope and verified launcher sidecar of a queued waiter, or `null` when absent. */
export async function readRunWaiterMeta(
  stateRoot: string,
  waitId: string,
): Promise<RunWaiterMeta | null> {
  const raw = await readFile(runWaiterMetaFile(stateRoot, waitId), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  return raw === null ? null : RunWaiterMetaSchema.parse(JSON.parse(raw));
}

/** Removed when a waiter leaves the queue or its dead entry is swept. */
export async function removeRunWaiterMeta(
  stateRoot: string,
  waitId: string,
): Promise<void> {
  await rm(runWaiterMetaFile(stateRoot, waitId), { force: true });
  await removeRunCwd(stateRoot, waitId);
  await removeRunOrigin(stateRoot, waitId);
  await removeRunExpected(stateRoot, waitId);
  await removeRunRepeat(stateRoot, waitId);
  await removeRunNeeds(stateRoot, waitId);
  await removeRunDescription(stateRoot, waitId);
}
