import { expect } from 'bun:test';
import { chmod, realpath } from 'node:fs/promises';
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
import { untilRead } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { sliceCgroupPath } from '../src/run/envelope.ts';
import { PROBE_ACCOUNT, unitProperty } from './fixtures/real-systemd-release.ts';

/*
 * A scheduled role of a DEV stand on the host's real systemd: `up` arms its timer and the timer
 * runs the role's oneshot service as the stand's account; `down` stops the timer, after which
 * nothing runs; `remove` takes both units away. The units, the slice and the checkout carry
 * `devkit-probe-`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

const EVERY_MS = 2_000;

async function activeParents(slice: string): Promise<string[]> {
  const active: string[] = [];
  for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1))
    if ((await unitProperty(parent, 'ActiveState')) === 'active') active.push(parent);
  return active;
}

/** The service's last run as systemd records it: when it started, and how it ended. */
async function lastRun(service: string) {
  return {
    startedMonotonic: Number(
      await unitProperty(service, 'ExecMainStartTimestampMonotonic'),
    ),
    activeState: await unitProperty(service, 'ActiveState'),
    result: await unitProperty(service, 'Result'),
    status: await unitProperty(service, 'ExecMainStatus'),
  };
}

nativeTest(
  'a scheduled role of a DEV stand runs on its timer as the stand account, stops with down and leaves with remove',
  async () => {
    const repo = await roots.shortRoot('devkit-probe-stand-');
    await chmod(repo, 0o755);
    await writeFileExactMode(path.join(repo, 'sweep.js'), "console.log('swept');\n", {
      mode: 0o644,
    });
    const id = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const declaration = defineDevStand({
      id,
      slice: `${id}.slice`,
      roles: [
        {
          id: 'sweep',
          command: { executable: 'bun', args: ['sweep.js'] },
          memoryPause: { mode: 'keep', reason: 'probe sweep' },
          schedule: { schedule: { everyMs: EVERY_MS }, timeoutMs: 30_000 },
        },
      ],
    });
    /* The links that name the processes lie here, and the account of the stand starts through them. */
    const stateRoot = await roots.shortRoot('devkit-probe-state-');
    await chmod(stateRoot, 0o755);
    const driver = createDefaultDevStandHostDriver({
      systemdUnitDir: '/etc/systemd/system',
      policyDir: await roots('dev-stand-policy-'),
      stateRoot,
    });
    const service = `${id}-sweep-dev.service`;
    const timer = `${id}-sweep-dev.timer`;
    const units = [timer, service, declaration.slice];
    const parentsBefore = await activeParents(declaration.slice);
    await adoptProbeUnits(units);
    try {
      const up = await upDevStand({
        declaration,
        repoRoot: repo,
        driver,
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath: await realpath(process.execPath),
      });
      expect(up.startedWaves).toEqual([[timer]]);
      expect(await unitProperty(timer, 'ActiveState')).toBe('active');
      expect(await unitProperty(timer, 'UnitFileState')).toBe('enabled');
      expect(await unitProperty(service, 'Type')).toBe('oneshot');

      /* The timer's run: the service started by systemd, ended 0, as the stand's account. */
      const ran = await untilRead(
        () => lastRun(service),
        (run) =>
          run.startedMonotonic > 0 &&
          run.activeState === 'inactive' &&
          run.result === 'success',
        30_000,
        'a run of the scheduled role started by its timer',
      );
      expect(ran.status).toBe('0');
      expect(await unitProperty(service, 'User')).toBe(PROBE_ACCOUNT.user);
      expect(await unitProperty(service, 'Slice')).toBe(declaration.slice);
      /* Runs come again on the interval: a later start than the first one seen. */
      await untilRead(
        () => lastRun(service),
        (run) => run.startedMonotonic > ran.startedMonotonic,
        30_000,
        'a second run of the scheduled role',
      );

      await downDevStand({ declaration, repoRoot: repo, driver });
      expect(await unitProperty(timer, 'ActiveState')).toBe('inactive');
      const stopped = await lastRun(service);
      // sleeps: the window of more than two intervals in which a stopped timer starts no run.
      await Bun.sleep(EVERY_MS * 2 + 1_000);
      expect((await lastRun(service)).startedMonotonic).toBe(stopped.startedMonotonic);

      const removed = await removeDevStand({ declaration, repoRoot: repo, driver });
      expect(removed.removedUnits).toEqual([timer, service]);
      for (const unit of [timer, service]) {
        expect(await Bun.file(path.join('/etc/systemd/system', unit)).exists()).toBe(
          false,
        );
        expect(await unitProperty(unit, 'LoadState')).toBe('not-found');
      }
    } finally {
      await removeProbeUnits(units);
      for (const parent of sliceCgroupPath(declaration.slice)
        .split('/')
        .slice(0, -1)
        .reverse()) {
        if (parentsBefore.includes(parent)) continue;
        if ((await unitProperty(parent, 'SliceOf')) === '')
          await runProcess(['systemctl', 'stop', '--', parent], '/');
      }
    }
  },
  120_000,
);
