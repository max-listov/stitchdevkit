import { expect } from 'bun:test';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import type { HostAppsSystemdObservation } from '../src/host-apps/driver-contract.ts';
import { incidentOf, stateOf } from '../src/host-apps/row-projection.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import {
  CRASH_LOOP_RESTARTS,
  systemdUnitAwaitsRestart,
} from '../src/supervisor/systemd-unit-lifecycle.ts';
import {
  activateProbeRelease,
  monotonicOf,
  PROBE_ACCOUNT,
  type ProbeReport,
  prepareProbeRelease,
  probeDeployment,
  probeReport,
  unitProperty,
} from './fixtures/real-systemd-release.ts';

/*
 * What a unit's start and its restarts are on the host's real systemd, as the product renders and
 * starts them, under an account without root: a role whose process says itself when it is ready,
 * and a role that keeps failing and is retried ever more slowly.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);
const FIRST_SHA = '1'.repeat(40);

function probeName(): string {
  return `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
}

async function reportOf(
  deployment: Awaited<ReturnType<typeof probeDeployment>>,
  sha: string,
): Promise<ProbeReport> {
  let report: ProbeReport | null = null;
  await until(
    async () => {
      report = await probeReport(deployment, 'api', sha);
      return report !== null;
    },
    15_000,
    'the api unit reported',
  );
  if (report === null) throw new Error('the api unit never reported');
  return report;
}

/** The messages of an error and of every cause under it, outermost first. */
function causeChain(error: unknown): string[] {
  const messages: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages;
}

const READY_AFTER_MS = 1_500;

nativeTest(
  'a release waits for the role to say it is ready, and counts it started from that message',
  async () => {
    const deployment = await probeDeployment(
      await roots.under('/run', 'devkit-probe-runtime-'),
      probeName(),
      [{ name: 'api', handshake: { readyAfterMs: READY_AFTER_MS } }],
      { handshake: { timeoutMs: 20_000 } },
    );
    const unit = deployment.unitOf('api');
    await adoptProbeUnits([unit]);
    try {
      const startedAt = performance.now();
      await activateProbeRelease(
        deployment,
        await prepareProbeRelease(deployment, FIRST_SHA),
      );
      const activationMs = performance.now() - startedAt;

      expect(await unitProperty(unit, 'Type')).toBe('notify');
      /* The launcher runs the entrypoint itself, so only the unit's main process may say it. */
      expect(await unitProperty(unit, 'NotifyAccess')).toBe('main');
      expect(await unitProperty(unit, 'User')).toBe(PROBE_ACCOUNT.user);
      expect(await unitProperty(unit, 'ActiveState')).toBe('active');
      const report = await reportOf(deployment, FIRST_SHA);
      expect(report.uid).toBe(PROBE_ACCOUNT.uid);
      expect(report.notify).toBe('sent');
      /*
       * systemd counted the unit started when the message came, not when the process was forked:
       * the gap is the program's own wait. The activation returned after it, and long before the
       * start budget, so what ended the wait was the message and not the timeout.
       */
      const forkedUs = await monotonicOf(unit, 'ExecMainStartTimestampMonotonic');
      const activeUs = await monotonicOf(unit, 'ActiveEnterTimestampMonotonic');
      expect(activeUs - forkedUs).toBeGreaterThanOrEqual(READY_AFTER_MS * 1_000);
      expect(activationMs).toBeGreaterThanOrEqual(READY_AFTER_MS);
      expect(activationMs).toBeLessThan(20_000);
    } finally {
      await removeProbeUnits([unit]);
    }
  },
  120_000,
);

nativeTest(
  'a role that never says it is ready fails the release with the reason, once its start budget is spent',
  async () => {
    const deployment = await probeDeployment(
      await roots.under('/run', 'devkit-probe-runtime-'),
      probeName(),
      [{ name: 'api', handshake: 'never' }],
      { handshake: { timeoutMs: 2_000 } },
    );
    const unit = deployment.unitOf('api');
    await adoptProbeUnits([unit]);
    try {
      const startedAt = performance.now();
      const failure = await activateProbeRelease(
        deployment,
        await prepareProbeRelease(deployment, FIRST_SHA),
      ).then(
        () => null,
        (error: unknown) => error,
      );
      const activationMs = performance.now() - startedAt;
      expect(failure).not.toBeNull();
      expect(causeChain(failure).join('\n')).toContain(
        `systemd-readiness-not-reported: ${unit} did not send READY=1 within 2s`,
      );
      /* The process ran: it printed its report, and only the message was missing. */
      expect((await reportOf(deployment, FIRST_SHA)).notify).toBeUndefined();
      expect(activationMs).toBeGreaterThanOrEqual(2_000);
      /* The first install of the unit is taken back, so nothing of the failed role keeps running. */
      expect(await unitProperty(unit, 'ActiveState')).not.toBe('active');
    } finally {
      await removeProbeUnits([unit]);
    }
  },
  120_000,
);

