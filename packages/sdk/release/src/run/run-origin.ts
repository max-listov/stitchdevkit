import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import type { WorkOwner } from 'stitchkit/service-host/work';
import { z } from 'zod';
import { type Actor, ActorSchema, StrictActorSchema } from '../../../src/actor.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { resolveActorAsync } from '../actor/resolve.ts';

/** The task a run is for, as its caller names it: a reference an observer shows, never resolved here. */
export const RunTaskSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^\S+$/u, 'a task reference has no whitespace');

/**
 * Who started a run, and how far that is proven.
 *
 * `boundary`: the session's variable named it and the kernel placed the process inside that
 * session's scope (`resolveVerifiedRunLauncher`). `environment`: only the variable named it, which
 * is all a host without control groups can offer; a process started from another session's shell
 * inherits that session's variable, so this is what the caller says, shown as such.
 */
export const RunInitiatorSchema = z.strictObject({
  address: z.string().min(1).max(120),
  proof: z.enum(['boundary', 'environment']),
});
export type RunInitiator = z.infer<typeof RunInitiatorSchema>;

/**
 * Why a run exists, beside the place it holds or waits for: its task and who started it.
 *
 * A file of its own (`origin-<id>.json` under `run-places/`), for the reason every record there is
 * one: the launcher and waiter records are read strictly by every DevKit installed on the node, and
 * a key an older one does not know would make the whole line unreadable to it.
 */
const RunOriginRecordSchema = z.strictObject({
  schema: z.literal('run-origin/v1'),
  id: z.uuid(),
  task: RunTaskSchema.nullable(),
  initiator: RunInitiatorSchema.nullable(),
});

/**
 * Structured actor identity (`Actor`) beside `run-origin/v1`, stored in `actor-<id>.json`.
 *
 * Kept as a sibling file rather than extending `origin-<id>.json` because older DevKit versions on
 * the same node parse `origin-<id>.json` strictly as `run-origin/v1` and mark the queue unreadable
 * on unknown keys or version bumps. Older readers never open `actor-<id>.json`, while newer readers
 * join both files in `readRunOrigin()`.
 */
const RunActorRecordSchema = z.strictObject({
  schema: z.literal('run-actor/v1'),
  id: z.uuid(),
  actor: ActorSchema,
});

const StrictRunActorRecordSchema = z.strictObject({
  schema: z.literal('run-actor/v1'),
  id: z.uuid(),
  actor: StrictActorSchema,
});

export interface RunOrigin {
  task: string | null;
  initiator: RunInitiator | null;
  actor: Actor | null;
}

/** Whether any origin sidecar field is present and needs persistence beside the run place. */
export function hasRunOrigin(origin: RunOrigin): boolean {
  return origin.task !== null || origin.initiator !== null || origin.actor !== null;
}

/** The session that started this process: proven by its boundary, else named by its environment, else nobody. */
export function runInitiatorOf(
  launchedBy: WorkOwner | null | undefined,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): RunInitiator | null {
  if (launchedBy) return { address: launchedBy.label, proof: 'boundary' };
  const address = environment.STITCHMUX_ADDRESS?.trim().slice(0, 120);
  return address ? { address, proof: 'environment' } : null;
}

/**
 * Resolve the initiating `Actor` for a run using the shared `resolveActorAsync`
 * detector so queue observation matches release journals across managed sessions, standalone
 * agents, CI and interactive shells.
 *
 * Malformed override environment variables degrade to `null` instead of refusing admission.
 */
export async function resolveRunActor(
  input?: Parameters<typeof resolveActorAsync>[0],
): Promise<Actor | null> {
  try {
    return await resolveActorAsync(input);
  } catch {
    // tolerates: malformed actor override env must not block run admission
    return null;
  }
}

function runOriginFile(stateRoot: string, id: string): string {
  return path.join(stateRoot, 'run-places', `origin-${z.uuid().parse(id)}.json`);
}

function runActorFile(stateRoot: string, id: string): string {
  return path.join(stateRoot, 'run-places', `actor-${z.uuid().parse(id)}.json`);
}

/** Written beside the launcher or waiter record of the same id, in the directory that record made. */
export async function writeRunOrigin(
  stateRoot: string,
  id: string,
  origin: RunOrigin,
): Promise<void> {
  if (origin.task !== null || origin.initiator !== null) {
    await writeFileAtomic(
      runOriginFile(stateRoot, id),
      `${JSON.stringify(
        RunOriginRecordSchema.parse({
          schema: 'run-origin/v1',
          id,
          task: origin.task,
          initiator: origin.initiator,
        }),
        null,
        2,
      )}\n`,
      { mode: 0o640, durability: 'directory' },
    );
  }
  if (origin.actor !== null) {
    await writeFileAtomic(
      runActorFile(stateRoot, id),
      `${JSON.stringify(
        StrictRunActorRecordSchema.parse({
          schema: 'run-actor/v1',
          id,
          actor: origin.actor,
        }),
        null,
        2,
      )}\n`,
      { mode: 0o640, durability: 'directory' },
    );
  }
}

/** The origin of a holder or a waiter; a run that named none has neither task, initiator nor actor. */
export async function readRunOrigin(stateRoot: string, id: string): Promise<RunOrigin> {
  const [rawOrigin, rawActor] = await Promise.all([
    readFile(runOriginFile(stateRoot, id), 'utf8').catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    }),
    readFile(runActorFile(stateRoot, id), 'utf8').catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    }),
  ]);
  const parsedOrigin =
    rawOrigin === null ? null : RunOriginRecordSchema.parse(JSON.parse(rawOrigin));
  const parsedActor =
    rawActor === null ? null : RunActorRecordSchema.parse(JSON.parse(rawActor));
  return {
    task: parsedOrigin?.task ?? null,
    initiator: parsedOrigin?.initiator ?? null,
    actor: parsedActor?.actor ?? null,
  };
}

/** Another first task for a run that waits or holds a place; who started it stays. */
export async function renameRunTask(
  stateRoot: string,
  id: string,
  task: string | null,
): Promise<void> {
  const origin = await readRunOrigin(stateRoot, id);
  if (origin.task === task) return;
  await writeRunOrigin(stateRoot, id, { ...origin, task, actor: null });
}

export async function removeRunOrigin(stateRoot: string, id: string): Promise<void> {
  await Promise.all([
    rm(runOriginFile(stateRoot, id), { force: true }),
    rm(runActorFile(stateRoot, id), { force: true }),
  ]);
}
