import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { NODE_RUN_ENVIRONMENT } from '../../../src/node-run-environment.ts';
import { ownCgroup } from '../system/cgroup-memory.ts';

/*
 * The run this process is inside, read without the machinery that takes a place: a stage that
 * only asks whether it is inside one (the local memory admission of a build command) imports
 * this, and importing the place itself from there closed an import cycle through the release
 * modules.
 */

const HeldNodeRunSchema = z.strictObject({
  /** A node run's scope, or the bounded scope a release gave one build command (`build-resource-command.ts`). */
  unit: z
    .string()
    .regex(
      /^devkit-(?:run-[0-9a-f]{12}|build-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.scope$/,
    ),
  manager: z.enum(['user', 'system']),
  /**
   * What the run may write into its scratch before it fails itself; the budget's `scratchMb`.
   * `null` in a build scope, which bounds memory and CPU and leaves scratch to the release.
   */
  scratchBytes: z.number().int().positive().nullable(),
  /** The CPU the run may use, in percent of one core; a worker count follows from it. */
  cpuPercent: z.number().int().positive(),
});

/** The run this process is inside, as far as work that must not take a second place is concerned. */
export type HeldNodeRun = z.infer<typeof HeldNodeRunSchema>;

/** Environment variable identifying a live queue-only (non-cgroup) run place held by an ancestor. */
export const NODE_RUN_QUEUE_ENVIRONMENT = 'DEVKIT_NODE_RUN_QUEUE';

const HeldQueueRunSchema = z.strictObject({
  schema: z.literal('held-queue-run/v1'),
  admissionId: z.uuid(),
  stateRoot: z.string().startsWith('/'),
  ownerPid: z.number().int().positive(),
});
export type HeldQueueRun = z.infer<typeof HeldQueueRunSchema>;

/** Parse the inherited queue-only run marker without verifying liveness against disk. */
export function parseHeldQueueRun(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): HeldQueueRun | null {
  const raw = environment[NODE_RUN_QUEUE_ENVIRONMENT];
  if (raw === undefined || raw === '') return null;
  return HeldQueueRunSchema.parse(JSON.parse(raw));
}

/**
 * The run this process was admitted to, or `null` when it was not started inside one.
 *
 * The variable only names the run; the cgroup proves it. A process that inherited the
 * variable from a shell that was once inside a run, and is not in that run's scope, holds
 * nothing and takes its own place. A variable that does not parse is refused: it is not "no
 * run", it is a run this process cannot identify.
 */
export function heldNodeRun(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  cgroup: string | null = ownCgroup(),
): HeldNodeRun | null {
  const raw = environment[NODE_RUN_ENVIRONMENT];
  if (raw === undefined || raw === '') return null;
  const held = HeldNodeRunSchema.parse(JSON.parse(raw));
  return cgroup?.endsWith(`/${held.unit}`) ? held : null;
}

/**
 * The memory the run place this process holds may use (`memory.max` of its scope), `null` for a
 * scope without a limit; `undefined` when this process holds no place. A held scope whose limit
 * cannot be read is refused: it is a place this process cannot size, not one without a size.
 */
export function heldNodeRunMemoryLimit(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  cgroup: string | null = ownCgroup(),
  cgroupRoot = '/sys/fs/cgroup',
): number | null | undefined {
  if (cgroup === null || heldNodeRun(environment, cgroup) === null) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path.join(cgroupRoot, cgroup, 'memory.max'), 'utf8').trim();
  } catch (cause) {
    throw new Error(`node-run-place-limit-unreadable: ${cgroup}`, { cause });
  }
  if (raw === 'max') return null;
  if (!/^\d+$/.test(raw))
    throw new Error(`node-run-place-limit-unreadable: ${cgroup} memory.max=${raw}`);
  return Number(raw);
}
