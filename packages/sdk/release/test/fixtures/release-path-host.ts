import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  readFile,
  readlink,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { timedFixture } from '../../../../../test/fixtures/fixture-timing.ts';
import { commit, git } from '../../../../../test/fixtures/git.ts';
import { preparedTreeDigest } from '../../../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode, writeFileExactMode } from '../../../src/index.ts';
import { systemdBindingEnvironmentFile } from '../../src/adapters/systemd-host-driver.ts';
import { verifyRuntimeProgram } from '../../src/runtime/artifact.ts';
import { publishOnce } from './publish-once.ts';
import {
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
import { owningPackageRoot, sourceDigest } from './source-digest.ts';

/**
 * A deployment whose role runs under the host's real systemd as an account without root, and the
 * commands that release it: the developer's repository, the operator's environment, and each
 * release command run by the engine in a process of its own under the file creation mask a shell
 * hands it. Nothing of the runtime root is made here: it is the engine's.
 */

const roots = temporaryRoots();
const RUNNER = path.join(import.meta.dir, 'real-systemd-release-run.ts');
const RUNNER_ENTRY = 'runner/runner.js';
const RUNNER_BUILD_TIMEOUT_MS = 120_000;
const RUNNER_HOLD_LIMIT_MS = RUNNER_BUILD_TIMEOUT_MS + 60_000;
const RUNNER_FIXTURE_FILES: readonly string[] = [
  'real-systemd-release-run.ts',
  'real-systemd-managed-project.ts',
  'bound-release-project.ts',
];

const TEMPLATE_PACKAGE_NAME = 'devkit-probe-template';
const TEMPLATE_BUILD_TIMEOUT_MS = 120_000;
const TEMPLATE_HOLD_LIMIT_MS = TEMPLATE_BUILD_TIMEOUT_MS + 60_000;
const NOTIFY_HELPER_SOURCES: readonly string[] = [
  path.resolve(import.meta.dir, '../../src/runtime/systemd-notify.ts'),
  path.resolve(import.meta.dir, '../../../src/load-on-demand.ts'),
];
const PUBLISHER_BUILD_SCRIPT = [
  "import { cp } from 'node:fs/promises';",
  "await cp('src', 'dist', { recursive: true });",
].join('\n');
const PUBLISHER_GITIGNORE = '.env\ndist\nnode_modules\n';
const PROBE_LIB_MANIFEST = `${JSON.stringify({ name: 'probe-lib', version: '0.0.0', private: true })}\n`;

function publisherManifest(name: string): string {
  return `${JSON.stringify({
    name,
    private: true,
    type: 'module',
    packageManager: `bun@${Bun.version}`,
    workspaces: ['packages/*'],
    /* What a managed application's declaration runs: its install, its check and its build. */
    scripts: {
      'install:boundaries':
        'bun install --frozen-lockfile --prefer-offline --ignore-scripts',
      check: 'true',
      build: 'rm -rf dist && cp -R src dist',
    },
  })}\n`;
}

async function runnerBundleName(sourceRoot: string): Promise<string> {
  const packageRoot = await owningPackageRoot(sourceRoot);
  const tree = packageRoot === null ? null : await preparedTreeDigest(packageRoot);
  const sourceKey =
    tree !== null && packageRoot !== null
      ? ['prepared-tree', tree, path.relative(packageRoot, sourceRoot)].join('\0')
      : ['source-digest', await sourceDigest(sourceRoot)].join('\0');
  const hash = createHash('sha256');
  hash.update(
    ['v1', sourceKey, sourceRoot, Bun.version, process.platform, process.arch].join('\0'),
  );
  const extraFiles = [
    ...RUNNER_FIXTURE_FILES.map((name) => path.join(import.meta.dir, name)),
    path.resolve(import.meta.dir, '../../../../../test/fixtures/run-process.ts'),
    path.resolve(import.meta.dir, '../../../../../test/fixtures/until.ts'),
  ];
  for (const file of extraFiles) {
    hash.update('\0');
    hash.update(file);
    hash.update('\0');
    hash.update(await readFile(file));
  }
  return `runner-${hash.digest('hex').slice(0, 16)}`;
}

async function buildReleasePathRunner(
  sourceRoot: string,
  scratch: string,
): Promise<void> {
  const packageRoot = await owningPackageRoot(sourceRoot);
  if (packageRoot === null)
    throw new Error(`Release-path runner package root unavailable for ${sourceRoot}`);
  const artifactModule = Bun.resolveSync(
    path.join(sourceRoot, 'runtime/artifact.js'),
    sourceRoot,
  );
  const sourceArtifactCli = Bun.resolveSync(
    path.join(sourceRoot, 'runtime/artifact-cli.js'),
    sourceRoot,
  );
  const sourceLauncherGuardian = Bun.resolveSync(
    path.join(sourceRoot, 'artifact/launcher-guardian.js'),
    sourceRoot,
  );
  const sourceGuardCli = Bun.resolveSync(
    path.join(sourceRoot, 'run/workload/guard-cli.js'),
    sourceRoot,
  );
  const packagingPath = Bun.resolveSync('stitchkit/files/packaging', packageRoot);
  const entrySource = [
    "import { readFile } from 'node:fs/promises';",
    "import path from 'node:path';",
    `import { ReleaseRunConfigSchema, runReleasePathCommand } from ${JSON.stringify(RUNNER)};`,
    'const file = Bun.argv[2];',
    "if (!file) throw new Error('usage: real-systemd-release-run.ts <config.json>');",
    'await runReleasePathCommand(',
    "  ReleaseRunConfigSchema.parse(JSON.parse(await readFile(path.resolve(file), 'utf8'))),",
    '  path.dirname(path.resolve(file)),',
    ');',
    '',
  ].join('\n');
  const buildScript = [
    "import path from 'node:path';",
    `import { buildRuntimeProgram } from ${JSON.stringify(artifactModule)};`,
    'const [scratch, entry, entrySource, packagingPath] = Bun.argv.slice(1);',
    "const virtualEntry = path.join(scratch, '__release-path-runner-entry.ts');",
    'await buildRuntimeProgram({',
    '  entrypoint: virtualEntry,',
    '  files: { [virtualEntry]: entrySource },',
    '  root: scratch,',
    '  entry,',
    '  plugins: [{',
    "    name: 'external-stitchkit-packaging',",
    '    setup(build) {',
    '      build.onResolve({ filter: /^stitchkit\\/files\\/packaging$/ }, () => ({',
    '        path: packagingPath,',
    '        external: true,',
    '      }));',
    '    },',
    '  }],',
    '});',
  ].join('\n');
  await timedFixture('release-path-runner-build', async () => {
    const build = await runProcess(
      ['bun', '-e', buildScript, scratch, RUNNER_ENTRY, entrySource, packagingPath],
      process.cwd(),
      { timeoutMs: RUNNER_BUILD_TIMEOUT_MS },
    );
    if (build.exitCode !== 0)
      throw new Error(`Release-path runner bundle failed: ${build.stderr}`);
    await Promise.all([
      mkdir(path.join(scratch, 'runtime'), { recursive: true }),
      mkdir(path.join(scratch, 'artifact'), { recursive: true }),
      mkdir(path.join(scratch, 'runner/workload'), { recursive: true }),
    ]);
    await Promise.all([
      copyFile(
        path.join(packageRoot, 'package.json'),
        path.join(scratch, 'package.json'),
      ),
      copyFile(
        path.join(sourceRoot, 'artifact/release-launcher.sh'),
        path.join(scratch, 'runner/release-launcher.sh'),
      ),
      copyFile(
        path.join(sourceRoot, 'artifact/release-launcher.sh'),
        path.join(scratch, 'artifact/release-launcher.sh'),
      ),
      writeFile(
        path.join(scratch, 'runner/launcher-guardian.js'),
        `import ${JSON.stringify(sourceLauncherGuardian)};\n`,
      ),
      writeFile(
        path.join(scratch, 'runtime/artifact-cli.js'),
        `import ${JSON.stringify(sourceArtifactCli)};\n`,
      ),
      writeFile(
        path.join(scratch, 'runner/workload/guard-cli.js'),
        `import ${JSON.stringify(sourceGuardCli)};\n`,
      ),
    ]);
    await Promise.all([
      chmod(scratch, 0o755),
      chmod(path.join(scratch, 'runner'), 0o755),
      chmod(path.join(scratch, 'runner/workload'), 0o755),
      chmod(path.join(scratch, 'runtime'), 0o755),
      chmod(path.join(scratch, 'artifact'), 0o755),
      chmod(path.join(scratch, RUNNER_ENTRY), 0o755),
    ]);
  });
}

let runnerBundle: Promise<string> | null = null;

/**
 * The release-path runner bundled once for the whole run and read once per process.
 *
 * Every `release(...)` runs in a subprocess under its own umask; using one pre-bundled runner
 * avoids re-resolving and transpiling the SDK module graph on each command while remaining
 * content-addressed by the release sources, runner fixtures, Bun version and host platform.
 */
export function bundledRealSystemdReleaseRun(): Promise<string> {
  runnerBundle ??= (async () => {
    const sourceRoot = path.dirname(
      Bun.resolveSync('stitchdevkit/release', import.meta.dir),
    );
    const root = path.join(
      os.tmpdir(),
      `devkit-release-path-runner-${process.getuid?.() ?? 'shared'}`,
    );
    const graphRoot = path.join(root, await runnerBundleName(sourceRoot));
    await publishOnce(
      graphRoot,
      (scratch) => buildReleasePathRunner(sourceRoot, scratch),
      RUNNER_HOLD_LIMIT_MS,
    );
    await verifyRuntimeProgram({ root: graphRoot, entry: RUNNER_ENTRY });
    return path.join(graphRoot, RUNNER_ENTRY);
  })().catch((error: unknown) => {
    runnerBundle = null;
    throw error;
  });
  return runnerBundle;
}

async function publisherTemplateName(): Promise<string> {
  const hash = createHash('sha256');
  hash.update(
    [
      'v1',
      Bun.version,
      publisherManifest(TEMPLATE_PACKAGE_NAME),
      PROBE_LIB_MANIFEST,
      PUBLISHER_BUILD_SCRIPT,
      PUBLISHER_GITIGNORE,
    ].join('\0'),
  );
  for (const file of NOTIFY_HELPER_SOURCES) {
    hash.update('\0');
    hash.update(await readFile(file));
  }
  return `template-${hash.digest('hex').slice(0, 16)}`;
}

async function buildPublisherTemplate(scratch: string): Promise<void> {
  await timedFixture('release-path-template-build', async () => {
    await Promise.all([
      mkdir(path.join(scratch, 'src'), { recursive: true }),
      mkdir(path.join(scratch, 'scripts'), { recursive: true }),
      mkdir(path.join(scratch, 'packages/probe-lib'), { recursive: true }),
    ]);
    await Promise.all([
      /* The package's handshake helper, which the program imports: the release carries it. */
      copyNotifyHelper(path.join(scratch, 'src/sdk')),
      writeFile(
        path.join(scratch, 'package.json'),
        publisherManifest(TEMPLATE_PACKAGE_NAME),
      ),
      /*
       * A real lockfile, so the installer the managed preset runs accepts it. Bun deletes a
       * lockfile with nothing in it, so the repository holds one workspace package and nothing
       * from a registry.
       */
      writeFile(
        path.join(scratch, 'packages/probe-lib/package.json'),
        PROBE_LIB_MANIFEST,
      ),
      /* The consumer's build: it makes `dist` and copies the program, as a build does, with no modes. */
      writeFile(path.join(scratch, 'scripts/build.ts'), PUBLISHER_BUILD_SCRIPT),
      writeFile(path.join(scratch, '.gitignore'), PUBLISHER_GITIGNORE),
    ]);
    const locked = await runProcess(['bun', 'install', '--no-progress'], scratch, {
      timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS,
    });
    if (locked.exitCode !== 0) throw new Error(`bun install failed: ${locked.stderr}`);
    await rm(path.join(scratch, 'node_modules'), { recursive: true, force: true });
    await chmod(scratch, 0o755);
  });
}

let templateDirectory: Promise<string> | null = null;

export function publisherTemplate(): Promise<string> {
  templateDirectory ??= (async () => {
    const root = path.join(
      os.tmpdir(),
      `devkit-release-path-template-${process.getuid?.() ?? 'shared'}`,
    );
    const target = path.join(root, await publisherTemplateName());
    await publishOnce(target, buildPublisherTemplate, TEMPLATE_HOLD_LIMIT_MS);
    return target;
  })().catch((error: unknown) => {
    templateDirectory = null;
    throw error;
  });
  return templateDirectory;
}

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
  const upstream = path.join(root, 'upstream.git');
  const repositoryRoot = path.join(root, 'repository.git');
  const publisherRoot = path.join(root, 'publisher');
  const [template, , , nodeStateRoot] = await Promise.all([
    publisherTemplate(),
    mkdirExactMode(path.dirname(environmentFile), { mode: 0o700, recursive: true }).then(
      () =>
        writeFileExactMode(
          environmentFile,
          `PROBE_PORT=${port}\nPROBE_SECRET=not-for-the-unit\n`,
          { mode: 0o600 },
        ),
    ),
    git(root, 'init', '--bare', '--initial-branch=main', upstream).then(() =>
      git(root, 'clone', upstream, publisherRoot),
    ),
    options.nodeManagedLauncher
      ? /*
         * A confined systemd unit runs with PrivateTmp=true (hiding /tmp and /var/tmp) while
         * /run is mounted noexec on Linux, so node-installed Bun binaries live under an
         * executable scratch directory outside PrivateTmp (mirroring /var/lib/stitchdevkit/apps).
         */
        roots.under('/var/cache', 'devkit-probe-runtimes-').then(async (parent) => {
          await chmod(parent, 0o755);
          return path.join(parent, 'node-state');
        })
      : Promise.resolve(path.join(root, 'node-state')),
  ]);
  await cp(template, publisherRoot, { recursive: true });
  const templateLock = await readFile(path.join(template, 'bun.lock'), 'utf8');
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
  await Promise.all([
    writeFile(path.join(publisherRoot, 'package.json'), publisherManifest(probe)),
    writeFile(
      path.join(publisherRoot, 'bun.lock'),
      templateLock.replaceAll(
        JSON.stringify(TEMPLATE_PACKAGE_NAME),
        JSON.stringify(probe),
      ),
    ),
    writeFile(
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
    ),
    writeFile(
      host.config.nodeProfileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'probe-node',
        environment: 'test',
        stateRoot: host.config.nodeStateRoot,
      }),
    ),
    ...(options.preset
      ? [
          /*
           * A managed application's install and build declare resource limits, which a node
           * enforces only under a build policy of its own; it sits beside the node profile.
           */
          writeFile(
            path.join(path.dirname(host.config.nodeProfileFile), 'build-resources.json'),
            `${JSON.stringify({
              memoryMb: 1024,
              servingMemoryMb: 512,
              cpuPercent: 200,
              tasksMax: 256,
              waitSeconds: 60,
              runSeconds: 600,
              defaultClass: 'small',
              classes: {
                small: { memoryMb: 512, cpuPercent: 100, tasksMax: 128, slots: 2 },
              },
            })}\n`,
          ),
        ]
      : []),
  ]);
  await commitProgram(host, 'first');
  await git(publisherRoot, 'push', '-u', 'origin', 'main');
  await git(root, 'clone', '--bare', upstream, repositoryRoot);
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
  const { runner: explicitRunner, bunExecutable = process.execPath, ...rest } = options;
  const runner = explicitRunner ?? (await bundledRealSystemdReleaseRun());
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

