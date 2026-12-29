import { constants } from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { isMissing, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { kernelFlock } from '../../../src/kernel-flock.ts';
import { RunWorkloadError } from './workload/errors.ts';

/**
 * Shared resources a run declares with `--needs <name>`, stored beside its admission or queue entry
 * (`run-places/needs-<id>.json`) so older DevKit versions on the same node keep reading
 * `run-admissions/v2` and `run-queue/v1` without seeing unknown keys.
 *
 * A run whose declared resource is held — either by another admitted run or by an external `flock`
 * holder named in the node setting `resource-locks` — waits in the queue without occupying a run
 * place, letting runs that do not need that resource pass ahead.
 */
const RUN_RESOURCE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const MAX_RUN_NEEDS = 8;
const MAX_RESOURCE_LOCKS = 32;
const TMPDIR_PREFIX = '$TMPDIR/';

export const RunResourceNameSchema = z
  .string()
  .regex(RUN_RESOURCE_NAME_PATTERN, 'must use lower-case letters, digits and hyphens');

const RunNeedsListSchema = z.array(RunResourceNameSchema).min(1).max(MAX_RUN_NEEDS);

function hasSafeSegments(raw: string): boolean {
  if (raw.includes('\0')) return false;
  const parts = raw.split('/');
  return parts.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

const RunResourceLockPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => {
      if (value.startsWith(TMPDIR_PREFIX)) {
        const relative = value.slice(TMPDIR_PREFIX.length);
        return relative.length > 0 && hasSafeSegments(relative);
      }
      return (
        AbsolutePathSchema.safeParse(value).success &&
        value !== '/' &&
        !value.endsWith('/') &&
        hasSafeSegments(value.slice(1))
      );
    },
    {
      error:
        'must be an absolute file path or $TMPDIR/<relative-path> without "." or ".." segments',
    },
  );

/** Node setting `resource-locks`: external `flock` lock file for each named shared resource. */
export const ResourceLocksSettingSchema = z
  .record(RunResourceNameSchema, RunResourceLockPathSchema)
  .refine(
    (locks) => Object.keys(locks).length <= MAX_RESOURCE_LOCKS,
    `at most ${MAX_RESOURCE_LOCKS} resource locks`,
  );

const NodeQueueResourceHolderSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('run'),
    id: z.uuid(),
    label: z.string().min(1),
    pid: z.int().positive(),
  }),
  z.strictObject({
    kind: z.literal('external'),
  }),
]);

export const NodeQueueWaitingForResourceSchema = z.strictObject({
  resource: RunResourceNameSchema,
  holder: NodeQueueResourceHolderSchema,
});
type NodeQueueWaitingForResource = z.infer<typeof NodeQueueWaitingForResourceSchema>;

const RunNeedsRecordSchema = z.strictObject({
  schema: z.literal('run-needs/v1'),
  id: z.uuid(),
  needs: RunNeedsListSchema,
});

function needsFile(stateRoot: string, id: string): string {
  return path.join(stateRoot, 'run-places', `needs-${z.uuid().parse(id)}.json`);
}

/** Deduplicate and validate a list of declared resource names, preserving order. */
export function normalizeRunNeeds(needs: readonly string[]): string[] {
  const unique: string[] = [];
  for (const name of needs) {
    const parsed = RunResourceNameSchema.parse(name);
    if (!unique.includes(parsed)) unique.push(parsed);
  }
  return RunNeedsListSchema.parse(unique);
}

