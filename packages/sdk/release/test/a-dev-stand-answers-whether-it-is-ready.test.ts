import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import {
  type DevStandDeclarationInput,
  defineDevStand,
} from '../src/dev-stand/contract.ts';
import { readControlGroupListeningPorts } from '../src/dev-stand/listening-ports.ts';
import {
  graphDevStand,
  portsDevStand,
  readyDevStand,
} from '../src/dev-stand/overview.ts';
import { createMockHost, defaultSnapshot } from './fixtures/dev-stand-launcher-host.ts';

const tempRoot = temporaryRoots();

const input: DevStandDeclarationInput = {
  id: 'ov',
  roles: [
    {
      id: 'migrate',
      command: { executable: 'bun', args: ['run', 'migrate'] },
      memoryPause: { mode: 'keep', reason: 'migration' },
      job: {},
    },
    {
      id: 'api',
      command: { executable: 'bun', args: ['run', 'api'] },
      memoryPause: { mode: 'keep', reason: 'api' },
      dependsOn: ['migrate'],
      readiness: { kind: 'http', url: 'http://127.0.0.1:3001/health', timeoutMs: 5_000 },
    },
    {
      id: 'web',
      command: { executable: 'bun', args: ['run', 'web'] },
      memoryPause: { mode: 'keep', reason: 'web' },
      dependsOn: [{ role: 'api', condition: 'started' }],
    },
  ],
};
const declaration = defineDevStand(input);

const unitOf = (id: string) => `ov-${id}-dev.service`;

async function runningHost(input: { apiHealthy: () => boolean }) {
  const host = await createMockHost({
    probeHttp: async () => {
      const ok = input.apiHealthy();
      return { ok, status: ok ? 200 : 503 };
    },
    listeningPorts: async (group) => (group.endsWith(unitOf('api')) ? [3001] : []),
  });
  const timings: Record<string, [number, number]> = {
    migrate: [1_000_000, 3_000_000],
    api: [3_100_000, 7_000_000],
    web: [3_200_000, 4_000_000],
  };
  for (const [id, [exit, enter]] of Object.entries(timings))
    host.snapshots.set(
      unitOf(id),
      defaultSnapshot(unitOf(id), {
        loadState: 'loaded',
        activeState: 'active',
        subState: id === 'migrate' ? 'exited' : 'running',
        result: 'success',
        controlGroup: `/dev-stands.slice/${unitOf(id)}`,
        inactiveExitMonotonicUs: exit,
        activeEnterMonotonicUs: enter,
      }),
    );
  return host;
}

describe('a dev stand answers whether it is ready, where it listens and what held it up', () => {
  test('ready names what holds each role, and with --wait asks again until it is ready', async () => {
    let probes = 0;
    const host = await runningHost({ apiHealthy: () => ++probes > 3 });
    const first = await readyDevStand({ declaration, driver: host.driver });
    expect(first.ready).toBe(false);
    expect(first.roles.find((role) => role.id === 'api')?.waitingOn).toBe(
      'readiness http://127.0.0.1:3001/health answered 503',
    );
    expect(first.roles.find((role) => role.id === 'migrate')?.ready).toBe(true);

    const waited = await readyDevStand({
      declaration,
      driver: host.driver,
      waitMs: 10_000,
    });
    expect(waited.ready).toBe(true);

    await writeFile(
      path.join(host.repoRoot, 'devkit.dev.ts'),
      `export default ${JSON.stringify(input)};\n`,
    );
    const lines: string[] = [];
    const code = await runDevkitDev({
      cwd: host.repoRoot,
      args: ['ready', '--json'],
      driver: host.driver,
      write: (line) => lines.push(line),
      skipDevkitCheck: true,
    });
    expect(code).toBe(0);
    expect(JSON.parse(lines.join('\n')).ready).toBe(true);
  });

  test('a job that failed holds the stand with its result', async () => {
    const host = await runningHost({ apiHealthy: () => true });
    host.snapshots.set(
      unitOf('migrate'),
      defaultSnapshot(unitOf('migrate'), {
        loadState: 'loaded',
        activeState: 'failed',
        subState: 'failed',
        result: 'exit-code',
      }),
    );
    const answer = await readyDevStand({ declaration, driver: host.driver });
    expect(answer.roles.find((role) => role.id === 'migrate')?.waitingOn).toBe(
      'the job has not completed successfully (result exit-code)',
    );
  });

  test('ports reads each role from its control group, and graph gives conditions, order and the critical chain', async () => {
    const host = await runningHost({ apiHealthy: () => true });
    const ports = await portsDevStand({ declaration, driver: host.driver });
    expect(ports.roles.map((role) => [role.id, role.ports])).toEqual([
      ['migrate', []],
      ['api', [3001]],
      ['web', []],
    ]);
    const graph = await graphDevStand({ declaration, driver: host.driver });
    expect(graph.order).toEqual([['migrate'], ['api'], ['web']]);
    expect(graph.roles.find((role) => role.id === 'api')?.dependsOn).toEqual([
      { role: 'migrate', condition: 'completed-successfully' },
    ]);
    expect(graph.roles.find((role) => role.id === 'web')?.dependsOn).toEqual([
      { role: 'api', condition: 'started' },
    ]);
    expect(graph.roles.find((role) => role.id === 'api')).toMatchObject({
      startedAtMs: 2_100,
      activeAtMs: 6_000,
    });
    /* api became active last; it waited on migrate, which waited on nothing. */
    expect(graph.criticalChain).toEqual(['migrate', 'api']);
  });

  test('the ports of a control group are the listening sockets its processes hold', async () => {
    const root = await tempRoot('dev-stand-ports-');
    const group = path.join(root, 'cgroup', 'stand.slice', 'web.service');
    await mkdir(path.join(group, 'child'), { recursive: true });
    await writeFile(path.join(group, 'cgroup.procs'), `${process.pid}\n`);
    await writeFile(path.join(group, 'child', 'cgroup.procs'), '');
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Response('ok'),
    });
    try {
      const own = await readControlGroupListeningPorts('/stand.slice/web.service', {
        cgroupRoot: path.join(root, 'cgroup'),
      });
      expect(own).toContain(Number(server.port));
      const none = await readControlGroupListeningPorts('/stand.slice/gone.service', {
        cgroupRoot: path.join(root, 'cgroup'),
      });
      expect(none).toEqual([]);
      /* A container without `CAP_SYS_PTRACE` lists the process and refuses its descriptors. */
      const hidden = await readControlGroupListeningPorts(
        '/stand.slice/web.service',
        { cgroupRoot: path.join(root, 'cgroup') },
        async () => ({ state: 'refused', code: 'EACCES' }),
      );
      expect(hidden).toBeNull();
    } finally {
      server.stop(true);
    }
  });
});
