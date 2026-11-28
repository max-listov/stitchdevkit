#!/usr/bin/env bun
import { runFiniteCommand, signalExitStatus } from 'stitchdevkit';
import { type RunScopeStop, stopRunEnvelopeScope } from 'stitchdevkit/release';
import { z } from 'zod';
import { recoverReleaseMemoryPause } from '../../packages/sdk/release/src/node/memory/stand-pause.ts';
import type { GateScope } from '../gate-scope.ts';
import { CallerSchema, type ReleaseCaller, untilCallerEnds } from './lifetime.ts';

/** The status of gates stopped because the controller that started them is gone. */
export const GATE_OWNER_ENDED_EXIT = 143;

const ArgumentsSchema = z.strictObject({
  owner: CallerSchema,
  records: z.string().startsWith('/'),
  scope: z.strictObject({ unit: z.string().min(1), manager: z.enum(['system', 'user']) }),
});
export type GateOwnerWatch = z.infer<typeof ArgumentsSchema>;

/** The words this watch is started with, in front of the gate command, inside the gate scope. */
export function gateOwnerWatchWrapper(watch: GateOwnerWatch): string[] {
  return [process.execPath, import.meta.path, JSON.stringify(watch), '--'];
}

/**
 * The gates of a release, run so that they end with the controller that started them.
 *
 * A controller killed by a signal nothing catches unwinds nothing: its gates kept running in
 * their scope for as long as the scope's runtime bound allowed, holding the node's run place,
 * and the stands it paused stayed down until somebody ran the next release or `bun run status`.
 * This is the scope's first process, so it lives exactly as long as the gates do; it watches the
 * controller by native process identity, and when the controller is gone it stops the gate
 * command, starts the stands the controller paused (the same recovery the next release would
 * run) and stops the scope itself, which removes whatever the command left behind and this
 * process with it. While the controller lives it changes nothing: the command's status is its own.
 */
export async function watchGateOwner(input: {
  watch: GateOwnerWatch;
  argv: readonly [string, ...string[]];
  report?: (line: string) => void;
  untilEnded?: (owner: ReleaseCaller, stop: AbortSignal) => Promise<Error | null>;
  recover?: typeof recoverReleaseMemoryPause;
  stopScope?: (scope: GateScope) => Promise<RunScopeStop>;
}): Promise<number> {
  const report = input.report ?? ((line: string) => console.error(line));
  const finished = new AbortController();
  const ownerGone = new AbortController();
  const watching = (
    input.untilEnded ?? ((owner, stop) => untilCallerEnds([owner], stop))
  )(input.watch.owner, finished.signal).then((ended) => {
    if (ended !== null) ownerGone.abort(ended);
  });
  let status: number;
  try {
    const outcome = await runFiniteCommand({
      argv: input.argv,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: 'inherit',
      signal: ownerGone.signal,
    });
    status = outcome.exitCode ?? signalExitStatus(outcome.signal);
  } catch (error) {
    if (!ownerGone.signal.aborted) throw error;
    status = GATE_OWNER_ENDED_EXIT;
  } finally {
    finished.abort();
    await watching;
  }
  if (!ownerGone.signal.aborted) return status;
  const reason = ownerGone.signal.reason;
  report(
    `gate-owner-ended: the release controller (PID ${input.watch.owner.pid}) is gone (${reason instanceof Error ? reason.message : String(reason)}); the gates were stopped`,
  );
  await (input.recover ?? recoverReleaseMemoryPause)({
    records: input.watch.records,
    report,
  }).catch((error: unknown) => {
    report(
      `gate-owner-ended: the paused stands were not returned (${error instanceof Error ? error.message : String(error)}); the next release or \`bun run status\` returns them`,
    );
  });
  /* Last: stopping the scope ends this process too. */
  await (input.stopScope ?? stopRunEnvelopeScope)(input.watch.scope);
  return GATE_OWNER_ENDED_EXIT;
}

if (import.meta.main) {
  const [watch, separator, head, ...rest] = Bun.argv.slice(2);
  if (watch === undefined || separator !== '--' || head === undefined) {
    console.error('Usage: gate-owner-watch.ts <watch JSON> -- <command> [arguments…]');
    process.exit(64);
  }
  process.exit(
    await watchGateOwner({
      watch: ArgumentsSchema.parse(JSON.parse(watch)),
      argv: [head, ...rest],
    }),
  );
}
