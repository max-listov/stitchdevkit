import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { permitsStopExit } from '../contract/stop-exit-policy.ts';
import { PM2_DEFAULT_STOP_TIMEOUT_MS } from '../contract/stop-timeout.ts';
import { runStageCommand, STAGE_QUERY_TIMEOUT_MS } from '../engine/command.ts';
import { parsePm2Jlist } from '../foreign-text/pm2.ts';
import type { ProcessStopEvidence } from '../process/process-activation-stop.ts';
import type { Pm2MaintenanceQuiescence } from '../supervisor/pm2-maintenance-quiescence-contract.ts';
import type {
  Pm2PredecessorReplacementProbe,
  Pm2PredecessorReplacementRequest,
} from '../supervisor/pm2-predecessor-replacement-contract.ts';
import { pm2JlistCommand } from './pm2-jlist-command.ts';
import { assertPm2QuiescedEntry } from './pm2-maintenance-quiescence-read.ts';
import {
  assertPm2PredecessorReplacementReleased,
  preparePm2PredecessorReplacement,
} from './pm2-replacement-probe.ts';
import { type Pm2StopRow, stopInstanceDigest, stopRow } from './pm2-stop-instance.ts';
import { capturePm2StopLog } from './pm2-stop-log.ts';

export class Pm2StopFailure extends Error {
  constructor(
    readonly code:
      | 'stop-readback'
      | 'unclean-exit'
      | 'stop-command'
      | 'exit-evidence-unavailable',
    // Kept distinct from the application's actual unclean exit.
    readonly processName: string,
    readonly evidence: ProcessStopEvidence,
    options?: ErrorOptions,
  ) {
    super(`pm2-${code}: ${processName}`, options);
    this.name = 'Pm2StopFailure';
  }
}

