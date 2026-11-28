import { readdirSync, readFileSync, writeSync } from 'node:fs';
import packageMetadata from '../../../../package.json' with { type: 'json' };
import { startLoopClock } from './loop-clock.ts';
import { startResidentNodeReadService } from './node-read-service.ts';
import { RESIDENT_STOP_DRAIN_GRACE_MS, RESIDENT_STOP_WATCHDOG_MS } from './stop-bound.ts';

/* The processes this one started and has not reaped, where the kernel says so. */
function ownChildren(): { pid: number; command: string }[] | null {
  if (process.platform !== 'linux') return null;
  // tolerates: a /proc that cannot be listed; the shutdown report then names no children (null) rather than guessing.
  try {
    return readdirSync('/proc/self/task')
      .flatMap((task) =>
        readFileSync(`/proc/self/task/${task}/children`, 'utf8').trim().split(/\s+/),
      )
      .filter(Boolean)
      .map((pid) => ({
        pid: Number(pid),
        command: (() => {
          // tolerates: a child that exited before its name was read; the shutdown report lists it without a name.
          try {
            return readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
          } catch {
            return '';
          }
        })(),
      }));
  } catch {
    return null;
  }
}

/**
 * Say the few things that are facts, so silence means something.
 *
 * This service wrote nothing, anywhere, for its whole life: not on start, not on
 * shutdown. Under systemd that was invisible — a unit with no output simply has an
 * empty journal — and on macOS launchd discarded whatever a crash printed, so the
 * previous release gave the agent two files to write into. Measured by the operator
 * of that node: both files stayed at zero bytes for three and a half hours, and the
 * binary run by hand outside launchd wrote nothing either. Their conclusion is the
 * one that matters — two files that look like a service log and are always empty
 * promise observability that does not exist, and a reader seeing zero concludes "the
 * service is quiet" when the truth is "the service cannot speak".
 *
 * So: three lines per lifetime, no per-request noise. Requests are already recorded,
 * with timings and callers, in the audit journal — duplicating them here would grow
 * without bound and say nothing new, which is how a log stops being read. What these
 * lines add is the part no journal holds: that this process reached serving, which
 * sockets it owns, where its journals are, and that it stopped on purpose. An empty
 * file now means the service never got that far, which is a fact rather than an
 * absence of one.
 */
