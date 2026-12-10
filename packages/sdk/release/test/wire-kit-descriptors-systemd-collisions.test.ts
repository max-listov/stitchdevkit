import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import type { WireServiceRequest } from '../src/contract/wire-service-contract.ts';
import { writeWireKitDescriptors } from '../src/engine/wire-kit-descriptors.ts';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../src/managed-application/application-activation-context.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

function kitBinSource(serviceSuffix: string): string {
  return `
const [, , verb, project, flag, out] = process.argv;
if (verb !== 'descriptor' || flag !== '--out') process.exit(64);
require('node:fs').writeFileSync(out, JSON.stringify({
  service: project + '.${serviceSuffix}',
  revision: '1',
  maxInflight: 1,
  operations: [{
    id: 'status',
    path: '/status',
    effect: 'read',
    response: { kind: 'unary' },
    limits: { requestBytes: 1024, responseBytes: 1024, timeoutMs: 1000 },
  }],
}));
`;
}

async function installKit(
  root: string,
  options: { name?: string; serviceSuffix?: string; socketEnvironment: string },
) {
  const name = options.name ?? 'fixture-kit';
  const serviceSuffix = options.serviceSuffix ?? 'campaigns';
  const kitDir = path.join(root, 'node_modules', name);
  await mkdir(path.join(kitDir, 'bin'), { recursive: true });
  await writeFile(path.join(kitDir, 'bin', 'kit.js'), kitBinSource(serviceSuffix));
  await writeFile(
    path.join(kitDir, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      bin: { [name]: './bin/kit.js' },
      stitchdevkit: {
        wireService: {
          serviceSuffix,
          endpointPath: '/wire',
          socketEnvironment: options.socketEnvironment,
          descriptor: {
            bin: name,
            args: ['descriptor', '{projectId}', '--out', '{out}'],
          },
        },
      },
    }),
  );
}

const PROCESS = {
  name: 'fixture-api',
  cwd: 'packages/api',
  executable: 'packages/api/dist/index.js',
  outputs: ['packages/api/dist'],
};

const BOOT_PROBE: ManagedBootProbe = { kind: 'application-state', timeoutMs: 1_000 };

async function releaseRoot() {
  const root = await tempRoot('wire-kit-systemd-');
  await mkdir(path.join(root, PROCESS.executable, '..'), { recursive: true });
  return root;
}

async function systemdFixtureProject(input: {
  processOverrides?: Record<string, unknown>;
  secondProcess?: {
    name: string;
    wireServices: WireServiceRequest[];
  };
  wireServices?: WireServiceRequest[];
  databaseEnv?: string[];
}) {
  const fixture = await createReleaseFixture();
  const [base] = fixture.project.processes;
  if (!base) throw new Error('fixture process missing');
  const primaryServices: WireServiceRequest[] = input.wireServices ?? [
    { kit: 'fixture-kit', projectId: 'acme' },
  ];
  const processes = [
    { ...base, ...PROCESS, ...input.processOverrides },
    ...(input.secondProcess
      ? [{ ...base, ...PROCESS, name: input.secondProcess.name }]
      : []),
  ];
  const systemdProcesses: Record<
    string,
    {
      unit: string;
      boot: {
        launcher: string;
        user: string;
        group: string;
        wireServices: WireServiceRequest[];
        probe: ManagedBootProbe;
      };
    }
  > = {
    'fixture-api': {
      unit: 'fixture-api.service',
      boot: {
        launcher: '/usr/bin/bun',
        user: 'fixture',
        group: 'fixture',
        wireServices: primaryServices,
        probe: BOOT_PROBE,
      },
    },
  };
  if (input.secondProcess) {
    systemdProcesses[input.secondProcess.name] = {
      unit: `${input.secondProcess.name}.service`,
      boot: {
        launcher: '/usr/bin/bun',
        user: 'fixture',
        group: 'fixture',
        wireServices: input.secondProcess.wireServices,
        probe: BOOT_PROBE,
      },
    };
  }
  return boundReleaseProject({
    ...fixture.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    ...(input.databaseEnv
      ? {
          environmentNames: {
            ...fixture.project.environmentNames,
            database: input.databaseEnv,
          },
        }
      : {}),
    processes,
    processSupervisor: createSystemdSupervisor({ processes: systemdProcesses }),
  });
}

async function runDescriptors(
  project: Awaited<ReturnType<typeof systemdFixtureProject>>,
  root: string,
  env: Record<string, string> = {},
) {
  await writeWireKitDescriptors({
    project,
    releaseRoot: root,
    built: () => true,
    run: async ({ command, args, cwd }) => {
      await requireProcess([command, ...args], cwd, { environmentWith: env });
    },
  });
}

