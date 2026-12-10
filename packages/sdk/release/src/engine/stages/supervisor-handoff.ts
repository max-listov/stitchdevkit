import { AsyncLocalStorage } from 'node:async_hooks';
import { chmod } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { readProductionRuntimeManifestSource } from '../../runtime/manifest.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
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

/**
 * One-way migration bridge: take a retained PM2-era release's processes down before
 * systemd starts the same application, then persist the updated PM2 dump.
 *
 * Skips cleanly without invoking `pm2` when the serving manifest carries no legacy
 * targets or when `pm2` is not installed on the host. Only a disruptive activation
 * may take this handoff; a zero-downtime one is refused before anything changes.
 */
export async function retirePredecessorPm2Processes(input: {
  /** The id of the supervisor that will start this release. */
  supervisorId: string;
  activeLayout: ReleaseLayout | null;
  targetBindingStrategy: 'disruptive' | 'zero-downtime';
  cwd: string;
  onStopIssued?: (names: readonly string[]) => void;
  /** Override host `pm2` binary presence check for deterministic tests. */
  hasPm2?: () => boolean;
}): Promise<string[]> {
  if (!input.activeLayout) return [];
  const source = await readProductionRuntimeManifestSource(input.activeLayout);
  const manifest =
    source === null ? null : ServingPm2TargetsSchema.safeParse(JSON.parse(source));
  const processNames = (manifest?.success ? manifest.data.targets : []).flatMap(
    (target) => (target.kind === 'pm2' && target.processName ? [target.processName] : []),
  );
  if (processNames.length === 0) return [];
  if (input.targetBindingStrategy !== 'disruptive') {
    throw new Error(
      `supervisor-handoff-refused: the serving release runs ${processNames.join(', ')} under PM2 and this one under ${input.supervisorId}; moving between them interrupts service, so it needs a disruptive activation`,
    );
  }
  if (input.hasPm2 && !input.hasPm2()) return [];
  const capture = supervisorHandoffCapture.getStore();
  if (!capture && hostPm2Refusal !== null)
    throw new Error(
      `supervisor-handoff-host-pm2-refused: ${processNames.join(', ')} would be removed from the host's PM2: ${hostPm2Refusal}`,
    );
  if (!capture && !input.hasPm2 && Bun.which('pm2') === null) return [];
  const run = capture ?? runStageCommand;
  input.onStopIssued?.(processNames);
  const deleted = await run({
    command: 'pm2',
    args: ['delete', ...processNames],
    cwd: input.cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  /* A process PM2 no longer knows is already where this step leaves it. */
  if (deleted.exitCode !== 0 && !isPm2ProcessUnknown(deleted.stderr)) {
    throw new Error(
      `supervisor-handoff-stop-refused: pm2 delete ${processNames.join(' ')} exited ${deleted.exitCode}: ${deleted.stderr}`,
    );
  }
  const environment = legacyPm2CliEnvironment();
  const save = async (): Promise<void> => {
    if (!capture) await protectLegacyPm2Dump(environment.PM2_HOME ?? '');
    try {
      const saved = await run(legacyPm2SaveCommand(input.cwd, environment));
      if (saved.exitCode !== 0) {
        throw new Error(
          `pm2-save-refused: pm2 save exited ${saved.exitCode}: ${saved.stderr}`,
        );
      }
    } finally {
      if (!capture) await protectLegacyPm2Dump(environment.PM2_HOME ?? '');
    }
  };
  await save().catch((cause: unknown) => {
    throw new Error(`supervisor-handoff-save-refused: ${describeFailure(cause)}`, {
      cause,
    });
  });
  return processNames;
}
