import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import type { WireServiceRequest } from '../src/contract/wire-kit.ts';
import type { WireService } from '../src/contract/wire-service.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { createReleaseFixture } from './project-fixture.ts';

const SERVICE: WireService = {
  id: 'fixture-app.campaigns',
  descriptor: 'dist/wire/campaigns.json',
  endpointPath: '/v1/campaigns',
  socketEnvironment: 'FIXTURE_SOCKET',
};

async function unitOf(
  services: WireServiceRequest[],
  releaseSha?: string,
  prepare?: (fixture: Awaited<ReturnType<typeof createReleaseFixture>>) => Promise<void>,
) {
  const fixture = await createReleaseFixture();
  await prepare?.(fixture);
  const [declared] = fixture.project.processes;
  if (!declared) throw new Error('fixture process missing');
  const project = defineReleaseProject({
    ...fixture.project,
    processes: [
      { ...declared, executable: 'build-output/index.js', outputs: ['build-output'] },
    ],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/usr/bin/bun',
            user: 'fixture',
            group: 'fixture',
            wireServices: services,
            probe: { kind: 'application-state', timeoutMs: 1_000 },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: { app: 'fixture', process: 'api', log: { kind: 'journal' } },
        },
      ],
    },
  });
  const [unit] = createRevisionBoundSystemdUnits({
    issuedPorts: undefined,
    project,
    releaseSha: releaseSha ?? fixture.sha,
  });
  if (!unit) throw new Error('no unit');
  return { unit, fixture };
}

const digest = (value: string, length: number) =>
  createHash('sha256').update(value).digest('hex').slice(0, length);

describe('a managed application serves wire services', () => {
  test('the unit gives a private directory, names the socket, declares after start and withdraws after stop', async () => {
    const { unit, fixture } = await unitOf([SERVICE]);
    const directory = `gw-${digest('fixture-api.service', 12)}`;
    const socket = `/run/${directory}/${digest(SERVICE.id, 8)}.sock`;
    const lines = unit.contents.split('\n');
    expect(lines).toContain(`RuntimeDirectory=${directory}`);
    expect(lines).toContain('RuntimeDirectoryMode=0700');
    expect(lines).toContain(`Environment="FIXTURE_SOCKET=${socket}"`);
    const start = lines.find((line) => line.startsWith('ExecStartPost=+'));
    const bin = hostAppsPlatformPaths({ platform: 'linux' }).binRoot;
    const quoted = (...words: string[]) => words.map((word) => `"${word}"`).join(' ');
    expect(start).toContain(`"${bin}/node-service-declare"`);
    expect(start).toContain(quoted('--service', SERVICE.id));
    expect(start).toContain(
      quoted(
        '--descriptor',
        `${fixture.runtimeRoot}/releases/${fixture.sha}/${SERVICE.descriptor}`,
      ),
    );
    expect(start).toContain(quoted('--socket', socket));
    expect(start).toContain(quoted('--endpoint-path', '/v1/campaigns'));
    expect(start).toContain(quoted('--wait-socket-ms', '30000'));
    expect(lines).toContain(
      `ExecStopPost=-+"${bin}/node-service-withdraw" ${quoted('--service', SERVICE.id, '--socket', socket)}`,
    );
    /* The socket is bounded for a unix path, however long the service name is. */
    expect(socket.length).toBeLessThan(60);
  });

  test('a unit with no service carries none of it, and the services change the digest', async () => {
    const plain = await unitOf([]);
    const served = await unitOf([SERVICE]);
    for (const absent of [
      'RuntimeDirectory',
      'ExecStartPost',
      'ExecStopPost',
      'FIXTURE_SOCKET',
    ])
      expect(plain.unit.contents).not.toContain(absent);
    expect(served.unit.sha256).not.toBe(plain.unit.sha256);
  });

  test('a revision names its own descriptor, so a rollback publishes the earlier revision bytes', async () => {
    const earlier = 'a'.repeat(40);
    const later = 'b'.repeat(40);
    const first = await unitOf([SERVICE], earlier);
    const second = await unitOf([SERVICE], later);
    const descriptorOf = (contents: string, sha: string) =>
      contents.includes(`/releases/${sha}/${SERVICE.descriptor}`);
    expect(descriptorOf(first.unit.contents, earlier)).toBe(true);
    expect(descriptorOf(first.unit.contents, later)).toBe(false);
    expect(descriptorOf(second.unit.contents, later)).toBe(true);
    expect(descriptorOf(second.unit.contents, earlier)).toBe(false);
    expect(first.unit.sha256).not.toBe(second.unit.sha256);
  });
});