const DEPLOYMENT_CLOSED_CHECK_SCRIPT = [
  'check() {',
  '  label="$1"',
  '  shift',
  '  err=$("$@" 2>&1 >/dev/null)',
  '  rc=$?',
  '  if [ "$rc" -eq 0 ]; then',
  '    printf "%s\\tok\\n" "$label"',
  '  else',
  '    case "$err" in',
  '      *"Permission denied"*) printf "%s\\tEACCES\\n" "$label" ;;',
  '      *)',
  '        if [ -n "$err" ]; then',
  '          printf "%s\\t%s\\n" "$label" "$(printf "%s" "$err" | tr "\\n\\t" "  ")"',
  '        else',
  '          printf "%s\\texit %s\\n" "$label" "$rc"',
  '        fi',
  '        ;;',
  '    esac',
  '  fi',
  '}',
  'check listRoot ls -- "$1"',
  'check listReleases ls -- "$2"',
  'check readCode cat -- "$3"',
  'check reachState stat -- "$4"',
].join('\n');

async function checkDeploymentClosedAs(
  account: { readonly user: string; readonly uid: number; readonly gid: number },
  runtimeRoot: string,
  code: string,
) {
  const outcome = await runProcess(
    [
      'setpriv',
      `--reuid=${account.uid}`,
      `--regid=${account.gid}`,
      '--clear-groups',
      '--',
      '/bin/sh',
      '-c',
      DEPLOYMENT_CLOSED_CHECK_SCRIPT,
      'sh',
      runtimeRoot,
      path.join(runtimeRoot, 'releases'),
      code,
      path.join(runtimeRoot, 'state/runtime'),
    ],
    '/',
  );
  if (outcome.exitCode !== 0)
    throw new Error(
      `deployment closed check as ${account.user} exited ${outcome.exitCode}: ${outcome.stderr}`,
    );
  const results = new Map<string, string>();
  for (const line of outcome.stdout.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab !== -1) results.set(line.slice(0, tab), line.slice(tab + 1));
  }
  return {
    account: account.user,
    listRoot: results.get('listRoot'),
    listReleases: results.get('listReleases'),
    readCode: results.get('readCode'),
    reachState: results.get('reachState'),
  };
}

