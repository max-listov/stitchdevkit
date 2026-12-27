import { describe, expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { formatStatusText } from '../src/dev-stand/bin-format.ts';
import {
  type DevStandDeclarationInput,
  defineDevStand,
} from '../src/dev-stand/contract.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { statusDevStand } from '../src/dev-stand/observe.ts';
import { parseDevStandOwnership } from '../src/dev-stand/ownership-section.ts';
import { applyDevStand } from '../src/dev-stand/reconcile.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import {
  createMockHost,
  defaultSnapshot,
  expectRefusalCode,
} from './fixtures/dev-stand-launcher-host.ts';

const API = {
  id: 'api',
  cwd: 'apps/api',
  command: { executable: 'bun', args: ['--watch', 'src/server.ts'] },
  memoryPause: { mode: 'keep', reason: 'API dev watcher' },
} satisfies DevStandDeclarationInput['roles'][number];
const SWEEP = {
  id: 'sweep',
  cwd: 'apps/api',
  command: { executable: 'bun', args: ['run', 'sweep'] },
  memoryPause: { mode: 'keep', reason: 'a run a few seconds long' },
  schedule: {
    schedule: { calendar: '*-*-* 03:00:00', catchUp: true },
    timeoutMs: 120_000,
  },
} satisfies DevStandDeclarationInput['roles'][number];

const stand = (roles: DevStandDeclarationInput['roles']) =>
  defineDevStand({ id: 'demo-app', roles });

