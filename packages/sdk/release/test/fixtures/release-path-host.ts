import { expect } from 'bun:test';
import { chmod, mkdir, readlink, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { commit, git } from '../../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode, writeFileExactMode } from '../../../src/index.ts';
import { systemdBindingEnvironmentFile } from '../../src/adapters/systemd-host-driver.ts';
import {
  asAccount,
  copyNotifyHelper,
  FOREIGN_ACCOUNT,
  SECOND_FOREIGN_ACCOUNT,
  unitProperty,
} from './real-systemd-release.ts';
import {
  healthUrl,
  RELEASE_PATH_ACCOUNT,
  RELEASE_PATH_ROLE,
  type ReleaseRunConfig,
  unitOf,
} from './real-systemd-release-run.ts';

/**
 * A deployment whose role runs under the host's real systemd as an account without root, and the
 * commands that release it: the developer's repository, the operator's environment, and each
 * release command run by the engine in a process of its own under the file creation mask a shell
 * hands it. Nothing of the runtime root is made here: it is the engine's.
 */

const roots = temporaryRoots();
const RUNNER = path.join(import.meta.dir, 'real-systemd-release-run.ts');

export const HealthSchema = z.strictObject({
  greeting: z.string(),
  release: z.string(),
  uid: z.number(),
  code: z.string(),
  write: z.string(),
  read: z.string(),
  environmentFile: z.string(),
  bindingFile: z.string(),
  listBindings: z.string(),
});

/** The role's program: it answers what it could do with its code, its state and the secrets. */
export function program(
  greeting: string,
  environmentFile: string,
  bindingFile: string,
): string {
  return `import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { notifySystemdReady } from './sdk/release/src/runtime/systemd-notify.ts';
const greeting = ${JSON.stringify(greeting)};
const state = 'dist/cache/${RELEASE_PATH_ROLE}';
function attempt(action) {
  try {
    action();
    return 'ok';
  } catch (error) {
    return error && error.code ? error.code : String(error);
  }
}
console.log('serving ' + greeting);
Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.PROBE_PORT),
  fetch() {
    const write = attempt(() => writeFileSync(state + '/written', greeting));
    return Response.json({
      greeting,
      release: path.basename(process.cwd()),
      uid: process.getuid(),
      code: attempt(() => readFileSync(new URL(import.meta.url))),
      write,
      read: attempt(() => {
        if (readFileSync(state + '/written', 'utf8') !== greeting) throw new Error('other bytes');
      }),
      environmentFile: attempt(() => readFileSync(${JSON.stringify(environmentFile)})),
      bindingFile: attempt(() => readFileSync(${JSON.stringify(bindingFile)})),
      listBindings: attempt(() => readdirSync(${JSON.stringify(path.dirname(bindingFile))})),
    });
  },
});
/* Serving now: a unit that waits for the message counts the role started from here. */
console.log('notify ' + (await notifySystemdReady()).status);
`;
}

/** A port nothing listens on now; the role binds it once the release starts it. */
export function freePort(): number {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(),
  });
  const port = server.port;
  server.stop(true);
  if (port === undefined) throw new Error('no port was issued');
  return port;
}

export interface ReleasePathHost {
  root: string;
  publisherRoot: string;
  config: Pick<
    ReleaseRunConfig,
    | 'probe'
    | 'runtimeRoot'
    | 'repositoryRoot'
    | 'environmentFile'
    | 'nodeProfileFile'
    | 'nodeStateRoot'
    | 'port'
    | 'preset'
    | 'nodeManagedLauncher'
  >;
}

/**
 * The developer's repository and the operator's environment file; nothing of the runtime root.
 * The environment holds a secret and the port, with the mode an operator gives a secret.
 */