describe('systemd wire kit descriptor validation', () => {
  test('refuses socketEnvironment collisions with portEnv, stateRootEnv, statePathsEnv, environment, database and reserved names', async () => {
    const cases: Array<{
      label: string;
      socketEnvironment: string;
      processOverrides?: Record<string, unknown>;
      databaseEnv?: string[];
    }> = [
      {
        label: 'portEnv',
        socketEnvironment: 'KIT_SOCKET',
        processOverrides: { portEnv: ['KIT_SOCKET'] },
      },
      {
        label: 'stateRootEnv',
        socketEnvironment: 'KIT_SOCKET',
        processOverrides: { stateRootEnv: ['KIT_SOCKET'] },
      },
      {
        label: 'statePathsEnv',
        socketEnvironment: 'KIT_SOCKET',
        processOverrides: { statePathsEnv: { KIT_SOCKET: '/srv/example/state/cache' } },
      },
      {
        label: 'environment',
        socketEnvironment: 'KIT_SOCKET',
        processOverrides: { environment: { KIT_SOCKET: 'static-value' } },
      },
      {
        label: 'DEVKIT_RELEASE_*',
        socketEnvironment: 'DEVKIT_RELEASE_SHA',
      },
      {
        label: 'database',
        socketEnvironment: 'DATABASE_URL',
        databaseEnv: ['DATABASE_URL'],
      },
      {
        label: 'activation context env',
        socketEnvironment: APPLICATION_ACTIVATION_CONTEXT_ENV,
      },
      {
        label: 'PATH',
        socketEnvironment: 'PATH',
      },
    ];

    for (const entry of cases) {
      const root = await releaseRoot();
      await installKit(root, { socketEnvironment: entry.socketEnvironment });
      const project = await systemdFixtureProject({
        processOverrides: entry.processOverrides,
        databaseEnv: entry.databaseEnv,
      });
      await expect(runDescriptors(project, root), entry.label).rejects.toThrow(
        `wire-service-refused: processes.0.wireServices.0.socketEnvironment: wire socket environment ${entry.socketEnvironment} collides with another binding`,
      );
    }
  });

  test('refuses duplicate socketEnvironment across two distinct systemd processes', async () => {
    const root = await releaseRoot();
    await installKit(root, {
      name: 'fixture-kit',
      serviceSuffix: 'campaigns',
      socketEnvironment: 'SHARED_SOCKET',
    });
    await installKit(root, {
      name: 'fixture-kit-two',
      serviceSuffix: 'billing',
      socketEnvironment: 'SHARED_SOCKET',
    });
    const project = await systemdFixtureProject({
      wireServices: [{ kit: 'fixture-kit', projectId: 'acme' }],
      secondProcess: {
        name: 'fixture-worker',
        wireServices: [{ kit: 'fixture-kit-two', projectId: 'acme' }],
      },
    });
    await expect(runDescriptors(project, root)).rejects.toThrow(
      'wire-service-refused: processes.1.wireServices.0.socketEnvironment: wire socket environment SHARED_SOCKET collides with another binding',
    );
  });

  test('refuses a wire descriptor located inside runtimeStatePaths under systemd', async () => {
    const root = await releaseRoot();
    await installKit(root, { socketEnvironment: 'KIT_SOCKET' });
    const project = await systemdFixtureProject({
      processOverrides: { runtimeStatePaths: ['packages/api/dist/.wire'] },
    });
    await expect(runDescriptors(project, root)).rejects.toThrow(
      'wire-service-refused: processes.0.wireServices.0.descriptor: wire descriptor must be an immutable output, outside every runtime state path',
    );
  });

  test('accepts a non-colliding systemd kit socketEnvironment and writes its descriptor', async () => {
    const root = await releaseRoot();
    await installKit(root, { socketEnvironment: 'KIT_SOCKET' });
    const project = await systemdFixtureProject({
      processOverrides: {
        portEnv: ['PORT'],
        stateRootEnv: ['STATE_ROOT'],
        statePathsEnv: { CACHE_DIR: '/srv/example/state/cache' },
        environment: { NODE_ENV: 'production' },
      },
    });
    await runDescriptors(project, root);
    const written = JSON.parse(
      await readFile(
        path.join(root, 'packages/api/dist/.wire/acme.campaigns.json'),
        'utf8',
      ),
    );
    expect(written.service).toBe('acme.campaigns');
  });
});