describe('a managed unit serves the service its kit names', () => {
  test('the installed kit names the service, the variable, the path and the descriptor the unit declares', async () => {
    const { unit, fixture } = await unitOf(
      [{ kit: 'fixture-kit', projectId: 'fixture-app' }],
      undefined,
      async (fixture) => {
        const kit = path.join(
          fixture.runtimeRoot,
          'releases',
          fixture.sha,
          'node_modules',
          'fixture-kit',
        );
        await mkdir(kit, { recursive: true });
        await writeFile(
          path.join(kit, 'package.json'),
          JSON.stringify({
            name: 'fixture-kit',
            version: '1.0.0',
            bin: { 'fixture-kit': './describe.js' },
            stitchdevkit: {
              wireService: {
                serviceSuffix: 'campaigns',
                endpointPath: '/v1/campaigns',
                socketEnvironment: 'FIXTURE_SOCKET',
                descriptor: { bin: 'fixture-kit', args: ['{projectId}', '{out}'] },
              },
            },
          }),
        );
      },
    );
    const spelled = await unitOf([
      { ...SERVICE, descriptor: 'build-output/.wire/fixture-app.campaigns.json' },
    ]);
    expect(unit.contents).toContain(
      `"--descriptor" "${fixture.runtimeRoot}/releases/${fixture.sha}/build-output/.wire/fixture-app.campaigns.json"`,
    );
    const lines = (contents: string) =>
      contents
        .split('\n')
        .filter((line) => /FIXTURE_SOCKET|node-service-|RuntimeDirectory/.test(line));
    expect(
      lines(unit.contents).map((line) =>
        line.replaceAll(fixture.runtimeRoot, '<root>').replaceAll(fixture.sha, '<sha>'),
      ),
    ).toEqual(
      lines(spelled.unit.contents).map((line) =>
        line
          .replaceAll(spelled.fixture.runtimeRoot, '<root>')
          .replaceAll(spelled.fixture.sha, '<sha>'),
      ),
    );
  });

  test('a unit whose release has not installed the kit is not written', async () => {
    await expect(
      unitOf([{ kit: 'fixture-kit', projectId: 'fixture-app' }]),
    ).rejects.toThrow(
      'wire-kit-not-installed: fixture-kit is not installed for . of the release',
    );
  });
});

describe('a managed release declares its wire services', () => {
  const declaration = (wireServices: unknown, extra: Record<string, unknown> = {}) =>
    ManagedApplicationReleaseDeclarationSchema.safeParse({
      id: 'fixture-app',
      entrypoint: 'dist/server.js',
      inputs: ['src/**'],
      outputs: ['dist'],
      scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      runtime: {
        mode: 'systemd',
        environmentFile: '/etc/fixture.env',
        unit: 'fixture-app.service',
        launcher: '/usr/bin/bun',
        user: 'fixture',
        group: 'fixture',
        probe: { kind: 'application-state', timeoutMs: 1_000 },
        wireServices,
      },
      ...extra,
    });
  const good = {
    id: 'fixture-app.campaigns',
    descriptor: 'dist/wire/campaigns.json',
    endpointPath: '/v1/campaigns',
    socketEnvironment: 'FIXTURE_SOCKET',
  };
  const messages = (result: ReturnType<typeof declaration>) =>
    result.success ? [] : result.error.issues.map((issue) => issue.message);

  test('a declared service with a descriptor among the outputs is accepted', () => {
    expect(declaration([good]).success).toBe(true);
    expect(declaration([]).success).toBe(true);
  });

  test('a duplicate, a descriptor outside the outputs, an unknown role and a clashing variable are refused by name', () => {
    expect(messages(declaration([good, good]))).toEqual(
      expect.arrayContaining([
        expect.stringContaining('declared twice'),
        expect.stringContaining('name FIXTURE_SOCKET'),
      ]),
    );
    expect(
      messages(declaration([{ ...good, descriptor: 'config/campaigns.json' }])),
    ).toEqual([expect.stringContaining('must belong to a declared output')]);
    expect(messages(declaration([{ ...good, role: 'worker' }]))).toEqual([
      expect.stringContaining('names the role worker'),
    ]);
  });

  test('a kit is asked for once, by a role the application runs', () => {
    expect(declaration([{ kit: 'fixture-kit' }]).success).toBe(true);
    expect(
      messages(declaration([{ kit: 'fixture-kit' }, { kit: 'fixture-kit' }])),
    ).toEqual([expect.stringContaining('the service of fixture-kit is declared twice')]);
    expect(messages(declaration([{ kit: 'fixture-kit', role: 'worker' }]))).toEqual([
      expect.stringContaining('the service of fixture-kit names the role worker'),
    ]);
    expect(declaration([{ kit: 'Fixture Kit' }]).success).toBe(false);
  });

  test('a name or a variable that cannot be one is not a field', () => {
    expect(declaration([{ ...good, id: 'Fixture App' }]).success).toBe(false);
    expect(declaration([{ ...good, socketEnvironment: 'lower' }]).success).toBe(false);
    expect(declaration([{ ...good, descriptor: '../escape.json' }]).success).toBe(false);
    expect(declaration([{ ...good, socketPath: '/run/x.sock' }]).success).toBe(false);
  });
});
