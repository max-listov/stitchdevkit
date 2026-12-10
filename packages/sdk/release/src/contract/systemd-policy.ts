import { z } from 'zod';
import { SystemdIsolationSchema } from './systemd-isolation.ts';

/**
 * How much headroom the throttle gets before the ceiling kills.
 *
 * `memory-max` puts `MemoryHigh` on `MemoryMax`, which is the same as declaring
 * no throttle at all: the kernel begins reclaiming at the exact byte where it
 * would otherwise kill, so the only outcome of crossing the line is the kill.
 * `percentOfMax` puts the throttle below the ceiling, where it does what it
 * exists for — reclaim and slow the allocator down first — and leaves the kill
 * as the outcome for a process that keeps climbing anyway.
 *
 * The literal stays, and stays the default shape, because a target that would
 * rather die quickly than run slowly is a legitimate declaration and was the
 * only one this contract could express.
 */
const SystemdMemoryHighSchema = z.union([
  z.literal('memory-max'),
  z.strictObject({ percentOfMax: z.number().int().min(1).max(99) }),
]);
type SystemdMemoryHigh = z.infer<typeof SystemdMemoryHighSchema>;

/**
 * How many times systemd will bring the unit back, and over what window.
 *
 * This is the field that decides whether a memory spike is a gap of seconds or
 * a permanent outage, and until it existed the unit did not carry it: systemd
 * applied `DefaultStartLimitIntervalSec` and `DefaultStartLimitBurst` from the
 * host, so the same revision-bound unit had different restart semantics on two
 * machines and the digest that is supposed to bind reboot behaviour did not
 * cover the part that ends the service.
 *
 * Measured on systemd 255, `OOMPolicy=stop` with `MemoryMax`/`MemorySwapMax=0`:
 * a cgroup kill sets `Result=oom-kill`, the unit enters `failed`, and
 * `Restart=on-failure` restarts it — the OOM stop is a failure to systemd, not
 * an ordinary stop. What ends the service is this limit: after `burst` starts
 * inside `intervalMs` the unit logs `Start request repeated too quickly` and
 * stays `failed` with nothing left to bring it back.
 *
 * The default reproduces systemd's own (5 starts per 10s), so a unit rendered
 * before this field behaves identically after it — the change is that the value
 * is now written down, digest-bound and observable rather than inherited from a
 * host file nobody reads. A target that must always come back declares
 * `burst: 0`, which disables the rate limit outright (verified: 12 restarts in
 * six seconds under `StartLimitBurst=0`).
 */
const SystemdStartLimitSchema = z.strictObject({
  intervalMs: z.number().int().min(0).max(86_400_000),
  burst: z.number().int().min(0).max(1_000),
});
type SystemdStartLimit = z.infer<typeof SystemdStartLimitSchema>;

export const DEFAULT_SYSTEMD_START_LIMIT: SystemdStartLimit = {
  intervalMs: 10_000,
  burst: 5,
};

/**
 * How a unit that keeps failing slows down: each automatic restart waits longer than the one
 * before, from the declared `delayMs` up to `maxDelayMs`, in `steps` geometric steps
 * (`RestartSteps=`/`RestartMaxDelaySec=`, systemd 254 and later). `steps: 0` keeps the delay
 * constant.
 *
 * Without it a crashing unit restarts every `delayMs` until the start limit counts it out, and a
 * unit counted out stays down until somebody runs `reset-failed`: the burst that ends the service
 * is reached in seconds. With it the same unit is retried for as long as it fails, ever more
 * slowly, and the restart count and the next delay are what an operator reads
 * (`NRestarts`, `RestartUSecNext`). Measured on systemd 259 with `RestartSec=200ms`,
 * `RestartSteps=3`, `RestartMaxDelaySec=2s`: the delays were 200ms, 431ms, 928ms, then 2s on
 * every restart after.
 */
export const SystemdRestartBackoffSchema = z.strictObject({
  maxDelayMs: z.number().int().min(100).max(3_600_000),
  steps: z.number().int().min(0).max(20).default(5),
});
export type SystemdRestartBackoff = z.infer<typeof SystemdRestartBackoffSchema>;

/**
 * The backoff of a unit that declares none: five steps up to a minute.
 *
 * From the managed default of 5s the delays are 5s, 8.2s, 13.5s, 22.2s, 36.5s, then a minute, so
 * the default start limit (5 starts in 10s) is never reached and a crashing unit is retried once
 * a minute for as long as it crashes; from the unpoliced unit's 2s they are 2s, 3.9s, 7.8s,
 * 15.4s, 30.4s, then a minute: three starts in any ten seconds, never five.
 */