/** Stop/readback barriers preserve dependencies; deleting a row cannot erase the exit verdict. */
export async function stopPm2Waves(input: {
  context: ReleaseProcessContext;
  waves: string[][];
  environment: Record<string, string>;
  evidence: ProcessStopEvidence[];
  maintenanceQuiescence?: Pm2MaintenanceQuiescence;
  expectedInstances?: Readonly<Record<string, Pm2StopRow>>;
  policies?: Readonly<Record<string, ProcessStopEvidence['policy']>>;
  replacements?: Readonly<Record<string, Pm2PredecessorReplacementRequest>>;
  replacementProbe?: Pm2PredecessorReplacementProbe;
  checkpoint?: () => Promise<void>;
  beforeStop?: (name: string) => Promise<void>;
  recheckBeforeStop?: boolean;
  alreadyStopped?: ReadonlySet<string>;
  onStopIssued?: () => void;
}): Promise<void> {
  const read = async (name: string) => {
    const result = await runStageCommand(
      pm2JlistCommand({ cwd: input.context.releaseRoot, env: input.environment }),
    );
    return stopRow(parsePm2Jlist(result.stdout), name);
  };
  const records = new Map<string, ProcessStopEvidence>();
  for (const [wave, names] of input.waves.entries())
    for (const name of names) {
      const record: ProcessStopEvidence = {
        name,
        wave,
        pid: input.expectedInstances?.[name]?.pid || null,
        pmId: input.expectedInstances?.[name]?.pm_id ?? null,
        startedAt: new Date().toISOString(),
        completedAt: null,
        exitCode: null,
        signal: null,
        status: 'untouched',
        commandIssued: false,
        observedStopped: null,
        journalExitCode: null,
        refusal: null,
        policy: input.policies?.[name] ?? null,
      };
      const quiesced = input.maintenanceQuiescence?.entries[name];
      const captured = quiesced ? { ...quiesced.stop, wave } : record;
      input.evidence.push(captured);
      records.set(name, captured);
    }
  for (const wave of input.waves) {
    const outcomes = await Promise.allSettled(
      wave.map(async (name) => {
        const evidence = records.get(name);
        if (!evidence) throw new Error(`Stop evidence missing: ${name}`);
        if (input.maintenanceQuiescence?.entries[name]) {
          await assertPm2QuiescedEntry(input.context, input.maintenanceQuiescence, name);
          await input.checkpoint?.();
          return;
        }
        evidence.status = 'failed';
        evidence.startedAt = new Date().toISOString();
        const refuse = (code: Pm2StopFailure['code'], cause?: unknown): never => {
          evidence.refusal = code;
          evidence.completedAt = new Date().toISOString();
          throw new Pm2StopFailure(code, name, evidence, { cause });
        };
        let before: Pm2StopRow | undefined;
        try {
          before = await read(name);
        } catch (cause) {
          refuse('stop-readback', cause);
        }
        const expected = input.expectedInstances?.[name];
        if (
          before &&
          expected &&
          input.alreadyStopped?.has(name) &&
          !input.policies?.[name] &&
          !input.replacements?.[name] &&
          before.pid === 0 &&
          before.pm2_env.status === 'stopped' &&
          expected.pid === 0 &&
          expected.pm2_env.status === 'stopped' &&
          stopInstanceDigest(before) === stopInstanceDigest(expected)
        ) {
          await input.beforeStop?.(name);
          const fresh = await read(name);
          if (
            fresh?.pid !== 0 ||
            fresh.pm2_env.status !== 'stopped' ||
            stopInstanceDigest(fresh) !== stopInstanceDigest(before)
          )
            refuse('stop-readback');
          evidence.status = 'already-stopped';
          evidence.observedStopped = true;
          evidence.pid = null;
          evidence.pmId = before.pm_id;
          evidence.instanceDigest = stopInstanceDigest(before);
          evidence.completedAt = new Date().toISOString();
          return;
        }
        if (
          !before ||
          before.pid <= 0 ||
          before.pm2_env.status !== 'online' ||
          (input.expectedInstances &&
            (!expected ||
              before.pid !== expected.pid ||
              stopInstanceDigest(before) !== stopInstanceDigest(expected)))
        )
          refuse('stop-readback');
        if (!before) throw new Error(`Stop instance missing: ${name}`);
        evidence.pid = before.pid;
        evidence.pmId = before.pm_id;
        evidence.instanceDigest = stopInstanceDigest(before);
        evidence.observedStopped = false;
        const journal = await capturePm2StopLog().catch((cause: unknown) =>
          refuse('exit-evidence-unavailable', cause),
        );
        try {
          const replacement = input.replacements?.[name];
          if (replacement) {
            if (!input.replacementProbe || !input.checkpoint) refuse('stop-readback');
            if (!input.replacementProbe) throw new Error('Replacement probe unavailable');
            evidence.replacement = await preparePm2PredecessorReplacement({
              context: input.context,
              request: replacement,
              before,
              probe: input.replacementProbe,
            });
          }
          await input.beforeStop?.(name);
          if (input.recheckBeforeStop) {
            const fresh = await read(name);
            if (
              !fresh ||
              fresh.pid !== before.pid ||
              stopInstanceDigest(fresh) !== stopInstanceDigest(before)
            )
              refuse('stop-readback');
          }
          evidence.commandIssued = true;
          input.onStopIssued?.();
          await input.checkpoint?.();
          try {
            await runStageCommand({
              command: 'pm2',
              args: ['stop', String(before.pm_id)],
              cwd: input.context.releaseRoot,
              env: input.environment,
              descendants: 'terminate-after-leader',
              output: 'operator',
              timeoutMs:
                2 * (before.pm2_env.kill_timeout ?? PM2_DEFAULT_STOP_TIMEOUT_MS) +
                STAGE_QUERY_TIMEOUT_MS,
            });
          } catch (cause) {
            evidence.observedStopped = null;
            try {
              const after = await read(name);
              const exactInstance =
                after && stopInstanceDigest(after) === stopInstanceDigest(before);
              evidence.exitCode = exactInstance
                ? (after?.pm2_env.exit_code ?? null)
                : null;
              evidence.observedStopped =
                after && exactInstance
                  ? after.pid === 0 && after.pm2_env.status === 'stopped'
                  : null;
            } catch {
              // The command failed and its fresh readback is unavailable; keep that boundary unknown.
              evidence.observedStopped = null;
            }
            refuse('stop-command', cause);
          }
          let after: Pm2StopRow | undefined;
          try {
            after = await read(name);
          } catch (cause) {
            evidence.observedStopped = null;
            refuse('stop-readback', cause);
          }
          const exactInstance =
            after && stopInstanceDigest(before) === stopInstanceDigest(after);
          evidence.exitCode = exactInstance ? (after?.pm2_env.exit_code ?? null) : null;
          evidence.observedStopped =
            after && exactInstance
              ? after.pid === 0 && after.pm2_env.status === 'stopped'
              : null;
          if (
            !after ||
            !evidence.observedStopped ||
            stopInstanceDigest(before) !== stopInstanceDigest(after)
          )
            refuse('stop-readback');
          let exit: Awaited<ReturnType<typeof journal.readExit>>;
          try {
            exit = await journal.readExit(name, before.pm_id);
          } catch (cause) {
            return refuse('exit-evidence-unavailable', cause);
          }
          evidence.signal = exit.signal;
          evidence.journalExitCode = exit.code;
          const clean = permitsStopExit({
            policy: evidence.policy?.contract,
            journalCode: exit.code,
            readbackCode: evidence.exitCode,
            journalSignal: exit.signal,
          });
          if (!clean) {
            evidence.refusal = 'unclean-exit';
            if (
              !evidence.replacement ||
              evidence.exitCode !== 1 ||
              exit.code !== 1 ||
              exit.signal !== 'SIGINT'
            )
              refuse('unclean-exit');
          }
          if (evidence.replacement) {
            if (!input.replacementProbe) refuse('stop-readback');
            if (!input.replacementProbe) throw new Error('Replacement probe unavailable');
            await assertPm2PredecessorReplacementReleased({
              context: input.context,
              evidence: evidence.replacement,
              probe: input.replacementProbe,
            });
          }
          evidence.status = clean ? 'clean' : 'failed';
          evidence.completedAt = new Date().toISOString();
          await input.checkpoint?.();
        } finally {
          await journal.close();
        }
      }),
    );
    const failure = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    for (const name of wave) {
      const expected = input.expectedInstances?.[name];
      const evidence = records.get(name);
      if (!evidence) throw new Error(`Stop evidence missing: ${name}`);
      let after: Pm2StopRow | undefined;
      try {
        after = await read(name);
      } catch (cause) {
        evidence.observedStopped = null;
        evidence.exitCode = null;
        evidence.status = 'failed';
        evidence.refusal = 'stop-readback';
        throw new Pm2StopFailure('stop-readback', name, evidence, { cause });
      }
      if (
        after?.pid !== 0 ||
        after.pm2_env.status !== 'stopped' ||
        (expected && stopInstanceDigest(after) !== stopInstanceDigest(expected))
      ) {
        evidence.observedStopped = null;
        evidence.exitCode = null;
        evidence.status = 'failed';
        evidence.refusal = 'stop-readback';
        throw new Pm2StopFailure('stop-readback', name, evidence);
      }
      try {
        await runStageCommand({
          command: 'pm2',
          args: ['delete', String(after.pm_id)],
          cwd: input.context.releaseRoot,
          env: input.environment,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        });
      } catch (cause) {
        evidence.status = 'failed';
        evidence.refusal = 'stop-command';
        throw new Pm2StopFailure('stop-command', name, evidence, { cause });
      }
      evidence.removed = true;
      await input.checkpoint?.();
    }
  }
}