export async function runResidentNodeReadService(
  input: Parameters<typeof startResidentNodeReadService>[0] = {},
  options: { watchdogMs?: number } = {},
): Promise<number> {
  const service = await startResidentNodeReadService(input);
  const clock = startLoopClock();
  /*
   * Measured from the instant this process BEGAN SERVING, which is the instant the
   * line below reports — not from process spawn.
   *
   * The two must be checkable against each other: an operator verifying the field
   * subtracts the timestamps, and if the number were taken before startup it would
   * exceed that difference by however long binding the sockets took, which reads as
   * the field and the clock disagreeing.
   *
   * What this number does NOT include, stated so nobody later assumes it does: the
   * interval between the process appearing and this line — the cost of binding the
   * sockets — is measured by nothing here. It is visible to whoever watches both
   * events and is otherwise a known unmeasured quantity, which is a different thing
   * from zero. A process that dies inside that interval writes no line at all, and
   * that absence is the only signal for that case.
   */
  /*
   * The signal is listened for BEFORE this process claims to be serving.
   *
   * These two lines used to be the other way round — `serving` written, then the
   * listeners registered inside the promise executor below — and between them lay a
   * window in which SIGTERM met the default disposition: the process died with exit
   * 143 having written no `stopping` and no `stopped`. On a quiet machine the window
   * is invisible; reproduced under twelve spinning cores it took three of five runs.
   *
   * That ordering made the `serving` line a promise the process could not keep. It
   * says "I am serving", and a reader takes it to mean the shutdown lines will follow,
   * because the absence of `stopped` is what an unclean death is supposed to signal.
   * A process that can be killed silently one instruction after saying it is serving
   * turns that signal into noise. So the ability to answer a signal is acquired first,
   * and only then is the claim made.
   *
   * A signal arriving BEFORE this point — during startup — still writes nothing, and
   * that remains the documented meaning of no line at all.
   */
  const signalled = new Promise<NodeJS.Signals>((resolve) => {
    process.once('SIGTERM', () => resolve('SIGTERM'));
    process.once('SIGINT', () => resolve('SIGINT'));
  });
  /* Read in the same turn the signal is answered, before anything else runs. */
  const noticed = () => ({ at: performance.now(), floor: clock.signalFloor() });
  const servingSince = performance.now();
  process.stdout.write(
    `${JSON.stringify({
      schema: 'resident-node-read-lifecycle/v1',
      event: 'serving',
      version: packageMetadata.version,
      pid: process.pid,
      sockets: {
        residentRead: service.socketPath,
        nodeObservation: service.httpSocketPath,
        runtimeOwner: service.runtimeOwnerHttpServer
          ? service.runtimeOwnerSocketPath
          : null,
        consumerUpdateAuthority: service.consumerUpdateAuthoritySocketPath,
      },
      at: new Date().toISOString(),
    })}\n`,
  );
  const signal = await Promise.race([signalled, service.socketLost]);
  const notice = noticed();
  /*
   * At most this long the signal can have waited for the loop: it arrived no
   * earlier than the clock's floor. An upper bound, one tick coarse, and the only
   * honest number — the arrival itself is not observable from JavaScript.
   */
  const signalLagMs = Math.max(0, Math.round(notice.at - notice.floor));
  /*
   * Named before the close rather than after: a shutdown that hangs is the case a
   * reader most needs the line for, and a line written afterwards is the line that
   * never arrives.
   */
  process.stdout.write(
    `${JSON.stringify({
      schema: 'resident-node-read-lifecycle/v1',
      event: 'stopping',
      signal,
      signalLagMs,
      pid: process.pid,
      at: new Date().toISOString(),
    })}\n`,
  );
  /*
   * A watchdog for what the resident does not know it holds — a safeguard, not the
   * bound. The bound is systemd's SIGKILL.
   *
   * Exiting used to be left to the event loop running dry, and anything still
   * holding it — a read nobody cancelled, a child that ignored TERM — kept the
   * process alive after `stopped` until systemd's SIGKILL: a development node's
   * journald, 2026-09-28 23:51:50 `stopped`, 23:52:00 `timed out. Killing`.
   * Cancellation now reaches what the resident owns; this catches the rest, writes
   * what was still in flight and which children were alive — synchronously,
   * because the process ends on the next line — and exits non-zero so the journal
   * records a defect rather than a clean stop. Unreferenced, so it never itself
   * keeps a clean process alive.
   *
   * Its budget counts from the earliest the signal can have arrived — the last
   * loop tick, or the start of a stall that just ended — not from this line, so time the signal spent waiting for a busy loop is already
   * spent. What it cannot do is fire while the loop is blocked again after this
   * line: a timer runs on the loop it guards, and Bun delivers no signal to any
   * other thread. A loop blocked past the bound is killed by systemd, and the
   * `loop-stalled` can record the delay only if the loop recovers before the kill;
   * it identifies neither the blocking operation nor a stall that never returns.
   */
  let phase: 'closing' | 'exiting' = 'closing';
  const watchdogMs = options.watchdogMs ?? RESIDENT_STOP_WATCHDOG_MS;
  const remainingMs = Math.max(
    Math.min(RESIDENT_STOP_DRAIN_GRACE_MS, watchdogMs),
    watchdogMs - (performance.now() - notice.floor),
  );
  setTimeout(() => {
    writeSync(
      1,
      `${JSON.stringify({
        schema: 'resident-node-read-lifecycle/v1',
        event: 'stop-overran',
        signal,
        pid: process.pid,
        phase,
        watchdogMs,
        signalLagMs,
        inFlight: service.inFlight(),
        children: ownChildren(),
        at: new Date().toISOString(),
      })}\n`,
    );
    process.exit(1);
  }, remainingMs).unref();
  await service.close();
  phase = 'exiting';
  clock.stop();
  process.stdout.write(
    `${JSON.stringify({
      schema: 'resident-node-read-lifecycle/v1',
      event: 'stopped',
      pid: process.pid,
      /*
       * How long this life lasted, measured by the process about itself.
       *
       * The timestamps already allow the subtraction, and the operator who reads
       * these files asked for the number anyway with a reason worth keeping: between
       * lives the file is appended to, so `serving` and `stopped` can end up screens
       * apart, and arithmetic across a scroll is arithmetic somebody gets wrong. It
       * sits on `stopped` and nowhere else, because that is the only line that knows
       * it — an unclean death writes no line at all, and the absence of a duration is
       * then the same signal as the absence of `stopped`.
       */
      uptimeMs: Math.max(0, Math.round(performance.now() - servingSince)),
      at: new Date().toISOString(),
    })}\n`,
  );
  return signal === 'resident-required-socket-lost' ? 1 : 0;
}
