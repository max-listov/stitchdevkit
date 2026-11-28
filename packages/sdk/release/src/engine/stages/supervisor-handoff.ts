import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { parsePm2DeleteFailure } from '../../foreign-text/pm2.ts';
import { readProductionRuntimeManifestSource } from '../../runtime/manifest.ts';
import { pm2CliEnvironment } from '../../supervisor/pm2-home.ts';
import {
  pm2SaveCommand,
  refuseFailedPm2Save,
  savePm2Dump,
} from '../../supervisor/pm2-save.ts';
import { describeFailure } from '../../terminal/failure-text.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../command.ts';
import type { ReleaseLayout } from '../layout.ts';

/*
 * Only the PM2 names, read loosely. The serving manifest was written by the
 * release before this one, possibly under an older schema, and recovery already
 * refuses to re-parse a retained release with the candidate's schema; a field
 * this version does not know must not stop a handoff that needs none of it.
 */
const ServingPm2TargetsSchema = z
  .object({
    targets: z.array(
      z.object({ kind: z.string(), processName: z.string().min(1).optional() }).loose(),
    ),
  })
  .loose();

/**
 * Who answers the handoff's PM2 commands in place of PM2.
 *
 * A release whose supervisor is a test double still reads the PM2 targets its
 * predecessor's manifest declares, and without this the engine would send
 * `pm2 delete` and `pm2 save` to the real daemon of whatever host runs the
 * test: a verdict about activation that depends on another program's state.
 * Absent everywhere but there, so a real release always speaks to PM2.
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

/**
 * Take the serving release's PM2 processes down before another supervisor
 * starts the same application.
 *
 * A deployment moving from PM2 to systemd changes supervisor in one release,
 * and each adapter only ever looks at its own manager: the systemd adapter
 * starts its unit and never sees the PM2 process of the release before it, so
 * without this step the application runs twice at once, and one that holds an
 * exclusive resource fails on its own error signals. The serving
 * release's runtime manifest names its PM2 targets exactly, so those and only
 * those are deleted, and the saved PM2 list forgets them so a reboot does not
 * bring them back beside the unit.
 *
 * This is an interruption by construction, and only a disruptive activation
 * may take it; a zero-downtime one is refused before anything changes.
 */
export async function retirePredecessorPm2Processes(input: {
  /** The id of the supervisor that will start this release. */
  supervisorId: string;
  activeLayout: ReleaseLayout | null;
  targetBindingStrategy: 'disruptive' | 'zero-downtime';
  cwd: string;
  onStopIssued?: (names: readonly string[]) => void;
}): Promise<string[]> {
  if (!input.activeLayout || input.supervisorId === 'pm2') return [];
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
  const capture = supervisorHandoffCapture.getStore();
  if (!capture && hostPm2Refusal !== null)
    throw new Error(
      `supervisor-handoff-host-pm2-refused: ${processNames.join(', ')} would be removed from the host's PM2: ${hostPm2Refusal}`,
    );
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
  if (deleted.exitCode !== 0 && parsePm2DeleteFailure(deleted.stderr) === null) {
    throw new Error(
      `supervisor-handoff-stop-refused: pm2 delete ${processNames.join(' ')} exited ${deleted.exitCode}: ${deleted.stderr}`,
    );
  }
  /* A double answers in place of the host's daemon, so there is no home of its own to close. */
  const save = capture
    ? async () =>
        refuseFailedPm2Save(await capture(pm2SaveCommand(input.cwd, pm2CliEnvironment())))
    : () => savePm2Dump(input.cwd);
  await save().catch((cause: unknown) => {
    throw new Error(`supervisor-handoff-save-refused: ${describeFailure(cause)}`, {
      cause,
    });
  });
  return processNames;
}
