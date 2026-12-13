import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { readProductionRuntimeManifestSource } from '../../runtime/manifest.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
  type StageCaptureInput,
} from '../command.ts';
import type { ReleaseLayout } from '../layout.ts';

/*
 * Only the legacy PM2 names, read loosely. The serving manifest was written by the
 * release before this one, possibly under an older schema, and recovery already
 * refuses to re-parse a retained release with the candidate's schema; a field
 * this version does not know must not stop a one-way handoff that needs none of it.
 */
const ServingPm2TargetsSchema = z
  .object({
    targets: z.array(
      z.object({ kind: z.string(), processName: z.string().min(1).optional() }).loose(),
    ),
  })
  .loose();

/**
 * Who answers the handoff's legacy PM2 commands in place of PM2.
 *
 * A release whose supervisor is a test double still reads the legacy targets its
 * predecessor's manifest declares, and without this the engine would send
 * `pm2 delete` and `pm2 save` to the real daemon of whatever host runs the
 * test. Absent everywhere but there, so a real release speaks to PM2 only when
 * the predecessor manifest declares legacy PM2 targets and `pm2` is installed.
 */
export const supervisorHandoffCapture = new AsyncLocalStorage<StageCapture>();

let hostPm2Refusal: string | null = null;

/**
 * State once, for this process, that the host's PM2 is not the handoff's to touch, and why.
 * A harness whose supervisors are doubles calls this, so a release that would hand a PM2
 * predecessor to the real daemon is refused before the first command instead of depending on
 * it; `null` restores the default. Production never calls this.
 */
export function refuseHostPm2Handoff(reason: string | null): void {
  hostPm2Refusal = reason;
}

function resolveLegacyPm2Home(): string {
  const configured = Bun.env.PM2_HOME;
  if (configured !== undefined) return configured;
  return path.join(Bun.env.HOME || userInfo().homedir, '.pm2');
}

function legacyPm2CliEnvironment(): Record<string, string> {
  const env: Record<string, string> = { PM2_HOME: resolveLegacyPm2Home() };
  if (Bun.env.PATH !== undefined) env.PATH = Bun.env.PATH;
  if (Bun.env.HOME !== undefined) env.HOME = Bun.env.HOME;
  return env;
}

function isPm2ProcessUnknown(stderr: string): boolean {
  return /\bnot found\b|doesn't exist/i.test(stderr);
}

async function chmodIfPresent(target: string, mode: number): Promise<void> {
  try {
    await chmod(target, mode);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function protectLegacyPm2Dump(pm2HomeDir: string): Promise<void> {
  await chmodIfPresent(pm2HomeDir, 0o700);
  await chmodIfPresent(path.join(pm2HomeDir, 'dump.pm2'), 0o600);
  await chmodIfPresent(path.join(pm2HomeDir, 'dump.pm2.bak'), 0o600);
}

function legacyPm2SaveCommand(
  cwd: string,
  environment: Record<string, string>,
): StageCaptureInput {
  return {
    command: 'pm2',
    args: ['save', '--force'],
    cwd,
    env: environment,
    envPolicy: 'captured',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  };
}

/** The predecessor's PM2 processes, stopped while the target supervisor starts this release. */
export interface PredecessorPm2Handoff {
  readonly names: readonly string[];
  /** The target supervisor started this release: PM2 forgets the predecessor, and its dump says so. */
  forget(): Promise<void>;
  /** The target supervisor did not start this release: PM2 starts the predecessor again. */
  restore(): Promise<void>;
}

function judged(
  step: string,
  names: readonly string[],
  result: { exitCode: number | null; stderr: string },
): void {
  if (result.exitCode !== 0)
    throw new Error(
      `${step}: pm2 exited ${result.exitCode} for ${names.join(' ')}: ${result.stderr}`,
    );
}

/**
 * The migration bridge from PM2: stop a retained PM2-era release's processes before systemd starts the
 * same application, and keep them in PM2 until it has. Only `forget` removes them and rewrites the dump;
 * a target that does not start gets `restore`, which starts them again, so a refused first systemd
 * release leaves the predecessor serving instead of nothing.
 *
 * Skips cleanly without invoking `pm2` when the serving manifest carries no legacy
 * targets or when `pm2` is not installed on the host. Only a disruptive activation
 * may take this handoff; a zero-downtime one is refused before anything changes.
 */
export async function stopPredecessorPm2Processes(input: {
  /** The id of the supervisor that will start this release. */
  supervisorId: string;
  activeLayout: ReleaseLayout | null;
  targetBindingStrategy: 'disruptive' | 'zero-downtime';
  cwd: string;
  onStopIssued?: (names: readonly string[]) => void;
  /** Override host `pm2` binary presence check for deterministic tests. */
  hasPm2?: () => boolean;
}): Promise<PredecessorPm2Handoff | null> {
  if (!input.activeLayout) return null;
  const source = await readProductionRuntimeManifestSource(input.activeLayout);
  const manifest =
    source === null ? null : ServingPm2TargetsSchema.safeParse(JSON.parse(source));
  const processNames = (manifest?.success ? manifest.data.targets : []).flatMap(
    (target) => (target.kind === 'pm2' && target.processName ? [target.processName] : []),
  );
  if (processNames.length === 0) return null;
  if (input.targetBindingStrategy !== 'disruptive') {
    throw new Error(
      `supervisor-handoff-refused: the serving release runs ${processNames.join(', ')} under PM2 and this one under ${input.supervisorId}; moving between them interrupts service, so it needs a disruptive activation`,
    );
  }
  if (input.hasPm2 && !input.hasPm2()) return null;
  const capture = supervisorHandoffCapture.getStore();
  if (!capture && hostPm2Refusal !== null)
    throw new Error(
      `supervisor-handoff-host-pm2-refused: ${processNames.join(', ')} would be removed from the host's PM2: ${hostPm2Refusal}`,
    );
  if (!capture && !input.hasPm2 && Bun.which('pm2') === null) return null;
  const run = capture ?? runStageCommand;
  const pm2 = (args: string[]) =>
    run({
      command: 'pm2',
      args,
      cwd: input.cwd,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
  input.onStopIssued?.(processNames);
  const stopped = await pm2(['stop', ...processNames]);
  /* A process PM2 no longer knows is already where this step leaves it. */
  if (stopped.exitCode !== 0 && !isPm2ProcessUnknown(stopped.stderr))
    judged('supervisor-handoff-stop-refused', processNames, stopped);
  const environment = legacyPm2CliEnvironment();
  return {
    names: processNames,
    async forget() {
      const deleted = await pm2(['delete', ...processNames]);
      if (deleted.exitCode !== 0 && !isPm2ProcessUnknown(deleted.stderr))
        judged('supervisor-handoff-delete-refused', processNames, deleted);
      if (!capture) await protectLegacyPm2Dump(environment.PM2_HOME ?? '');
      try {
        const saved = await run(legacyPm2SaveCommand(input.cwd, environment));
        judged('supervisor-handoff-save-refused', processNames, saved);
      } finally {
        if (!capture) await protectLegacyPm2Dump(environment.PM2_HOME ?? '');
      }
    },
    async restore() {
      judged(
        'supervisor-handoff-restore-refused',
        processNames,
        await pm2(['start', ...processNames]),
      );
    },
  };
}
