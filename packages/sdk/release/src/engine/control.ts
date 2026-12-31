import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  observeProcessInstance,
  ProcessInstanceSchema,
  probeProcessOwner,
} from 'stitchkit/process';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { holderIsGone, type ProcessOwnerProbe } from '../process/process-owner-probe.ts';
import type { ReleaseLayout } from './layout.ts';
import { ReleaseCommandSchema } from './release-command-name.ts';
import { ReleaseStageSchema } from './schema-core.ts';

export const ActiveReleaseControlSchema = z.object({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  sha: GitShaSchema,
  command: ReleaseCommandSchema,
  stage: ReleaseStageSchema,
  pid: z.number().int().positive(),
  transportRunId: z.string().min(1).nullable(),
  invocationId: ReleaseInvocationIdSchema.nullable().default(null),
  startedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
});
export type ActiveReleaseControl = z.infer<typeof ActiveReleaseControlSchema>;
const RollbackControlSchema = ActiveReleaseControlSchema.extend({
  owner: ProcessInstanceSchema,
});

const ReleaseControlLivenessSchema = z.object({
  control: ActiveReleaseControlSchema,
  observedAt: UtcInstantSchema,
  lastProgressAt: UtcInstantSchema,
  silentForMs: z.number().int().nonnegative(),
  expectedSilenceMs: z.number().int().positive(),
});

export const ReleaseControlStatusSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('idle'), observedAt: UtcInstantSchema }),
  ReleaseControlLivenessSchema.extend({ status: z.literal('running') }),
  ReleaseControlLivenessSchema.extend({ status: z.literal('publisher-gone') }),
]);
type ReleaseControlStatus = z.infer<typeof ReleaseControlStatusSchema>;

const CancellationIntentSchema = z.object({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  sha: GitShaSchema,
  requestedAt: UtcInstantSchema,
});

export class ReleaseCancellationError extends Error {
  constructor(control: Pick<ActiveReleaseControl, 'sha' | 'stage'>) {
    super(`Release ${control.sha} was cancelled before stage ${control.stage}`);
    this.name = 'ReleaseCancellationError';
  }
}

function controlRoot(layout: ReleaseLayout): string {
  return path.join(layout.stateRoot, 'runtime', 'control');
}

function activePath(layout: ReleaseLayout): string {
  return path.join(controlRoot(layout), 'active.json');
}

const ROLLBACK_CONTROL_FILE = 'manual-rollback.json';

/** The old runner owns active.json. This identity spans its handoff to the current runner. */
export async function openManualRollbackControl(
  layout: ReleaseLayout,
  input: Pick<
    ActiveReleaseControl,
    'attemptId' | 'invocationId' | 'pid' | 'sha' | 'startedAt'
  >,
): Promise<void> {
  const owner = await observeProcessInstance(input.pid);
  if (owner.state !== 'observed') throw new Error('manual-rollback-owner-unavailable');
  const control = RollbackControlSchema.parse({
    ...input,
    owner: owner.instance,
    schemaVersion: 1,
    command: 'rollback',
    stage: 'activate',
    transportRunId: null,
    updatedAt: input.startedAt,
  });
  await atomicWrite(path.join(controlRoot(layout), ROLLBACK_CONTROL_FILE), control);
}

export async function clearManualRollbackControl(
  layout: ReleaseLayout,
  attemptId: string,
): Promise<void> {
  const file = path.join(controlRoot(layout), ROLLBACK_CONTROL_FILE);
  const raw = await readTextOrNull(file);
  if (
    raw !== null &&
    RollbackControlSchema.parse(JSON.parse(raw)).attemptId === attemptId
  )
    await rm(file);
  await rm(cancellationPath(layout, attemptId), { force: true });
}

function cancellationPath(layout: ReleaseLayout, attemptId: string): string {
  return path.join(controlRoot(layout), 'cancellations', `${attemptId}.json`);
}

async function atomicWrite(target: string, value: unknown): Promise<void> {
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
}

export async function writeActiveReleaseControl(
  layout: ReleaseLayout,
  input: Omit<ActiveReleaseControl, 'schemaVersion' | 'updatedAt'>,
): Promise<ActiveReleaseControl> {
  const control = ActiveReleaseControlSchema.parse({
    schemaVersion: 1,
    ...input,
    updatedAt: new Date().toISOString(),
  });
  await atomicWrite(activePath(layout), control);
  return control;
}

export async function updateActiveReleaseStage(
  layout: ReleaseLayout,
  control: ActiveReleaseControl,
  stage: ActiveReleaseControl['stage'],
): Promise<ActiveReleaseControl> {
  return writeActiveReleaseControl(layout, { ...control, stage });
}

export async function assertReleaseNotCancelled(
  layout: ReleaseLayout,
  control: Pick<ActiveReleaseControl, 'attemptId' | 'sha' | 'stage'>,
): Promise<void> {
  try {
    const intent = CancellationIntentSchema.parse(
      JSON.parse(await readFile(cancellationPath(layout, control.attemptId), 'utf8')),
    );
    if (intent.sha !== control.sha) throw new Error('Release cancellation SHA mismatch');
    if (intent.attemptId !== control.attemptId)
      throw new Error('Release cancellation attempt ID mismatch');
    throw new ReleaseCancellationError(control);
  } catch (error) {
    if (error instanceof ReleaseCancellationError) throw error;
    if (isMissing(error)) return;
    throw error;
  }
}