const BACKOFF = { delayMs: 200, maxDelayMs: 1_600, steps: 3 };

nativeTest(
  'a role that keeps failing is restarted ever more slowly, and the count and the next delay are read by the node',
  async () => {
    const deployment = await probeDeployment(
      await roots.under('/run', 'devkit-probe-runtime-'),
      probeName(),
      [{ name: 'api' }],
      {
        policy: {
          memoryHigh: 'memory-max',
          memorySwap: 'disabled',
          tasksMax: 128,
          oomPolicy: 'stop',
          killMode: 'control-group',
          restart: {
            condition: 'always',
            delayMs: BACKOFF.delayMs,
            backoff: { maxDelayMs: BACKOFF.maxDelayMs, steps: BACKOFF.steps },
          },
          startLimit: { intervalMs: 10_000, burst: 0 },
        },
      },
    );
    const unit = deployment.unitOf('api');
    await adoptProbeUnits([unit]);
    try {
      const serving = await prepareProbeRelease(deployment, FIRST_SHA);
      await activateProbeRelease(deployment, serving);
      await reportOf(deployment, FIRST_SHA);
      /* The serving program now exits at once, and the running one is killed. */
      await writeFileExactMode(
        path.join(serving.releaseRoot, 'dist/api.js'),
        'process.exit(3);\n',
        {
          mode: 0o644,
        },
      );
      expect(
        (await runProcess(['systemctl', 'kill', '--signal=SIGKILL', '--', unit], '/'))
          .exitCode,
      ).toBe(0);

      const driver = createDefaultHostAppsDriver();
      const delaysByRestart = new Map<number, number>();
      const seen: {
        last: HostAppsSystemdObservation | null;
        betweenRestarts: HostAppsSystemdObservation | null;
      } = { last: null, betweenRestarts: null };
      await until(
        async () => {
          const observation = await driver.observe(unit);
          seen.last = observation;
          if (systemdUnitAwaitsRestart(observation)) seen.betweenRestarts = observation;
          if (
            observation.restarts !== null &&
            typeof observation.nextRestartDelayMs === 'number'
          )
            delaysByRestart.set(observation.restarts, observation.nextRestartDelayMs);
          return (observation.restarts ?? 0) >= 5;
        },
        30_000,
        'the failing unit was restarted five times',
      );
      const observed = seen.last;
      if (observed === null) throw new Error('the unit was never observed');
      expect(observed.restartSteps).toBe(BACKOFF.steps);
      expect(observed.restartMaxDelayMs).toBe(BACKOFF.maxDelayMs);
      /*
       * The delay before restart n+1 is delay·ratio^n, ratio (1600/200)^(1/3) = 2: 200ms, 400ms,
       * 800ms, then 1.6s on every restart after.
       */
      const sequence = [...delaysByRestart.entries()].sort(
        ([left], [right]) => left - right,
      );
      for (const [restarts, delayMs] of sequence)
        expect(delayMs).toBeCloseTo(
          Math.min(BACKOFF.delayMs * 2 ** restarts, BACKOFF.maxDelayMs),
          0,
        );
      expect(sequence.at(-1)?.[1]).toBe(BACKOFF.maxDelayMs);
      /* Retried, not given up on: systemd never puts the unit into `failed`. */
      expect(await unitProperty(unit, 'ActiveState')).not.toBe('failed');
      /*
       * But the row an operator reads says it is failing, with the cause of the last exit, not that
       * it is starting: `systemd` reports `activating` all the while it waits to retry.
       */
      const waiting = seen.betweenRestarts;
      if (waiting === null) throw new Error('the unit was never seen between restarts');
      expect(waiting.activeState).toBe('activating');
      /* Five restarts and the delay at its ceiling: a crash loop, not one failure. */
      expect(waiting.restarts ?? 0).toBeGreaterThanOrEqual(CRASH_LOOP_RESTARTS);
      expect(stateOf(waiting)).toBe('crash-looping');
      expect(incidentOf(waiting, undefined)).toBe('exit-code/restarting');
    } finally {
      await removeProbeUnits([unit]);
    }
  },
  120_000,
);