/**
 * Nobody but the unit's account and root enters the deployment: two other accounts cannot list
 * the runtime root or the releases, read a file of the release, or reach the state.
 */
export async function expectDeploymentClosed(
  runtimeRoot: string,
  sha: string,
): Promise<void> {
  const code = path.join(runtimeRoot, 'releases', sha, 'dist', `${RELEASE_PATH_ROLE}.js`);
  const checks = await Promise.all(
    [FOREIGN_ACCOUNT, SECOND_FOREIGN_ACCOUNT].map(async (account) => ({
      account: account.user,
      observed: await checkDeploymentClosedAs(account, runtimeRoot, code),
    })),
  );
  for (const { account, observed } of checks)
    expect(observed).toEqual({
      account,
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
  const binding = systemdBindingEnvironmentFile(
    path.join(runtimeRoot, 'state'),
    RELEASE_PATH_ROLE,
  );
  const [current, unitUser, observedHealth, , envStat, bindingStat, bindingDirStat] =
    await Promise.all([
      readlink(path.join(runtimeRoot, 'current')),
      unitProperty(unitOf(host.config.probe), 'User'),
      health(host),
      expectDeploymentClosed(runtimeRoot, sha),
      stat(host.config.environmentFile),
      stat(binding),
      stat(path.dirname(binding)),
    ]);
  expect(current).toBe(path.join('releases', sha));
  expect(unitUser).toBe(RELEASE_PATH_ACCOUNT.user);
  expect(observedHealth).toEqual({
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
  /* The secrets keep the modes of secrets, and nobody may list the directory of the binding. */
  expect(envStat.mode & 0o777).toBe(0o600);
  expect(bindingStat.mode & 0o777).toBe(0o600);
  expect(bindingDirStat.mode & 0o007).toBe(0);
}
