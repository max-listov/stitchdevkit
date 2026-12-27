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
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import {
  type DevStandDeclaration,
  type DevStandDeclarationInput,
  defineDevStand,
} from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { upDevStand } from '../src/dev-stand/lifecycle.ts';
import {
  graphDevStand,
  portsDevStand,
  readyDevStand,
} from '../src/dev-stand/overview.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { sliceCgroupPath } from '../src/run/envelope.ts';
import { PROBE_ACCOUNT, unitProperty } from './fixtures/real-systemd-release.ts';
import { freePort } from './fixtures/release-path-host.ts';

/*
 * The conditions a DEV stand's roles wait on, on the host's real systemd: a job that runs to its
 * end before the roles that need it, a role that waits for its provider's readiness and one that
 * waits only for its start, a job that fails and stops the stand with what it printed, and a
 * change to one role of a running stand. Units, slice and repository carry `devkit-probe-`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

const STAYS_UP = 'setInterval(() => {}, 1 << 30);\n';
/* How long the api role runs before it listens: the window a `started` waiter does not wait. */
const LISTENS_AFTER_MS = 2_000;

interface ConditionStand {
  repo: string;
  port: number;
  declaration: (web: Record<string, string>) => DevStandDeclaration;
  driver: ReturnType<typeof createDefaultDevStandHostDriver>;
  unitOf(role: string): string;
  slice: string;
}

async function conditionStand(input: { migrateExit: number }): Promise<ConditionStand> {
  const repo = await roots.shortRoot('devkit-probe-cond-');
  await chmod(repo, 0o755);
  const stateRoot = await roots.shortRoot('devkit-probe-state-');
  await chmod(stateRoot, 0o755);
  const port = freePort();
  const programs: Record<string, string> = {
    'migrate.js': `console.log('migration ${input.migrateExit === 0 ? 'applied' : 'broke'}');\nprocess.exit(${input.migrateExit});\n`,
    'api.js': `await new Promise((resolve) => setTimeout(resolve, ${LISTENS_AFTER_MS}));\nBun.serve({ port: ${port}, hostname: '127.0.0.1', fetch: () => new Response('ok') });\n`,
    'web.js': STAYS_UP,
    'watcher.js': STAYS_UP,
  };
  for (const [file, source] of Object.entries(programs))
    await writeFileExactMode(path.join(repo, file), source, { mode: 0o644 });
  const id = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
  const keep = (reason: string): { mode: 'keep'; reason: string } => ({
    mode: 'keep',
    reason,
  });
  const roles = (web: Record<string, string>): DevStandDeclarationInput['roles'] => [
    {
      id: 'migrate',
      command: { executable: 'bun', args: ['migrate.js'] },
      job: { timeoutMs: 30_000 },
      memoryPause: keep('probe migrate'),
    },
    {
      id: 'api',
      command: { executable: 'bun', args: ['api.js'] },
      dependsOn: ['migrate'],
      readiness: { kind: 'http', url: `http://127.0.0.1:${port}/`, timeoutMs: 30_000 },
      memoryPause: keep('probe api'),
    },
    {
      id: 'web',
      command: { executable: 'bun', args: ['web.js'] },
      dependsOn: [{ role: 'api', condition: 'healthy' }],
      environment: web,
      memoryPause: keep('probe web'),
    },
    {
      id: 'watcher',
      command: { executable: 'bun', args: ['watcher.js'] },
      dependsOn: [{ role: 'api', condition: 'started' }],
      memoryPause: keep('probe watcher'),
    },
  ];
  return {
    repo,
    port,
    slice: `${id}.slice`,
    declaration: (web) => defineDevStand({ id, slice: `${id}.slice`, roles: roles(web) }),
    driver: createDefaultDevStandHostDriver({
      systemdUnitDir: '/etc/systemd/system',
      policyDir: await roots('dev-stand-cond-policy-'),
      stateRoot,
    }),
    unitOf: (role) => `${id}-${role}-dev.service`,
  };
}

const ROLES = ['migrate', 'api', 'web', 'watcher'];