export async function clearActiveReleaseControl(
  layout: ReleaseLayout,
  control: ActiveReleaseControl,
): Promise<void> {
  /*
   * A control file that cannot be read is not proven to be this run's, so it stays; the
   * failure is logged, and it must not replace the outcome of the run being concluded.
   */
  const raw = await readTextOrNull(activePath(layout)).catch((cause: unknown) => {
    console.error(`release control ${activePath(layout)} could not be read`, cause);
    return null;
  });
  const current = ActiveReleaseControlSchema.safeParse(
    raw === null ? null : parseJsonOrNull(raw),
  );
  if (current.success && current.data.attemptId === control.attemptId) {
    await rm(activePath(layout), { force: true });
  }
  await rm(cancellationPath(layout, control.attemptId), { force: true });
}

export async function requestReleaseCancellation(input: {
  runtimeRoot: string;
  sha: string;
}): Promise<ActiveReleaseControl> {
  const root = path.join(input.runtimeRoot, 'state/runtime/control');
  const target = path.join(root, 'active.json');
  const source = await readTextOrNull(path.join(root, ROLLBACK_CONTROL_FILE));
  if (source !== null) {
    const rollback = RollbackControlSchema.parse(JSON.parse(source));
    const owner = await probeProcessOwner(rollback.pid, rollback.owner);
    if (owner.identity === 'matched') {
      if (rollback.sha !== input.sha)
        throw new Error(`Active release is ${rollback.sha}, not requested ${input.sha}`);
      const raw = await readTextOrNull(target);
      const active =
        raw === null ? null : ActiveReleaseControlSchema.parse(JSON.parse(raw));
      await writeCancellation(root, rollback);
      if (
        active?.command === 'rollback' &&
        active.sha === rollback.sha &&
        active.invocationId === null &&
        active.startedAt >= rollback.startedAt &&
        active.attemptId !== rollback.attemptId
      )
        await writeCancellation(root, active);
      return active?.attemptId === rollback.attemptId ? active : rollback;
    }
  }
  const control = ActiveReleaseControlSchema.parse(
    JSON.parse(await readFile(target, 'utf8')),
  );
  if (control.sha !== input.sha) {
    throw new Error(`Active release is ${control.sha}, not requested ${input.sha}`);
  }
  await writeCancellation(root, control);
  return control;
}

async function writeCancellation(
  root: string,
  control: ActiveReleaseControl,
): Promise<void> {
  const intent = CancellationIntentSchema.parse({
    schemaVersion: 1,
    attemptId: control.attemptId,
    sha: control.sha,
    requestedAt: new Date().toISOString(),
  });
  await atomicWrite(
    path.join(root, 'cancellations', `${control.attemptId}.json`),
    intent,
  );
}

function expectedStageSilenceMs(stage: ActiveReleaseControl['stage']): number {
  switch (stage) {
    case 'prepare':
    case 'build':
      return 20 * 60 * 1_000;
    case 'migrate':
    case 'content':
    case 'cleanup':
      return 30 * 60 * 1_000;
    case 'sync':
    case 'preflight':
    case 'candidate':
    case 'seed':
    case 'database-gates':
    case 'activate':
    case 'verify':
      return 5 * 60 * 1_000;
  }
}

/**
 * Whether the run an `active.json` names has ended. The record carries a pid
 * and no lifetime, so a dead pid is the only evidence there is.
 */
export async function publisherIsGone(
  control: ActiveReleaseControl,
  probeOwner: ProcessOwnerProbe = probeProcessOwner,
): Promise<boolean> {
  return holderIsGone(probeOwner, control.pid, undefined);
}

/**
 * Read the node's in-flight fact without publishing time-based lane events.
 *
 * The process verdict is intentionally only `running` or `publisher-gone`.
 * Whether a live process has exceeded its stage's expected silence belongs to
 * the observer; this command supplies both measured silence and the stage-owned
 * bound and invents no health state.
 */
export async function readReleaseControlStatus(
  runtimeRoot: string,
  input: {
    now?: () => Date;
    probeOwner?: ProcessOwnerProbe;
  } = {},
): Promise<ReleaseControlStatus> {
  const target = path.join(runtimeRoot, 'state', 'runtime', 'control', 'active.json');
  const observedAt = (input.now ?? (() => new Date()))();
  let control: ActiveReleaseControl;
  try {
    control = ActiveReleaseControlSchema.parse(
      JSON.parse(await readFile(target, 'utf8')),
    );
  } catch (error) {
    if (isMissing(error)) {
      return { status: 'idle', observedAt: observedAt.toISOString() };
    }
    throw error;
  }
  const updatedAt = new Date(control.updatedAt);
  const common = {
    control,
    observedAt: observedAt.toISOString(),
    lastProgressAt: control.updatedAt,
    silentForMs: Math.max(0, observedAt.getTime() - updatedAt.getTime()),
    expectedSilenceMs: expectedStageSilenceMs(control.stage),
  };
  return (await publisherIsGone(control, input.probeOwner))
    ? { status: 'publisher-gone', ...common }
    : { status: 'running', ...common };
}