/** Written beside the launcher or waiter record of the same id, in the directory that record made. */
export async function writeRunNeeds(
  stateRoot: string,
  id: string,
  needs: readonly string[],
): Promise<void> {
  await writeFileAtomic(
    needsFile(stateRoot, id),
    `${JSON.stringify(
      RunNeedsRecordSchema.parse({
        schema: 'run-needs/v1',
        id,
        needs: normalizeRunNeeds(needs),
      }),
      null,
      2,
    )}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** Read declared shared resources of one holder or waiter, or `null` when it declared none. */
async function readRunNeeds(
  stateRoot: string,
  id: string,
): Promise<readonly string[] | null> {
  const raw = await readFile(needsFile(stateRoot, id), 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return raw === null ? null : RunNeedsRecordSchema.parse(JSON.parse(raw)).needs;
}

/** Read declared shared resources for a list of holder or waiter ids in parallel. */
export async function readAllRunNeeds(
  stateRoot: string,
  ids: readonly string[],
): Promise<Map<string, readonly string[]>> {
  const entries = await Promise.all(
    ids.map(async (id) => ({ id, needs: await readRunNeeds(stateRoot, id) })),
  );
  return new Map(
    entries.flatMap(({ id, needs }) => (needs === null ? [] : [[id, needs] as const])),
  );
}

export async function removeRunNeeds(stateRoot: string, id: string): Promise<void> {
  await rm(needsFile(stateRoot, id), { force: true });
}

type ExternalLockState = 'held' | 'free' | 'absent';
export type ExternalResourceLockProbe = (lockPath: string) => Promise<ExternalLockState>;

/** Resolve a `resource-locks` path entry (`$TMPDIR/<relative>` or absolute path). */
export function resolveResourceLockPath(
  spec: string,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const valid = RunResourceLockPathSchema.parse(spec);
  if (!valid.startsWith(TMPDIR_PREFIX)) return valid;
  const envTmp = environment.TMPDIR?.trim();
  const base = envTmp && envTmp.length > 0 ? envTmp : os.tmpdir();
  return path.join(base, valid.slice(TMPDIR_PREFIX.length));
}

/**
 * Non-blocking `flock` probe for an external resource lock file.
 *
 * Never creates the file (`ENOENT` -> `'absent'`). Opens read-only with `O_NOFOLLOW` and attempts a
 * non-blocking shared `flock`: if the shared lock succeeds, no exclusive external holder is active
 * (`'free'`); if it fails with `EWOULDBLOCK`, an exclusive external holder holds the resource (`'held'`).
 */
async function probeExternalResourceLock(lockPath: string): Promise<ExternalLockState> {
  const handle = await orNullWhenAbsent(() =>
    open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW),
  );
  if (handle === null) return 'absent';
  try {
    const flock = await kernelFlock();
    if (flock.tryLock(handle.fd, 'shared')) {
      flock.unlock(handle.fd);
      return 'free';
    }
    return 'held';
  } finally {
    await handle.close();
  }
}

/** Probe each distinct configured external lock file referenced by the caller or waiting runs. */
export async function probeBusyExternalResources(input: {
  resources: Iterable<string>;
  resourceLocks?: Readonly<Record<string, string>>;
  environment?: Readonly<Record<string, string | undefined>>;
  probe?: ExternalResourceLockProbe;
}): Promise<Set<string>> {
  const locks = input.resourceLocks;
  if (!locks) return new Set();
  const distinct = new Set<string>();
  for (const resource of input.resources) {
    if (Object.hasOwn(locks, resource)) distinct.add(resource);
  }
  if (distinct.size === 0) return new Set();
  const probe = input.probe ?? probeExternalResourceLock;
  const busy = new Set<string>();
  await Promise.all(
    [...distinct].map(async (resource) => {
      const spec = locks[resource];
      if (spec === undefined) return;
      const resolved = resolveResourceLockPath(spec, input.environment);
      let state: ExternalLockState;
      try {
        state = await probe(resolved);
      } catch (cause) {
        if (cause instanceof RunWorkloadError) throw cause;
        throw new RunWorkloadError(
          'run-resource-lock-unreadable',
          `resource lock "${resource}" at ${resolved} could not be probed: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      }
      if (state === 'held') busy.add(resource);
    }),
  );
  return busy;
}

/** Return the first requested resource that is currently held by another run or an external lock. */
export function findBusyResource(input: {
  needs: readonly string[];
  holders: readonly { id: string; label: string; pid: number }[];
  holderNeeds: ReadonlyMap<string, readonly string[]>;
  externallyBusy: ReadonlySet<string>;
}): NodeQueueWaitingForResource | null {
  for (const resource of input.needs) {
    const holder = input.holders.find((candidate) =>
      input.holderNeeds.get(candidate.id)?.includes(resource),
    );
    if (holder !== undefined) {
      return {
        resource,
        holder: {
          kind: 'run',
          id: holder.id,
          label: holder.label,
          pid: holder.pid,
        },
      };
    }
    if (input.externallyBusy.has(resource)) {
      return { resource, holder: { kind: 'external' } };
    }
  }
  return null;
}

/** Return the ids of waiters whose declared resource is currently held (by a run or externally). */
export function findBusyWaiterIds(input: {
  line: readonly { waitId: string }[];
  waiterNeeds: ReadonlyMap<string, readonly string[]>;
  holders: readonly { id: string; label: string; pid: number }[];
  holderNeeds: ReadonlyMap<string, readonly string[]>;
  externallyBusy: ReadonlySet<string>;
}): Set<string> {
  const busy = new Set<string>();
  for (const waiter of input.line) {
    const needs = input.waiterNeeds.get(waiter.waitId);
    if (!needs || needs.length === 0) continue;
    if (
      findBusyResource({
        needs,
        holders: input.holders,
        holderNeeds: input.holderNeeds,
        externallyBusy: input.externallyBusy,
      }) !== null
    ) {
      busy.add(waiter.waitId);
    }
  }
  return busy;
}

/** Human-readable detail for a `run-admission-resource-busy` refusal. */
export function describeBusyResource(busy: NodeQueueWaitingForResource): string {
  return busy.holder.kind === 'run'
    ? `resource "${busy.resource}" is held by PID ${busy.holder.pid}: ${JSON.stringify(busy.holder.label)}`
    : `resource "${busy.resource}" is held outside the queue`;
}
