import { expect, test } from 'bun:test';
import { copyFile, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { SystemdSupervisorDriver } from '../src/adapters/systemd-host-driver.ts';
import { observeMainProcessRuntime } from '../src/adapters/systemd-host-observe.ts';
import { observeAll } from '../src/adapters/systemd-observation.ts';
import { MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH } from '../src/contract/environment.ts';
import { bunApiRole } from '../src/managed-application/role-presets.ts';
import { createRuntimeGeneration } from '../src/runtime/generation.ts';
import {
  decodeExecStartArgv,
  encodeArgv,
} from '../src/supervisor/systemd-unit-values.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();

/** A release whose one unit runs `dist/index.js` under an interpreter declared by a link. */
async function linkedRelease() {
  const root = await tempRoot('unit-process-');
  const sha = 'a'.repeat(40);
  const releaseRoot = path.join(root, 'releases', sha);
  await mkdir(path.join(releaseRoot, 'dist'), { recursive: true });
  await writeFile(path.join(releaseRoot, 'dist/index.js'), '');
  const installed = path.join(root, 'runtime/bun');
  await mkdir(path.dirname(installed), { recursive: true });
  await copyFile(process.execPath, installed);
  const linked = path.join(root, 'home/.bun/bin/bun');
  await mkdir(path.dirname(linked), { recursive: true });
  await symlink(installed, linked);
  const other = path.join(root, 'runtime/other-bun');
  await copyFile(process.execPath, other);
  const managed = boundManagedApplicationRelease({
    application: {
      id: 'linked',
      entrypoint: 'dist/index.js',
      inputs: ['src/**'],
      outputs: ['dist'],
      scripts: { check: 'check', test: 'test' },
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      roles: [
        bunApiRole({ id: 'api', entrypoint: 'dist/index.js', unit: 'linked.service' }),
      ],
      runtime: {
        runtimeRoot: root,
        environmentFile: '/etc/linked.env',
        unit: 'linked.service',
        launcher: linked,
        user: 'svc',
        group: 'svc',
        probe: { kind: 'http', url: 'http://127.0.0.1:3300/health', timeoutMs: 5_000 },
      },
    },
    project: {
      branch: 'main',
      sshHost: 'prod.example.invalid',
      githubWorkflow: 'deploy.yml',
      repositoryRoot: path.join(root, 'repo.git'),
      stateDirectories: ['logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    },
  });
  const proc = managed.project.processes[0];
  if (!proc) throw new Error('expected the api process');
  const context = {
    project: managed.project,
    sha,
    releaseRoot,
    currentLink: path.join(root, 'current'),
    stateRoot: path.join(root, 'state'),
  };
  const generation = createRuntimeGeneration(context, proc.name);
  const launch = [
    linked,
    ...(generation.boot.interpreterArgs ?? []),
    generation.boot.executable,
    ...generation.boot.args,
  ];
  const driver = (observed: {
    executable: string;
    argv: readonly string[];
    definitionArgv?: readonly string[];
  }): SystemdSupervisorDriver => ({
    async observe(unit) {
      return {
        unit,
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        state: 'active',
        pid: 9999,
        restartCount: 0,
        startedAt: 1000,
        ...(observed.definitionArgv ? { definitionArgv: observed.definitionArgv } : {}),
        runtime: {
          executable: observed.executable,
          argv: observed.argv,
          cwd: generation.boot.cwd,
          environment: {
            DEVKIT_RELEASE_SHA: sha,
            DEVKIT_RELEASE_ROOT: releaseRoot,
            DEVKIT_RELEASE_PROCESS: proc.name,
            DEVKIT_RELEASE_GENERATION: generation.digest,
            DEVKIT_RELEASE_STATE_ROOT: path.join(root, 'state'),
            DEVKIT_RELEASE_IDENTITY_FILE: path.join(
              releaseRoot,
              MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
            ),
          },
        },
      };
    },
    async installUnit() {
      return { unit: 'linked.service', previousContents: null, wasEnabled: false };
    },
    async commitUnits() {},
    async restoreUnit() {},
    async writeBinding() {},
    async start() {},
    async restart() {},
    async stop() {},
  });
  const observe = async (observed: Parameters<typeof driver>[0]) => {
    const result = await observeAll(
      context,
      { [proc.name]: { unit: 'linked.service' } },
      driver(observed),
    );
    return {
      mismatches: result.definitionMismatches[proc.name],
      executable: result.snapshots[proc.name]?.executable,
    };
  };
  return {
    observe,
    launch,
    linked,
    resolved: await realpath(installed),
    other,
    releaseRoot,
    entrypoint: generation.boot.executable,
  };
}

/*
 * A declaration names its interpreter by a link (`~/.bun/bin/bun` into the installed runtime), and the
 * kernel names the file the process runs with every link resolved. Read literally, the unit this
 * release wrote was reported as running outside its release, and the first systemd release of such
 * an application was refused at activation.
 */
test('a unit whose declared interpreter is a link reads as the unit this release wrote', async () => {
  const release = await linkedRelease();
  const own = await release.observe({
    executable: release.resolved,
    argv: release.launch,
  });
  expect(own.mismatches).toEqual([]);
  /* What the binding check reads: the release's own entrypoint, inside the release. */
  expect(own.executable).toBe(release.entrypoint);
  expect(release.entrypoint.startsWith(`${release.releaseRoot}/`)).toBeTrue();

  /* Negative control: another file is not the declared interpreter, whatever its bytes. */
  const foreign = await release.observe({
    executable: release.other,
    argv: release.launch,
  });
  expect(foreign.mismatches).toContain('executable');
  expect(foreign.executable).toBe(release.other);
});

/*
 * `next start` under node writes `next-server (v16.5.1)` over its arguments, so `/proc/<pid>/cmdline`
 * no longer names the release; a release that had activated was refused at verify as running
 * `/usr/bin/node` outside its binding, and its automatic rollback could not complete. The arguments
 * systemd executed are the installed unit's `ExecStart`.
 */
test('a process that wrote its title over its arguments is judged by the line systemd executed', async () => {
  const release = await linkedRelease();
  const unit = `[Service]\nExecStart=${release.launch.map(encodeArgv).join(' ')}\n`;
  const definitionArgv = decodeExecStartArgv(unit) ?? [];
  expect(definitionArgv).toEqual(release.launch);
  const titled = { executable: release.resolved, argv: ['next-server (v16.5.1)'] };

  const own = await release.observe({ ...titled, definitionArgv });
  expect(own.mismatches).toEqual([]);
  expect(own.executable).toBe(release.entrypoint);

  /* Negative controls: without the line, with a line that runs another script, or with another image. */
  expect((await release.observe(titled)).mismatches).toContain('executable');
  const elsewhere = definitionArgv.map((word) =>
    word === release.entrypoint ? '/srv/elsewhere/index.js' : word,
  );
  expect(
    (await release.observe({ ...titled, definitionArgv: elsewhere })).mismatches,
  ).toEqual(['executable', 'arguments']);
  const foreign = await release.observe({
    ...titled,
    executable: release.other,
    definitionArgv,
  });
  expect(foreign.mismatches).toContain('executable');
  expect(foreign.executable).toBe(release.other);
});

/* What the observer reads of such a process on this host: its title alone, and node as its image. */
testRequiring(needs.node())(
  'node that sets its title leaves only the title in its arguments',
  async () => {
    const node = await realpath(Bun.which('node') ?? '');
    const child = spawnUnderTest(
      [
        node,
        '-e',
        "process.title = 'next-server (v16.5.1)'; setInterval(() => {}, 1 << 30)",
      ],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
    );
    try {
      await until(
        async () =>
          (await observeMainProcessRuntime(child.pid))?.argv[0] ===
          'next-server (v16.5.1)',
      );
      const observed = await observeMainProcessRuntime(child.pid);
      expect(observed?.argv).toEqual(['next-server (v16.5.1)']);
      expect(observed?.executable).toBe(node);
    } finally {
      await stopProcessGroup(child);
    }
  },
);

test('an ExecStart line reads back as the words this encoder wrote, and only as those', () => {
  const words = ['/usr/bin/node', 'a "quoted" word', 'back\\slash', '$HOME', '100%', ''];
  expect(decodeExecStartArgv(`ExecStart=${words.map(encodeArgv).join(' ')}`)).toEqual(
    words,
  );
  expect(decodeExecStartArgv('[Service]\nUser=svc\n')).toBeNull();
  expect(decodeExecStartArgv('ExecStart="/a"\nExecStart="/b"')).toBeNull();
  expect(decodeExecStartArgv('ExecStart=/usr/bin/node server.js')).toBeNull();
  expect(decodeExecStartArgv('ExecStart="/usr/bin/node" "$HOME"')).toBeNull();
});