export async function releasePathHost(
  options: { preset?: boolean; nodeManagedLauncher?: boolean } = {},
): Promise<ReleasePathHost> {
  const root = await roots.under('/run', 'devkit-probe-release-');
  /* The host's directory above the runtime root, as `/srv` is: searchable by every account. */
  await chmod(root, 0o755);
  const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
  const runtimeRoot = path.join(root, 'app');
  const environmentFile = path.join(root, 'operator/app.env');
  const port = freePort();
  await mkdirExactMode(path.dirname(environmentFile), { mode: 0o700, recursive: true });
  await writeFileExactMode(
    environmentFile,
    `PROBE_PORT=${port}\nPROBE_SECRET=not-for-the-unit\n`,
    { mode: 0o600 },
  );
  const upstream = path.join(root, 'upstream.git');
  const repositoryRoot = path.join(root, 'repository.git');
  const publisherRoot = path.join(root, 'publisher');
  await git(root, 'init', '--bare', '--initial-branch=main', upstream);
  await git(root, 'clone', upstream, publisherRoot);
  await mkdir(path.join(publisherRoot, 'src'), { recursive: true });
  await mkdir(path.join(publisherRoot, 'scripts'), { recursive: true });
  /* The package's handshake helper, which the program imports: the release carries it. */
  await copyNotifyHelper(path.join(publisherRoot, 'src/sdk'));
  await writeFile(
    path.join(publisherRoot, 'package.json'),
    `${JSON.stringify({
      name: probe,
      private: true,
      type: 'module',
      packageManager: `bun@${Bun.version}`,
      workspaces: ['packages/*'],
      /* What a managed application's declaration runs: its install, its check and its build. */
      scripts: {
        'install:boundaries': 'bun install --frozen-lockfile',
        check: 'bun -e 0',
        build: 'bun scripts/build.ts',
      },
    })}\n`,
  );
  /*
   * A real lockfile, so the installer the managed preset runs accepts it. Bun deletes a lockfile
   * with nothing in it, so the repository holds one workspace package and nothing from a registry.
   */
  await mkdir(path.join(publisherRoot, 'packages/probe-lib'), { recursive: true });
  await writeFile(
    path.join(publisherRoot, 'packages/probe-lib/package.json'),
    `${JSON.stringify({ name: 'probe-lib', version: '0.0.0', private: true })}\n`,
  );
  const locked = await runProcess(['bun', 'install', '--no-progress'], publisherRoot, {
    timeoutMs: 120_000,
  });
  if (locked.exitCode !== 0) throw new Error(`bun install failed: ${locked.stderr}`);
  await writeFile(
    path.join(publisherRoot, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: `owner/${probe}` },
      domain: {
        placement: {
          ports: { notApplicable: 'the probe reads its port from its environment' },
          routes: { notApplicable: 'the probe serves no route' },
        },
      },
    })}\n`,
  );
  /* The consumer's build: it makes `dist` and copies the program, as a build does, with no modes. */
  await writeFile(
    path.join(publisherRoot, 'scripts/build.ts'),
    [
      "import { cp } from 'node:fs/promises';",
      "await cp('src', 'dist', { recursive: true });",
    ].join('\n'),
  );
  await writeFile(path.join(publisherRoot, '.gitignore'), '.env\ndist\nnode_modules\n');
  let nodeStateRoot = path.join(root, 'node-state');
  if (options.nodeManagedLauncher) {
    /*
     * A confined systemd unit runs with PrivateTmp=true (hiding /tmp and /var/tmp) while
     * /run is mounted noexec on Linux, so node-installed Bun binaries live under an
     * executable scratch directory outside PrivateTmp (mirroring /var/lib/stitchdevkit/apps).
     */
    const executableParent = await roots.under('/var/cache', 'devkit-probe-runtimes-');
    await chmod(executableParent, 0o755);
    nodeStateRoot = path.join(executableParent, 'node-state');
  }
  const host: ReleasePathHost = {
    root,
    publisherRoot,
    config: {
      probe,
      runtimeRoot,
      repositoryRoot,
      environmentFile,
      nodeProfileFile: path.join(root, 'node-profile.json'),
      nodeStateRoot,
      port,
      ...(options.preset ? { preset: true } : {}),
      ...(options.nodeManagedLauncher ? { nodeManagedLauncher: true } : {}),
    },
  };
  await commitProgram(host, 'first');
  await git(publisherRoot, 'push', '-u', 'origin', 'main');
  await git(root, 'clone', '--bare', upstream, repositoryRoot);
  await writeFile(
    host.config.nodeProfileFile,
    JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'probe-node',
      environment: 'test',
      stateRoot: host.config.nodeStateRoot,
    }),
  );
  if (options.preset)
    /*
     * A managed application's install and build declare resource limits, which a node enforces
     * only under a build policy of its own; it sits beside the node profile.
     */
    await writeFile(
      path.join(path.dirname(host.config.nodeProfileFile), 'build-resources.json'),
      `${JSON.stringify({
        memoryMb: 1024,
        servingMemoryMb: 512,
        cpuPercent: 200,
        tasksMax: 256,
        waitSeconds: 60,
        runSeconds: 600,
        defaultClass: 'small',
        classes: { small: { memoryMb: 1024, cpuPercent: 200, tasksMax: 256, slots: 1 } },
      })}\n`,
    );
  return host;
}

export async function commitProgram(
  host: ReleasePathHost,
  greeting: string,
): Promise<string> {
  await writeFile(
    path.join(host.publisherRoot, `src/${RELEASE_PATH_ROLE}.js`),
    program(
      greeting,
      host.config.environmentFile,
      systemdBindingEnvironmentFile(
        path.join(host.config.runtimeRoot, 'state'),
        RELEASE_PATH_ROLE,
      ),
    ),
  );
  await git(host.publisherRoot, 'add', '.');
  await commit(host.publisherRoot, greeting);
  return await git(host.publisherRoot, 'rev-parse', 'HEAD');
}

/** Publishes the next commit to the node's repository, the way a push reaches it. */
export async function publish(host: ReleasePathHost, greeting: string): Promise<string> {
  const sha = await commitProgram(host, greeting);
  await git(host.publisherRoot, 'push', 'origin', 'main');
  await git(host.config.repositoryRoot, 'fetch', 'origin', 'main:main');
  return sha;
}

/**
 * One release command in a process of its own, started under `mask` by a shell that sets it and
 * then replaces itself with the engine: the test runner's own mask is never touched.
 */
export async function release(
  host: ReleasePathHost,
  mask: string,
  command: ReleaseRunConfig['command'],
  sha: string,
  options: Pick<
    ReleaseRunConfig,
    'expectedCurrent' | 'user' | 'group' | 'artifact' | 'builderRoot'
  > & {
    /** Another runner of the same commands: one that releases with another DevKit. */
    runner?: string;
    /** Explicit Bun executable used to run the release engine process. */
    bunExecutable?: string;
  } = {},
): Promise<void> {
  const { runner = RUNNER, bunExecutable = process.execPath, ...rest } = options;
  const config: ReleaseRunConfig = { ...host.config, command, sha, ...rest };
  const file = path.join(
    host.root,
    `${command}-${sha.slice(0, 12)}-${crypto.randomUUID().slice(0, 8)}.json`,
  );
  await writeFile(file, JSON.stringify(config));
  const outcome = await runProcess(
    [
      '/bin/sh',
      '-c',
      'umask "$1" && shift && exec "$@"',
      'sh',
      mask,
      bunExecutable,
      runner,
      file,
    ],
    host.root,
    { timeoutMs: 600_000, maxOutputBytes: 16 * 1024 * 1024 },
  );
  if (outcome.exitCode !== 0)
    throw new Error(
      `${command} ${sha.slice(0, 12)} under umask ${mask} exited ${outcome.exitCode}\n${outcome.stdout}\n${outcome.stderr}\n${await modesAbove(path.join(host.config.runtimeRoot, 'releases', sha, 'dist', `${RELEASE_PATH_ROLE}.js`))}`,
    );
}

/** The mode of every directory a unit passes on its way to `target`, for a refusal to name. */
export async function modesAbove(target: string): Promise<string> {
  const lines: string[] = [];
  for (let at = target; ; at = path.dirname(at)) {
    const mode = await stat(at).then(
      (entry) => (entry.mode & 0o777).toString(8).padStart(4, '0'),
      (error: NodeJS.ErrnoException) => error.code ?? String(error),
    );
    lines.unshift(`${mode} ${at}`);
    if (at === path.dirname(at)) return lines.join('\n');
  }
}

export async function health(
  host: ReleasePathHost,
): Promise<z.infer<typeof HealthSchema>> {
  const response = await fetch(healthUrl(host.config.port));
  expect(response.status).toBe(200);
  return HealthSchema.parse(await response.json());
}

/**
 * Nobody but the unit's account and root enters the deployment: two other accounts cannot list
 * the runtime root or the releases, read a file of the release, or reach the state.
 */
export function expectDeploymentClosed(runtimeRoot: string, sha: string): void {
  const code = path.join(runtimeRoot, 'releases', sha, 'dist', `${RELEASE_PATH_ROLE}.js`);
  for (const account of [FOREIGN_ACCOUNT, SECOND_FOREIGN_ACCOUNT])
    expect({
      account: account.user,
      listRoot: asAccount(account, ['ls', '--', runtimeRoot]),
      listReleases: asAccount(account, ['ls', '--', path.join(runtimeRoot, 'releases')]),
      readCode: asAccount(account, ['cat', '--', code]),
      reachState: asAccount(account, [
        'stat',
        '--',
        path.join(runtimeRoot, 'state/runtime'),
      ]),
    }).toEqual({
      account: account.user,
      listRoot: 'EACCES',
      listReleases: 'EACCES',
      readCode: 'EACCES',
      reachState: 'EACCES',
    });
}

/** What a release leaves serving: the role as `nobody`, its code and state its own, secrets not. */
export async function expectServing(
  host: ReleasePathHost,
  sha: string,
  greeting: string,
) {
  const runtimeRoot = host.config.runtimeRoot;
  expect(await readlink(path.join(runtimeRoot, 'current'))).toBe(
    path.join('releases', sha),
  );
  expect(await unitProperty(unitOf(host.config.probe), 'User')).toBe(
    RELEASE_PATH_ACCOUNT.user,
  );
  expect(await health(host)).toEqual({
    greeting,
    release: sha,
    uid: RELEASE_PATH_ACCOUNT.uid,
    code: 'ok',
    write: 'ok',
    read: 'ok',
    environmentFile: 'EACCES',
    bindingFile: 'EACCES',
    listBindings: 'EACCES',
  });
  expectDeploymentClosed(runtimeRoot, sha);
  /* The secrets keep the modes of secrets, and nobody may list the directory of the binding. */
  expect((await stat(host.config.environmentFile)).mode & 0o777).toBe(0o600);
  const binding = systemdBindingEnvironmentFile(
    path.join(runtimeRoot, 'state'),
    RELEASE_PATH_ROLE,
  );
  expect((await stat(binding)).mode & 0o777).toBe(0o600);
  expect((await stat(path.dirname(binding))).mode & 0o007).toBe(0);
}