async function withStand(
  input: { migrateExit: number },
  body: (
    stand: ConditionStand,
    up: (web: Record<string, string>) => Promise<unknown>,
  ) => Promise<void>,
): Promise<void> {
  const stand = await conditionStand(input);
  const units = [...ROLES.map((role) => stand.unitOf(role)), stand.slice];
  const parentsBefore: string[] = [];
  for (const parent of sliceCgroupPath(stand.slice).split('/').slice(0, -1))
    if ((await unitProperty(parent, 'ActiveState')) === 'active')
      parentsBefore.push(parent);
  const bunPath = await realpath(process.execPath);
  await adoptProbeUnits(units);
  try {
    await body(stand, (web) =>
      upDevStand({
        declaration: stand.declaration(web),
        repoRoot: stand.repo,
        driver: stand.driver,
        user: PROBE_ACCOUNT.user,
        group: PROBE_ACCOUNT.group,
        bunPath,
      }),
    );
  } finally {
    await removeDevStand({
      declaration: stand.declaration({}),
      repoRoot: stand.repo,
      driver: stand.driver,
    });
    await removeProbeUnits(units);
    for (const parent of sliceCgroupPath(stand.slice).split('/').slice(0, -1).reverse()) {
      if (parentsBefore.includes(parent)) continue;
      if ((await unitProperty(parent, 'SliceOf')) === '')
        await runProcess(['systemctl', 'stop', '--', parent], '/');
    }
  }
}

const monotonicUs = async (unit: string, property: string) =>
  Number(await unitProperty(unit, `${property}Monotonic`));

nativeTest(
  'a stand comes up by its conditions, answers ready, ports and graph, and a change restarts only the role it touched',
  async () => {
    await withStand({ migrateExit: 0 }, async (stand, up) => {
      const first = await up({ PORT_NOTE: 'one' });
      expect(first).toMatchObject({ completedJobs: ['migrate'] });
      expect(await unitProperty(stand.unitOf('migrate'), 'SubState')).toBe('exited');

      const migrateDone = await monotonicUs(
        stand.unitOf('migrate'),
        'ActiveEnterTimestamp',
      );
      const apiBegan = await monotonicUs(stand.unitOf('api'), 'InactiveExitTimestamp');
      const webBegan = await monotonicUs(stand.unitOf('web'), 'InactiveExitTimestamp');
      const watcherBegan = await monotonicUs(
        stand.unitOf('watcher'),
        'InactiveExitTimestamp',
      );
      /* api starts after the job ended; web waits for api to listen, watcher only for it to start. */
      expect(apiBegan).toBeGreaterThanOrEqual(migrateDone);
      expect(webBegan - apiBegan).toBeGreaterThanOrEqual(LISTENS_AFTER_MS * 1_000);
      expect(watcherBegan - apiBegan).toBeLessThan(LISTENS_AFTER_MS * 1_000);

      const declaration = stand.declaration({ PORT_NOTE: 'one' });
      const ready = await readyDevStand({
        declaration,
        driver: stand.driver,
        waitMs: 10_000,
      });
      expect(ready.ready).toBe(true);
      const ports = await portsDevStand({ declaration, driver: stand.driver });
      expect(ports.roles.find((role) => role.id === 'api')?.ports).toEqual([stand.port]);
      expect(ports.roles.find((role) => role.id === 'web')?.ports).toEqual([]);
      const graph = await graphDevStand({ declaration, driver: stand.driver });
      expect(graph.criticalChain.slice(0, 2)).toEqual(['migrate', 'api']);

      const invocation = async (role: string) =>
        await unitProperty(stand.unitOf(role), 'InvocationID');
      const before = Object.fromEntries(
        await Promise.all(ROLES.map(async (role) => [role, await invocation(role)])),
      );
      const second = await up({ PORT_NOTE: 'two' });
      expect(second).toMatchObject({ restartedUnits: [stand.unitOf('web')] });
      for (const role of ROLES)
        if (role === 'web') expect(await invocation(role)).not.toBe(before[role]);
        else expect(await invocation(role)).toBe(before[role]);
    });
  },
  240_000,
);

nativeTest(
  'a job that exits non-zero stops the stand coming up with its result and what it printed, and nothing after it starts',
  async () => {
    await withStand({ migrateExit: 3 }, async (stand, up) => {
      let refusal: unknown = null;
      try {
        await up({});
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(Error);
      const message = refusal instanceof Error ? refusal.message : '';
      expect(message).toContain('dev-stand-job-failed');
      expect(message).toContain('result exit-code');
      expect(message).toContain('migration broke');
      for (const role of ['api', 'web', 'watcher'])
        expect(await unitProperty(stand.unitOf(role), 'ActiveState')).toBe('inactive');
    });
  },
  240_000,
);