export const DEFAULT_SYSTEMD_RESTART_BACKOFF: SystemdRestartBackoff = {
  maxDelayMs: 60_000,
  steps: 5,
};

/** The backoff a unit runs with: the declared one, or the default stretched over a longer base delay. */
export function effectiveSystemdRestartBackoff(restart: {
  delayMs: number;
  backoff?: SystemdRestartBackoff | undefined;
}): SystemdRestartBackoff {
  if (restart.backoff) return restart.backoff;
  return {
    ...DEFAULT_SYSTEMD_RESTART_BACKOFF,
    maxDelayMs: Math.max(DEFAULT_SYSTEMD_RESTART_BACKOFF.maxDelayMs, restart.delayMs),
  };
}

/**
 * The process says itself when it is ready (`Type=notify`): systemd counts the unit started only
 * when the process sent `READY=1`, and `systemctl start` waits for that message for at most
 * `timeoutMs` (`TimeoutStartSec=`). A process that sends nothing in that time fails its start with
 * `Result=timeout`, so a release that starts it fails and says why, instead of calling a process
 * ready because it has not exited yet. The package sends the message
 * (`bindReleasedApplication(...).ready()`, `notifySystemdReady()`), so the application needs no
 * system call of its own.
 */
export const SystemdHandshakeSchema = z.strictObject({
  timeoutMs: z.number().int().min(1_000).max(3_600_000),
});
export type SystemdHandshake = z.infer<typeof SystemdHandshakeSchema>;

export const SystemdManagedPolicySchema = z.strictObject({
  memoryHigh: SystemdMemoryHighSchema,
  memorySwap: z.literal('disabled'),
  tasksMax: z.number().int().min(1).max(65_535),
  /**
   * Fixed, because the alternatives are worse and the reason is measurable.
   *
   * `continue` leaves a unit whose process was killed by the kernel counted as
   * running, which is the one state an operator cannot act on. `kill` sets
   * `memory.oom.group` and takes the whole cgroup down, which for a unit whose
   * children are the point of it is a larger outage than the kill that caused
   * it. `stop` produces `Result=oom-kill` — a failure, restartable and
   * distinguishable afterwards from a stop somebody asked for.
   */
  oomPolicy: z.literal('stop'),
  /**
   * Who receives the stop signal. `mixed` sends SIGTERM to the main process only and SIGKILL to
   * whatever of the unit is left when it has exited or the stop timeout ran out — so an
   * application drains its work while the children doing it (an encoder, a converter) keep
   * running. `control-group` signals every process at once: a conversion in flight died at the
   * first signal, answered its user with a failure and put an error line into the release window.
   */
  killMode: z.enum(['mixed', 'control-group']),
  restart: z
    .strictObject({
      condition: z.enum(['always', 'on-failure']),
      delayMs: z.number().int().min(100).max(300_000),
      /** Absent means `DEFAULT_SYSTEMD_RESTART_BACKOFF`; see `SystemdRestartBackoffSchema`. */
      backoff: SystemdRestartBackoffSchema.optional(),
    })
    .refine(
      (restart) =>
        restart.backoff === undefined || restart.backoff.maxDelayMs >= restart.delayMs,
      {
        error:
          'restart.backoff.maxDelayMs is shorter than restart.delayMs: the delay would shrink instead of grow',
        path: ['backoff', 'maxDelayMs'],
      },
    ),
  /* Defaulted so a manifest written before the field parses unchanged. */
  startLimit: SystemdStartLimitSchema.default(DEFAULT_SYSTEMD_START_LIMIT),
  /**
   * What the application gives up of the default sandbox, setting by setting with its reason.
   * Absent is the whole profile (`supervisor/systemd-service-confinement.ts`).
   */
  isolation: SystemdIsolationSchema.optional(),
});

export type SystemdManagedPolicy = z.infer<typeof SystemdManagedPolicySchema>;

/** The throttle in bytes, given the ceiling the target declared. */
export function systemdMemoryHighBytes(
  memoryHigh: SystemdMemoryHigh,
  memoryLimitBytes: number,
): number {
  if (memoryHigh === 'memory-max') return memoryLimitBytes;
  return Math.floor((memoryLimitBytes * memoryHigh.percentOfMax) / 100);
}
