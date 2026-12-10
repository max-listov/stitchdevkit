import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import { readWireKit, resolveProcessWireServices } from '../src/contract/wire-kit.ts';
import {
  WireKitManifestSchema,
  type WireServiceRequest,
} from '../src/contract/wire-service-contract.ts';
import {
  createEngineOwnedReleasePaths,
  isEngineOwnedReleaseStatusLine,
} from '../src/engine/owned-release-paths.ts';
import {
  wireKitDescriptorPaths,
  writeWireKitDescriptors,
} from '../src/engine/wire-kit-descriptors.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

const MANIFEST = {
  serviceSuffix: 'campaigns',
  endpointPath: '/wire',
  socketEnvironment: 'KIT_SOCKET',
  descriptor: {
    bin: 'fixture-kit',
    args: ['descriptor', '{projectId}', '--out', '{out}'],
  },
};

/* The kit's own command: it writes the descriptor of `<project>.campaigns`, or what a test asks for. */
const KIT_BIN = `
const [, , verb, project, flag, out] = process.argv;
if (verb !== 'descriptor' || flag !== '--out') process.exit(64);
if (process.env.KIT_FAIL) { console.error('kit refused'); process.exit(3); }
require('node:fs').writeFileSync(out, JSON.stringify({
  service: process.env.KIT_SERVICE ?? project + '.campaigns',
  revision: '4',
  maxInflight: 1,
  operations: [{ id: 'status', path: '/status', effect: 'read', response: { kind: 'unary' },
    limits: { requestBytes: 1024, responseBytes: 1024, timeoutMs: 1000 } }],
}));
`;

async function installKit(
  root: string,
  manifest: unknown = MANIFEST,
  /* `null`: the kit declares no manifest at all. */
  pkg: Record<string, unknown> = {},
) {
  const kit = path.join(root, 'node_modules', 'fixture-kit');
  await mkdir(path.join(kit, 'bin'), { recursive: true });
  await writeFile(path.join(kit, 'bin', 'kit.js'), KIT_BIN);
  await writeFile(
    path.join(kit, 'package.json'),
    JSON.stringify({
      name: 'fixture-kit',
      version: '4.1.0',
      bin: { 'fixture-kit': './bin/kit.js' },
      ...(manifest === null ? {} : { stitchdevkit: { wireService: manifest } }),
      ...pkg,
    }),
  );
}

const PROCESS = {
  name: 'fixture-api',
  cwd: 'packages/api',
  executable: 'packages/api/dist/index.js',
  outputs: ['packages/api/dist'],
};

async function releaseRoot() {
  const root = await tempRoot('kit-release-');
  await mkdir(path.join(root, PROCESS.executable, '..'), { recursive: true });
  return root;
}