describe('a scheduled role of a DEV stand', () => {
  test('its service is one run and its timer is the unit installed, both owned by the stand', () => {
    const plan = renderDevStandPlan({
      declaration: stand([API, SWEEP]),
      repoRoot: '/srv/repo',
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { api: '/usr/bin/bun', sweep: '/usr/bin/bun' },
    });
    const sweep = plan.units.find((unit) => unit.roleId === 'sweep');
    expect(sweep?.unit).toBe('demo-app-sweep-dev.service');
    expect(sweep?.contents).toContain('Type=oneshot\nTimeoutStartSec=120000ms\n');
    expect(sweep?.contents).not.toContain('Restart=');
    expect(sweep?.contents).not.toContain('[Install]');
    expect(sweep?.timer?.unit).toBe('demo-app-sweep-dev.timer');
    expect(sweep?.timer?.contents).toContain(
      '[Timer]\nOnCalendar=*-*-* 03:00:00\nPersistent=true\nAccuracySec=1s\nUnit=demo-app-sweep-dev.service\n\n[Install]\nWantedBy=timers.target\n',
    );
    expect(parseDevStandOwnership(sweep?.timer?.contents ?? '')).toMatchObject({
      id: 'demo-app',
      role: 'sweep',
      root: '/srv/repo',
    });
    const api = plan.units.find((unit) => unit.roleId === 'api');
    expect(api?.timer).toBeNull();
    expect(api?.contents).toContain('Restart=on-failure\n');
    expect(api?.contents).toContain('[Install]\nWantedBy=multi-user.target\n');
  });

  test('what only a process that keeps running has is refused by name, and so is a pause', async () => {
    const refusal = await expectRefusalCode(
      () =>
        stand([
          { ...API, dependsOn: ['sweep'] },
          {
            ...SWEEP,
            restart: 'on-failure',
            readiness: { kind: 'http', url: 'http://127.0.0.1:3001/health' },
            memoryPause: { mode: 'pausable', reason: 'would run once more on return' },
          },
        ]),
      'dev-stand-declaration-invalid',
    );
    expect(refusal.message).toContain(
      'role "sweep" is scheduled and declares readiness: a run listens on nothing',
    );
    expect(refusal.message).toContain(
      'role "sweep" is scheduled and declares restart: a run that fails waits for the next instant of its schedule',
    );
    expect(refusal.message).toContain(
      'role "sweep" is scheduled and is pausable: a pause stops its service and the return starts it, which is one run more; declare memoryPause.mode \'keep\'',
    );
    expect(refusal.message).toContain(
      'role "api" depends on the scheduled role "sweep", which has no process to start before it',
    );
  });

  test('apply writes and enables the timer, up arms it, down stops it and a run, remove takes both away', async () => {
    const host = await createMockHost();
    const declaration = stand([API, SWEEP]);
    const applied = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(applied.units.map((unit) => unit.unit)).toEqual([
      'demo-app-api-dev.service',
      'demo-app-sweep-dev.service',
      'demo-app-sweep-dev.timer',
    ]);
    expect(applied.staleUnits).toEqual([]);
    expect(host.systemctlCalls.map((call) => call.args)).toContainEqual([
      'enable',
      '--',
      'demo-app-api-dev.service',
      'demo-app-sweep-dev.timer',
    ]);
    expect(
      await readFile(path.join(host.unitDir, 'demo-app-sweep-dev.timer'), 'utf8'),
    ).toContain('Unit=demo-app-sweep-dev.service');

    const up = await upDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(up.applied).toBeNull();
    expect(up.startedWaves).toEqual([
      ['demo-app-api-dev.service', 'demo-app-sweep-dev.timer'],
    ]);
    expect(up.readyRoles).toEqual(['api']);
    const started = host.systemctlCalls
      .filter((call) => call.args[0] === 'start')
      .flatMap((call) => call.args.slice(call.args.indexOf('--') + 1));
    expect(started).not.toContain('demo-app-sweep-dev.service');

    /* A run going when the stand goes down: the timer stops first, then the run. */
    host.snapshots.set(
      'demo-app-sweep-dev.service',
      defaultSnapshot('demo-app-sweep-dev.service', {
        loadState: 'loaded',
        activeState: 'activating',
        subState: 'start',
      }),
    );
    const down = await downDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['sweep'],
      driver: host.driver,
    });
    expect(down.stoppedWaves).toEqual([
      ['demo-app-sweep-dev.timer', 'demo-app-sweep-dev.service'],
    ]);

    const removed = await removeDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: host.driver,
    });
    expect(removed.removedUnits).toEqual([
      'demo-app-api-dev.service',
      'demo-app-sweep-dev.timer',
      'demo-app-sweep-dev.service',
    ]);
    expect(host.systemctlCalls.map((call) => call.args)).toContainEqual([
      'disable',
      '--',
      'demo-app-api-dev.service',
      'demo-app-sweep-dev.timer',
    ]);
    expect(
      await Bun.file(path.join(host.unitDir, 'demo-app-sweep-dev.timer')).exists(),
    ).toBe(false);
  });

  test('status reads the timer: armed, stopped and missing are three lines, none of them the idle run', async () => {
    const host = await createMockHost();
    const declaration = stand([API, SWEEP]);
    const scope = { declaration, repoRoot: host.repoRoot, driver: host.driver };
    await applyDevStand({ ...scope, user: 'devuser' });
    const sweepLine = async () => {
      const status = await statusDevStand({
        ...scope,
        roles: ['sweep'],
        user: 'devuser',
      });
      expect(status.staleUnits).toEqual([]);
      const [line] = formatStatusText(status).slice(1);
      return { line, timer: status.roles[0]?.timer, status };
    };

    await upDevStand({ ...scope, user: 'devuser' });
    const up = await sweepLine();
    expect(up.timer).toMatchObject({
      unit: 'demo-app-sweep-dev.timer',
      activeState: 'active',
      unitFileState: 'in-sync',
    });
    expect(up.line).toStartWith('  sweep (demo-app-sweep-dev.timer): armed (active/');
    /* systemd not answering about the timer is said as that, not as a stopped timer. */
    const [unanswered] = formatStatusText({
      ...up.status,
      roles: up.status.roles.map((role) =>
        role.timer
          ? {
              ...role,
              timer: {
                ...role.timer,
                loadState: 'unknown',
                activeState: 'unknown',
                subState: 'unknown',
              },
            }
          : role,
      ),
    }).slice(1);
    expect(unanswered).toStartWith(
      '  sweep (demo-app-sweep-dev.timer): timer unknown file=in-sync; run ',
    );

    await downDevStand({ ...scope, roles: ['sweep'] });
    const down = await sweepLine();
    expect(down.line).toStartWith(
      '  sweep (demo-app-sweep-dev.timer): stopped (inactive/dead) file=in-sync; run inactive/dead',
    );

    await rm(path.join(host.unitDir, 'demo-app-sweep-dev.timer'));
    const missing = await sweepLine();
    expect(missing.timer?.unitFileState).toBe('absent');
    expect(missing.line).toStartWith(
      '  sweep (demo-app-sweep-dev.timer): timer missing file=absent; run inactive/dead',
    );

    expect(new Set([up.line, down.line, missing.line]).size).toBe(3);
    for (const line of [up.line, down.line, missing.line])
      expect(line).not.toContain(
        '(demo-app-sweep-dev.service): inactive/dead file=in-sync',
      );
  });

  test('a timer left by a role the stand no longer declares is named stale', async () => {
    const host = await createMockHost();
    await applyDevStand({
      declaration: stand([API, SWEEP]),
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    const applied = await applyDevStand({
      declaration: stand([API]),
      repoRoot: host.repoRoot,
      driver: host.driver,
      user: 'devuser',
    });
    expect(applied.staleUnits.map((unit) => unit.unit)).toEqual([
      'demo-app-sweep-dev.service',
      'demo-app-sweep-dev.timer',
    ]);
  });
});
