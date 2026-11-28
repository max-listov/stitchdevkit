import { readFile, rm } from 'node:fs/promises';
import { isMissing } from 'stitchdevkit';
import {
  describeRunScopeStop,
  type RunEnvelopeManager,
  type RunScopeStop,
  stopRunEnvelopeScope,
  stopRunScopeAfter,
} from 'stitchdevkit/release';
import { writeFileAtomic } from 'stitchkit/files';
import { RecordedGateScopeSchema } from '../packages/sdk/src/release-transaction-observation-contract.ts';

/**
 * The longest a gate run's scope may live, whoever is or is not still watching it.
 *
 * Measured, not chosen: the longest `gates-running` to `gates-passed` interval in
 * the release transaction journals is 1781 s (a typical one is 440 to 700 s), and
 * this is four times that. It is a bound on a forgotten scope, not a deadline for a
 * slow run: a run that is still working at two hours has already been judged
 * hung by the per-test timeout many times over. systemd enforces it, so it holds
 * when the coordinator that opened the scope is the thing that died.
 */
export const GATE_RUNTIME_MAX_SECONDS = 7_200;

/** The scope a gate run lives in, as far as stopping it is concerned. */
export interface GateScope {
  unit: string;
  manager: RunEnvelopeManager;
}

/**
 * Stop the scope a previous transaction opened and never closed.
 *
 * The scope is stopped on every outcome the transaction can observe; one killed by a signal
 * nothing catches observes nothing, and the gates it started keep running in a scope nobody
 * is waiting for. The scope's name is written down before the gates start, so the next
 * transaction — which holds the transaction lock, so no other is running — knows exactly
 * which unit is left over and stops it by name. A record that cannot be read is not "no
 * record": the unit it names is unknown, and the transaction stops rather than guess.
 */
export async function reapRecordedGateScope(
  recordFile: string,
  stop: (scope: GateScope) => Promise<RunScopeStop> = stopRunEnvelopeScope,
): Promise<GateScope | null> {
  const raw = await readFile(recordFile, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (raw === null) return null;
  const scope = RecordedGateScopeSchema.parse(JSON.parse(raw));
  const stopped = await stop(scope);
  if (stopped.status === 'unstoppable') throw new Error(describeRunScopeStop(stopped));
  await rm(recordFile, { force: true });
  return scope;
}

/**
 * `stopRunScopeAfter` with the scope written down for the duration of the run, and a
 * previous run's leftover reaped first.
 */
export async function runInRecordedScope<T>(input: {
  recordFile: string;
  scope: GateScope | null;
  action: () => Promise<T>;
  stop?: (scope: GateScope) => Promise<RunScopeStop>;
}): Promise<T> {
  await reapRecordedGateScope(input.recordFile, input.stop);
  if (input.scope !== null)
    await writeFileAtomic(input.recordFile, `${JSON.stringify(input.scope)}\n`, {
      mode: 0o600,
      durability: 'directory',
    });
  let teardownVerified = input.scope === null;
  try {
    return await stopRunScopeAfter(input.scope, input.action, async (scope) => {
      const stopped = await (input.stop ?? stopRunEnvelopeScope)(scope);
      teardownVerified = stopped.status !== 'unstoppable';
      return stopped;
    });
  } finally {
    if (teardownVerified) await rm(input.recordFile, { force: true });
  }
}
