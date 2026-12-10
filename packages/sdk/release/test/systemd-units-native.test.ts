import { expect } from 'bun:test';
import { lstat, readlink, rm, stat } from 'node:fs/promises';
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
import {
  activateProbeRelease,
  foreignReach,
  monotonicOf,
  PROBE_ACCOUNT,
  type ProbeReport,
  prepareProbeRelease,
  probeDeployment,
  probeReport,
  probeStatePath,
  unitProperty,
} from './fixtures/real-systemd-release.ts';

/*
 * The systemd runtime of a managed application on the host's real systemd: the units the product
 * renders, installed and ordered by the product's own driver, running as an account without root.
 * The in-memory drivers prove what the engine asks for; only systemd can say what it gets.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);
const FIRST_SHA = '1'.repeat(40);
const SECOND_SHA = '2'.repeat(40);

function probeName(): string {
  return `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
}

async function reportOf(
  deployment: Awaited<ReturnType<typeof probeDeployment>>,
  role: string,
  sha: string,
): Promise<ProbeReport> {
  let report: ProbeReport | null = null;
  await until(
    async () => {
      report = await probeReport(deployment, role, sha);
      return report !== null;
    },
    15_000,
    `the ${role} unit reported its state access`,
  );
  if (report === null) throw new Error(`the ${role} unit never reported`);
  return report;
}

nativeTest(
  'a unit running as an account without root reads and writes its runtime state and nothing else of the state root',
  async () => {
    const deployment = await probeDeployment(
      await roots.under('/run', 'devkit-probe-runtime-'),
      probeName(),
      [{ name: 'web' }],
    );
    const units = [deployment.unitOf('web')];
    await adoptProbeUnits(units);
    try {
      const context = await prepareProbeRelease(deployment, FIRST_SHA);
      await activateProbeRelease(deployment, context);
      expect(await unitProperty(units[0] ?? '', 'User')).toBe(PROBE_ACCOUNT.user);

      expect(await reportOf(deployment, 'web', FIRST_SHA)).toEqual({
        role: 'web',
        release: FIRST_SHA,
        uid: PROBE_ACCOUNT.uid,
        write: 'ok',
        read: 'ok',
        environmentFile: 'EACCES',
        bindingFile: 'EACCES',
        listState: 'EACCES',
        listRuntime: 'EACCES',
        listBindings: 'EACCES',
      });
      /* Another account on the host is refused at the runtime root, before the state. */
      expect(foreignReach(path.dirname(context.stateRoot))).toBe('ok');
      expect(foreignReach(context.stateRoot)).toBe('EACCES');
      expect(foreignReach(path.join(context.stateRoot, 'runtime'))).toBe('EACCES');
      expect(foreignReach(path.join(context.stateRoot, 'app.env'))).toBe('EACCES');
      expect(await unitProperty(units[0] ?? '', 'ActiveState')).toBe('active');

      /* What the unit wrote went through the release's link into the state, as the account. */
      const link = path.join(context.releaseRoot, probeStatePath('web'));
      expect((await lstat(link)).isSymbolicLink()).toBeTrue();
      const written = path.resolve(path.dirname(link), await readlink(link), 'written');
      expect(written.startsWith(path.join(context.stateRoot, 'runtime/releases/'))).toBe(
        true,
      );
      expect((await stat(written)).uid).toBe(PROBE_ACCOUNT.uid);
      /* The secrets kept their modes; the refusal above is theirs, not an accident. */
      expect((await stat(path.join(context.stateRoot, 'app.env'))).mode & 0o777).toBe(
        0o600,
      );
    } finally {
      await removeProbeUnits(units);
    }
  },
  90_000,
);

