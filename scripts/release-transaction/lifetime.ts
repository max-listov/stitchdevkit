import { setTimeout as delay } from 'node:timers/promises';
import { ambientEnvironmentWith } from 'stitchdevkit';
import {
  observeProcessInstance,
  ProcessInstanceSchema,
  probeProcessOwner,
} from 'stitchkit/process';
import { z } from 'zod';
import { restoreReleaseMemory } from '../../packages/sdk/release/src/node/memory/stand-pause.ts';

export const RELEASE_CALLERS_ENV = 'DEVKIT_RELEASE_CALLERS';
export const CallerSchema = z.strictObject({
  pid: z.number().int().min(2),
  instance: ProcessInstanceSchema,
});
export type ReleaseCaller = z.infer<typeof CallerSchema>;
const CallersSchema = z.array(CallerSchema).min(1).max(2);

export async function captureCaller(pid: number): Promise<ReleaseCaller> {
  const observed = await observeProcessInstance(pid);
  if (pid <= 1 || observed.state !== 'observed')
    throw new Error('release-caller-lifetime-unavailable', {
      cause: observed.state === 'observed' ? undefined : observed.cause,
    });
  return CallerSchema.parse({ pid, instance: observed.instance });
}

/** Keep the CLI and its invoking wrapper as explicit cancellation owners across sudo/Bun wrappers. */
export async function releaseCommandEnvironment() {
  const callers = await Promise.all([
    captureCaller(process.pid),
    captureCaller(process.ppid),
  ]);
  return ambientEnvironmentWith({
    [RELEASE_CALLERS_ENV]: JSON.stringify(CallersSchema.parse(callers)),
  });
}

/**
 * Resolves with why the first of `callers` stopped being the live process it was (ended, or no
 * longer readable), or with `null` once `stop` fires. Native process identity, not the PID: a
 * reused PID is an ended caller.
 */
export async function untilCallerEnds(
  callers: readonly ReleaseCaller[],
  stop: AbortSignal,
): Promise<Error | null> {
  while (!stop.aborted) {
    for (const caller of callers) {
      const owner = await probeProcessOwner(caller.pid, caller.instance);
      if (owner.identity !== 'matched' || owner.liveness !== 'alive') {
        const unreadable =
          owner.identity === 'unavailable' ||
          owner.identity === 'legacy' ||
          owner.liveness === 'not-probed';
        return new Error(
          `${unreadable ? 'release-caller-unreadable' : 'release-caller-ended'}: PID ${caller.pid} (${owner.identity}, ${owner.liveness})`,
          { cause: owner.cause },
        );
      }
    }
    // sleeps: native parent lifetime has no portable exit event in the child.
    // tolerates: `stop` cuts the wait short, and the loop condition reads it next.
    await delay(250, undefined, { signal: stop }).catch(() => undefined);
  }
  return null;
}

/**
 * Signals cancel work without leaving its stack: host commands settle, their scope closes,
 * and only then are paused stands returned. The CLI's declared owners and the direct parent
 * are checked by native epoch, so an intermediate live wrapper cannot hide upstream death.
 * A second signal is the operator refusing to wait for that unwind: the process exits at once
 * and, like a controller killed with SIGKILL, leaves its gates to the scope's own watch
 * (`gate-owner-watch.ts`), which stops them and returns the paused stands; the recorded scope
 * is still reaped by the next transaction. A controller whose parent is PID 1 (started by systemd or detached
 * with setsid) has no caller to watch and refuses before any work.
 */
export async function ownReleaseLifetime() {
  const declared = Bun.env[RELEASE_CALLERS_ENV];
  const callers = [
    await captureCaller(process.ppid),
    ...(declared === undefined ? [] : CallersSchema.parse(JSON.parse(declared))),
  ];
  const controller = new AbortController();
  const closed = new AbortController();
  let exitCode: number | null = null;
  let osSignalReceived = false;
  const cancel = (code: number, cause: unknown) => {
    if (controller.signal.aborted) return;
    exitCode = code;
    controller.abort(cause);
  };
  const interrupt = (signal: NodeJS.Signals, code: number) => {
    if (!osSignalReceived) {
      osSignalReceived = true;
      cancel(code, new Error(`release-interrupted: ${signal}`));
      return;
    }
    console.error(
      `release-interrupted-again: ${signal}; exiting without cleanup, the gate scope's watch stops the gates and returns paused stands`,
    );
    process.exit(code);
  };
  const statuses: Array<[NodeJS.Signals, number]> = [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ];
  const signals = statuses.map(([signal, code]) => ({
    signal,
    end: () => interrupt(signal, code),
  }));
  for (const { signal, end } of signals) process.on(signal, end);
  const monitor = untilCallerEnds(
    callers,
    AbortSignal.any([closed.signal, controller.signal]),
  )
    .then((ended) => {
      if (ended !== null) cancel(143, ended);
    })
    .catch((cause: unknown) => {
      if (!closed.signal.aborted) cancel(143, cause);
    });
  return {
    signal: controller.signal,
    get exitCode() {
      return exitCode;
    },
    async close() {
      closed.abort();
      try {
        await monitor;
        await restoreReleaseMemory();
      } finally {
        for (const { signal, end } of signals) process.off(signal, end);
      }
    },
  };
}

/**
 * The one way a release process runs: its work under the lifetime, the cleanup, then a status.
 *
 * An interruption that arrived while the work ran owns the status (130/143/129), whatever the
 * cancelled work returned or threw; one that arrives after the work settled does not repaint
 * a finished result.
 */
export async function runWithinReleaseLifetime(
  work: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
  const lifetime = await ownReleaseLifetime();
  let settled: { code: number } | { error: unknown };
  try {
    settled = { code: await work(lifetime.signal) };
  } catch (error) {
    settled = { error };
  }
  const interruptedBy = lifetime.exitCode;
  await lifetime.close();
  if (interruptedBy !== null) return interruptedBy;
  if ('error' in settled) throw settled.error;
  return settled.code;
}