describe('a kit names the service it serves', () => {
  test('a kit installed for the package or hoisted to the release answers the same service', async () => {
    for (const where of ['packages/api', '.']) {
      const root = await releaseRoot();
      await installKit(path.join(root, where));
      const [service] = resolveProcessWireServices(
        { releaseRoot: root },
        { ...PROCESS, wireServices: [{ kit: 'fixture-kit', projectId: 'acme' }] },
      );
      expect(service).toEqual({
        id: 'acme.campaigns',
        descriptor: 'packages/api/dist/.wire/acme.campaigns.json',
        endpointPath: '/wire',
        socketEnvironment: 'KIT_SOCKET',
      });
    }
  });

  test('a kit is never looked for above the release it runs from', async () => {
    const outer = await tempRoot('kit-outer-');
    await installKit(outer);
    const root = path.join(outer, 'release');
    await mkdir(path.join(root, PROCESS.executable, '..'), { recursive: true });
    expect(() => readWireKit('fixture-kit', path.join(root, PROCESS.cwd), root)).toThrow(
      'wire-kit-not-installed: fixture-kit is not installed for packages/api of the release',
    );
  });

  test('a manifest the node would not take is refused with the kit and its version', async () => {
    const cases: Array<[unknown, Record<string, unknown>, string]> = [
      [
        null,
        {},
        'wire-kit-manifest-absent: fixture-kit@4.1.0 declares no stitchdevkit.wireService',
      ],
      [
        { ...MANIFEST, endpointPath: '/' },
        {},
        'wire-kit-manifest-invalid: fixture-kit@4.1.0: endpointPath',
      ],
      [
        { ...MANIFEST, endpointPath: '/a//b' },
        {},
        'wire-kit-manifest-invalid: fixture-kit@4.1.0: endpointPath',
      ],
      [
        {
          ...MANIFEST,
          descriptor: { bin: 'fixture-kit', args: ['descriptor', '{projectId}'] },
        },
        {},
        'descriptor args name {projectId} and {out} once each',
      ],
      [
        { ...MANIFEST, serviceSuffix: 'Campaigns' },
        {},
        'wire-kit-manifest-invalid: fixture-kit@4.1.0: serviceSuffix',
      ],
      [
        MANIFEST,
        { bin: { other: './bin/kit.js' } },
        'wire-kit-bin-absent: fixture-kit@4.1.0 has no bin fixture-kit',
      ],
      [MANIFEST, { bin: { 'fixture-kit': '../escape.js' } }, 'wire-kit-bin-absent'],
      [MANIFEST, { name: 'another-kit' }, 'wire-kit-name-differs'],
    ];
    for (const [manifest, pkg, refusal] of cases) {
      const root = await releaseRoot();
      await installKit(root, manifest, pkg);
      expect(() =>
        resolveProcessWireServices(
          { releaseRoot: root },
          { ...PROCESS, wireServices: [{ kit: 'fixture-kit', projectId: 'acme' }] },
        ),
      ).toThrow(refusal);
    }
    expect(WireKitManifestSchema.safeParse(MANIFEST).success).toBe(true);
  });

  test('a kit service needs its project and an output directory that holds the process', async () => {
    const root = await releaseRoot();
    await installKit(root);
    expect(() =>
      resolveProcessWireServices(
        { releaseRoot: root },
        { ...PROCESS, wireServices: [{ kit: 'fixture-kit' }] },
      ),
    ).toThrow('wire-kit-project-unnamed: fixture-kit of fixture-api');
    expect(() =>
      resolveProcessWireServices(
        { releaseRoot: root },
        {
          ...PROCESS,
          outputs: [PROCESS.executable],
          wireServices: [{ kit: 'fixture-kit', projectId: 'acme' }],
        },
      ),
    ).toThrow('wire-kit-descriptor-home-absent: fixture-api has no output directory');
  });
});

async function fixtureProject(
  services: WireServiceRequest[],
  extra: { portEnv?: string[] } = {},
) {
  const fixture = await createReleaseFixture();
  const [base] = fixture.project.processes;
  if (!base) throw new Error('fixture process missing');
  return boundReleaseProject({
    ...fixture.project,
    processSupervisor: {
      ...fixture.project.processSupervisor,
      runtimeBindings: undefined,
    },
    processes: [
      {
        ...base,
        ...PROCESS,
        wireServices: services,
        ...extra,
      },
    ],
  });
}

async function build(
  project: Awaited<ReturnType<typeof fixtureProject>>,
  root: string,
  options: {
    built?: boolean;
    env?: Record<string, string>;
    /** The release a process keeps running its output from. */
    carriedFrom?: string;
  } = {},
) {
  await writeWireKitDescriptors({
    project,
    releaseRoot: root,
    built: () => options.built ?? true,
    carriedFrom: (process, output) =>
      process === PROCESS.name && output === 'packages/api/dist'
        ? options.carriedFrom
        : undefined,
    run: async ({ command, args, cwd }) => {
      await requireProcess([command, ...args], cwd, {
        environmentWith: options.env ?? {},
      });
    },
  });
}