nativeTest(
  'dependent units start after their dependencies and stop before them, on real units',
  async () => {
    const deployment = await probeDeployment(
      await roots.under('/run', 'devkit-probe-runtime-'),
      probeName(),
      [
        { name: 'api' },
        { name: 'worker', dependsOn: ['api'] },
        { name: 'web', dependsOn: ['worker'] },
      ],
    );
    const order = ['api', 'worker', 'web'];
    const units = order.map((role) => deployment.unitOf(role));
    const [api, worker, web] = order.map((role) => deployment.unitOf(role));
    if (!api || !worker || !web) throw new Error('three roles are declared');
    await adoptProbeUnits(units);
    try {
      await activateProbeRelease(
        deployment,
        await prepareProbeRelease(deployment, FIRST_SHA),
      );
      /* systemd itself holds the order the rendered units declare. */
      expect((await unitProperty(worker, 'After')).split(' ')).toContain(api);
      expect((await unitProperty(web, 'After')).split(' ')).toContain(worker);
      const firstStarts = await Promise.all(
        units.map((unit) => monotonicOf(unit, 'ActiveEnterTimestampMonotonic')),
      );
      expect(firstStarts).toEqual([...firstStarts].sort((left, right) => left - right));

      await activateProbeRelease(
        deployment,
        await prepareProbeRelease(deployment, SECOND_SHA),
      );
      const stops = await Promise.all(
        units.map((unit) => monotonicOf(unit, 'InactiveEnterTimestampMonotonic')),
      );
      const starts = await Promise.all(
        units.map((unit) => monotonicOf(unit, 'ActiveEnterTimestampMonotonic')),
      );
      /* Stopped dependents first: web, then worker, then api. */
      expect(stops).toEqual([...stops].sort((left, right) => right - left));
      /* Every stop happened before any start, and the starts run dependencies first. */
      expect(Math.max(...stops)).toBeLessThan(Math.min(...starts));
      expect(starts).toEqual([...starts].sort((left, right) => left - right));
      /* Each role ran the second release; what it may do in its state is the other test's. */
      for (const role of order)
        expect((await reportOf(deployment, role, SECOND_SHA)).release).toBe(SECOND_SHA);
      for (const unit of units)
        expect(await unitProperty(unit, 'ActiveState')).toBe('active');
    } finally {
      await removeProbeUnits(units);
    }
  },
  120_000,
);

/*
 * A serving unit that crashed into systemd's start limit, then a release that fixes it. The
 * limit holds `systemctl start` refused until its interval ends — `stop`, `daemon-reload` and a
 * new unit file do not lift it — so the fix could not be released for as long as the window the
 * policy declares. The activation forgets a fallen unit's failure before it starts it, the way
 * the memory pause returns a stand.
 */
nativeTest(
  'a release starts a unit that crashed into its start limit',
  async () => {
    const deployment = await probeDeployment(
      await roots.under('/run', 'devkit-probe-runtime-'),
      probeName(),
      [{ name: 'web' }],
      {
        policy: {
          memoryHigh: 'memory-max',
          memorySwap: 'disabled',
          tasksMax: 128,
          oomPolicy: 'stop',
          killMode: 'control-group',
          restart: { condition: 'always', delayMs: 100 },
          /* A window no test outlives: the refusal cannot end by itself while the test runs. */
          startLimit: { intervalMs: 600_000, burst: 2 },
        },
      },
    );
    const unit = deployment.unitOf('web');
    await adoptProbeUnits([unit]);
    try {
      const serving = await prepareProbeRelease(deployment, FIRST_SHA);
      await activateProbeRelease(deployment, serving);
      await reportOf(deployment, 'web', FIRST_SHA);
      /*
       * The serving release breaks under the unit (its program is gone) and the process dies:
       * every restart exits at once, and systemd stops restarting it at the limit.
       */
      await rm(path.join(serving.releaseRoot, 'dist/web.js'));
      const killed = await runProcess(
        ['systemctl', 'kill', '--signal=SIGKILL', '--', unit],
        '/',
      );
      expect(killed.exitCode).toBe(0);
      await until(
        async () => (await unitProperty(unit, 'ActiveState')) === 'failed',
        30_000,
        'the unit reached its start limit',
      );

      await activateProbeRelease(
        deployment,
        await prepareProbeRelease(deployment, SECOND_SHA),
      );
      expect(await unitProperty(unit, 'ActiveState')).toBe('active');
      expect((await reportOf(deployment, 'web', SECOND_SHA)).release).toBe(SECOND_SHA);
    } finally {
      await removeProbeUnits([unit]);
    }
  },
  120_000,
);