describe('the build writes the descriptor of a kit service', () => {
  test('a declared kit becomes the project service, and its descriptor is in the built output', async () => {
    const project = await fixtureProject([{ kit: 'fixture-kit' }]);
    expect(project.processes[0]?.wireServices).toEqual([
      { kit: 'fixture-kit', projectId: project.id },
    ]);
    const root = await releaseRoot();
    await installKit(path.join(root, PROCESS.cwd));
    await build(project, root);
    const id = `${project.id}.campaigns`;
    const written = JSON.parse(
      await readFile(path.join(root, `packages/api/dist/.wire/${id}.json`), 'utf8'),
    );
    expect(written.service).toBe(id);
    expect(written.revision).toBe('4');
  });

  test('the descriptor the build wrote is the engine own file, not drift of the candidate', async () => {
    const project = await fixtureProject([{ kit: 'fixture-kit' }]);
    const root = await releaseRoot();
    await installKit(path.join(root, PROCESS.cwd));
    await build(project, root);
    const owned = createEngineOwnedReleasePaths(
      [],
      [],
      [],
      wireKitDescriptorPaths(project, root),
    );
    const line = `?? packages/api/dist/.wire/${project.id}.campaigns.json`;
    expect(isEngineOwnedReleaseStatusLine(line, owned)).toBeTrue();
    expect(
      isEngineOwnedReleaseStatusLine(line, createEngineOwnedReleasePaths()),
    ).toBeFalse();
    expect(
      isEngineOwnedReleaseStatusLine('?? packages/api/dist/.wire/foreign.json', owned),
    ).toBeFalse();
    expect(wireKitDescriptorPaths(project, await releaseRoot())).toEqual([]);
  });

  test('a carried-over output without the descriptor, a failing kit and another service stop the build', async () => {
    const project = await fixtureProject([{ kit: 'fixture-kit' }]);
    const root = await releaseRoot();
    await installKit(root);
    await expect(build(project, root, { built: false })).rejects.toThrow(
      `wire-service-descriptor-refused: ${project.id}.campaigns at packages/api/dist/.wire/${project.id}.campaigns.json: wire-service-descriptor-absent`,
    );
    await expect(build(project, root, { env: { KIT_FAIL: '1' } })).rejects.toThrow(
      `wire-kit-descriptor-failed: ${project.id}.campaigns`,
    );
    await expect(
      build(project, root, { env: { KIT_SERVICE: 'other.campaigns' } }),
    ).rejects.toThrow(
      `wire-service-descriptor-service-differs: packages/api/dist/.wire/${project.id}.campaigns.json describes other.campaigns`,
    );
  });

  test('a process that keeps running the output of an earlier release has its descriptor read there', async () => {
    const project = await fixtureProject([{ kit: 'fixture-kit' }]);
    const serving = await releaseRoot();
    await installKit(serving);
    await build(project, serving);
    const descriptor = `packages/api/dist/.wire/${project.id}.campaigns.json`;
    /* The candidate of a release that skips the process: the kit is installed, the output was never built. */
    const candidate = await tempRoot('kit-candidate-');
    await installKit(candidate);
    await build(project, candidate, { built: false, carriedFrom: serving });
    expect(await Bun.file(path.join(candidate, descriptor)).exists()).toBeFalse();

    const bare = await releaseRoot();
    await expect(
      build(project, candidate, { built: false, carriedFrom: bare }),
    ).rejects.toThrow(
      `wire-service-descriptor-refused: ${project.id}.campaigns at ${descriptor}: wire-service-descriptor-absent`,
    );
    await rm(path.join(serving, descriptor));
    await writeFile(
      path.join(serving, descriptor),
      await readFile(path.join(candidate, 'node_modules/fixture-kit/package.json')),
    );
    await expect(
      build(project, candidate, { built: false, carriedFrom: serving }),
    ).rejects.toThrow('wire-service-descriptor-invalid');
  });

  test('a kit socket variable the process already owns is refused as at definition', async () => {
    const project = await fixtureProject([{ kit: 'fixture-kit' }], {
      portEnv: ['KIT_SOCKET'],
    });
    const root = await releaseRoot();
    await installKit(root);
    await expect(build(project, root)).rejects.toThrow(
      'wire-service-refused: processes.0.wireServices.0.socketEnvironment: wire socket environment KIT_SOCKET collides with another binding',
    );
  });

  test('the same kit asked twice is refused at definition', async () => {
    await expect(
      fixtureProject([{ kit: 'fixture-kit' }, { kit: 'fixture-kit' }]),
    ).rejects.toThrow('the service of fixture-kit is declared twice');
  });

  test('two roles of a managed unit asking for one kit name one service twice', async () => {
    const fixture = await createReleaseFixture();
    const [base] = fixture.project.processes;
    if (!base) throw new Error('fixture process missing');
    const boot = {
      launcher: '/usr/bin/bun',
      user: 'fixture',
      group: 'fixture',
      wireServices: [{ kit: 'fixture-kit', projectId: 'acme' }],
      probe: { kind: 'application-state', timeoutMs: 1_000 } satisfies ManagedBootProbe,
    };
    const project = boundReleaseProject({
      ...fixture.project,
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      processes: [
        { ...base, ...PROCESS },
        { ...base, ...PROCESS, name: 'fixture-worker' },
      ],
      processSupervisor: createSystemdSupervisor({
        processes: {
          'fixture-api': { unit: 'fixture-api.service', boot },
          'fixture-worker': { unit: 'fixture-worker.service', boot },
        },
      }),
    });
    const root = await releaseRoot();
    await installKit(root);
    await expect(build(project, root)).rejects.toThrow(
      'wire service acme.campaigns has more than one process owner',
    );
  });
});
