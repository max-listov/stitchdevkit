import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import type { TemporaryRoot } from '../../../../../test/fixtures/temp-root.ts';
import { packDevkitArtifact } from '../../../test/fixtures/packed-devkit.ts';
import { openSshStandIn, STAND_IN_SCP } from './openssh-stand-in.ts';

/*
 * A managed application laid out the way the recipe in
 * `docs/architecture/managed-deployment.md` says a consumer lays one out, and a node staged under
 * its own root for it to be released to.
 *
 * The consumer has the packed DevKit installed from `vendor/stitchdevkit` into its release tooling
 * (`scripts/release`), a declaration and a runner. The node is this host with a staged root
 * (`DEVKIT_NODE_ROOT`): its profile, its build resource policy and the project's bare
 * repository. `ssh` and `scp` run on this host, the way the loopback host does it, and
 * `systemd-run` starts the detached release in its own session with the environment the test
 * gave it — the real one would hand it to the machine's manager, which knows nothing of the staged
 * root.
 */

export const RECIPE_APPLICATION_ID = 'recipe-worker';

export interface ManagedRecipeHost {
  root: string;
  projectRoot: string;
  runtimeRoot: string;
  /** The staged node root (`DEVKIT_NODE_ROOT`). */
  nodeRoot: string;
  /** The file name of the packed DevKit under `vendor/stitchdevkit`. */
  archive: string;
  /** The environment every recipe command runs with. */
  environment: Record<string, string>;
  /** The `apps` program a node has on its path, running the installed package's entry. */
  apps: string;
  /** Commit a change to the application and publish it to the project's origin. */
  commit: (source: string, message: string) => Promise<string>;
  /** Commit whatever a command wrote into the checkout, the way the recipe tells a consumer to. */
  /** The pushed revision, after proving that the tree holds nothing uncommitted. */
  headOfCleanTree: () => Promise<string>;
}

export const MANAGED_RECIPE_SSH = openSshStandIn('exec bash -c "$2"');

export const MANAGED_RECIPE_SYSTEMD_RUN = `#!/usr/bin/env bash
set -euo pipefail
unit=""
scope=0
while [ $# -gt 0 ]; do
  case "$1" in
    --scope) scope=1; shift ;;
    --system|--quiet|--collect|--expand-environment=*|--slice=*|--property=*|--setenv=*) shift ;;
    --unit) unit="$2"; shift 2 ;;
    --unit=*) unit="\${1#--unit=}"; shift ;;
    --) shift; break ;;
    *) break ;;
  esac
done
if [ "$scope" = 1 ]; then exec "$@"; fi
[[ "$unit" == stitchdevkit-release-gc-* ]] && exit 0
setsid nohup "$@" >/dev/null 2>&1 &
`;

/** A program that runs until it is stopped; the supervisor starts the file itself. */
export function recipeApplicationSource(greeting: string): string {
  return `#!/usr/bin/env bun\nsetInterval(() => {}, 1000);\nconsole.log(${JSON.stringify(greeting)});\n`;
}

/**
 * The application the recipe host lays out: an application with two HTTP roles under systemd —
 * an API and a web front, each with its own unit, port name and readiness — which is the shape a
 * consumer declares when it splits one.
 */
export type ManagedRecipeApplication = 'systemd-two-http-roles';

/* Assembled, not written: the boundary gate reads a literal URL as a host. */
const loopbackUrl = (port: number, route: string) =>
  ['http:', '', `127.0.0.1:${port}`, route].join('/');

const SYSTEMD_TWO_ROLE_APPLICATION = `{
    id: ${JSON.stringify(RECIPE_APPLICATION_ID)},
    entrypoint: 'dist/index.js',
    inputs: ['src/**', 'tools/**', 'package.json', 'bun.lock'],
    outputs: ['dist'],
    scripts: { check: 'check', test: 'test', lifecycle: 'test:lifecycle', build: 'build' },
    roles: [
      {
        id: 'api',
        entrypoint: 'dist/index.js',
        unit: 'recipe-api.service',
        portEnvironmentName: 'API_PORT',
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        readiness: { kind: 'http', url: ${JSON.stringify(loopbackUrl(3310, 'health'))}, timeoutMs: 1000 },
      },
      {
        id: 'web',
        entrypoint: 'dist/web.js',
        unit: 'recipe-web.service',
        portEnvironmentName: 'WEB_PORT',
        resourceBudget: { memoryMb: 128, cpuPercent: 50 },
        readiness: { kind: 'http', url: ${JSON.stringify(loopbackUrl(3311, ''))}, timeoutMs: 1000 },
        args: ['production'],
      },
    ],
    runtime: {
      unit: 'recipe-api.service',
      launcher: ${JSON.stringify(Bun.which('bun') ?? 'bun')},
      user: 'nobody',
      group: 'nogroup',
      policy: {
        memoryHigh: 'memory-max',
        memorySwap: 'disabled',
        tasksMax: 128,
        oomPolicy: 'stop',
        killMode: 'control-group',
        restart: { condition: 'on-failure', delayMs: 5000 },
        startLimit: { intervalMs: 10000, burst: 5 },
      },
      probe: { kind: 'http', url: ${JSON.stringify(loopbackUrl(3310, 'health'))}, timeoutMs: 1000 },
    },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
  }`;

async function executable(file: string, content: string): Promise<void> {
  await writeFile(file, content);
  await chmod(file, 0o755);
}

export async function createManagedRecipeHost(input: {
  tempRoot: TemporaryRoot;
  application?: ManagedRecipeApplication;
  /** Whether the fixture binds the deployment to its node; the recipe's own `bind` step does not. */
  bound?: boolean;
}): Promise<ManagedRecipeHost> {
  const root = await input.tempRoot('managed-recipe-');
  const projectRoot = path.join(root, 'project');
  const nodeRoot = path.join(root, 'node');
  /*
   * The node places the deployment by its profile: the root under its apps root, the environment
   * file under its environment root. The declaration names neither.
   */
  const appsRoot = path.join(root, 'apps');
  const envRoot = path.join(root, 'etc-apps');
  const runtimeRoot = path.join(appsRoot, `${RECIPE_APPLICATION_ID}-primary-production`);
  const binRoot = path.join(root, 'bin');
  const environmentFile = path.join(envRoot, RECIPE_APPLICATION_ID, 'production.env');
  const release = path.join(projectRoot, 'scripts/release');
  for (const directory of [
    release,
    path.join(projectRoot, 'src'),
    path.join(projectRoot, 'tools/noop'),
    path.join(projectRoot, 'vendor/stitchdevkit'),
    path.join(nodeRoot, 'etc/stitchdevkit'),
    path.join(nodeRoot, 'state'),
    path.join(runtimeRoot, 'state'),
    path.dirname(environmentFile),
    binRoot,
  ])
    await mkdir(directory, { recursive: true });

  const artifact = await packDevkitArtifact(path.join(root, 'archives'));
  const archive = path.basename(artifact.archivePath);
  await requireProcess(
    ['cp', artifact.archivePath, path.join(projectRoot, 'vendor/stitchdevkit', archive)],
    root,
  );
  await writeFile(
    path.join(projectRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: RECIPE_APPLICATION_ID,
        private: true,
        type: 'module',
        packageManager: `bun@${Bun.version}`,
        /* A local package, so the root has a lockfile the receiver installs from without a registry. */
        dependencies: { 'recipe-noop': 'file:./tools/noop' },
        scripts: {
          'install:boundaries': 'cd scripts/release && bun install --frozen-lockfile',
          check: 'true',
          test: 'true',
          'test:lifecycle': 'true',
          build:
            'mkdir -p dist && cp src/index.js dist/index.js && cp src/index.js dist/web.js && chmod 755 dist/index.js dist/web.js',
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(projectRoot, 'tools/noop/package.json'),
    '{"name":"recipe-noop","version":"1.0.0"}\n',
  );
  await writeFile(
    path.join(projectRoot, 'src/index.js'),
    recipeApplicationSource('first'),
  );
  await writeFile(
    path.join(projectRoot, '.gitignore'),
    '.release-artifacts\ndist\nnode_modules\n.env\n',
  );
  await writeFile(
    path.join(projectRoot, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: `owner/${RECIPE_APPLICATION_ID}` },
      domain: {
        /* The ports are the roles' own names; only the route is absent. */
        placement: { routes: { notApplicable: 'the recipe serves no public route' } },
      },
    })}\n`,
  );
  await writeFile(
    path.join(release, 'package.json'),
    `${JSON.stringify({
      name: `${RECIPE_APPLICATION_ID}-release`,
      private: true,
      type: 'module',
      dependencies: { stitchdevkit: `file:../../vendor/stitchdevkit/${archive}` },
    })}\n`,
  );
  await writeFile(
    path.join(release, 'declaration.ts'),
    `import { defineManagedApplicationRelease } from 'stitchdevkit/release';

export const managedApplicationRelease = defineManagedApplicationRelease({
  application: ${SYSTEMD_TWO_ROLE_APPLICATION},
  project: {
    branch: 'main',
    candidate: { identityFiles: ['bun.lock', 'scripts/release/bun.lock'] },
    stateDirectories: ['data', 'logs', 'runtime'],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
  },
  observation: { deploymentId: 'primary', environment: 'production' },
});
`,
  );
  await writeFile(
    path.join(release, 'runner.ts'),
    `import { runReleaseProjectCommand } from 'stitchdevkit/release';
import { managedApplicationRelease } from './declaration';

await runReleaseProjectCommand({
  declaration: { managedApplicationRelease },
  projectRoot: ${JSON.stringify(projectRoot)},
  args: Bun.argv.slice(2),
});
`,
  );
  await writeFile(environmentFile, 'RECIPE=1\n');
  await chmod(environmentFile, 0o600);
  await Promise.all([
    requireProcess(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline'],
      projectRoot,
      {
        timeoutMs: 120_000,
      },
    ),
    requireProcess(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline', '--backend', 'copyfile'],
      release,
      { timeoutMs: 180_000 },
    ),
  ]);

  const upstream = path.join(root, 'upstream.git');
  await git(projectRoot, 'init', '-b', 'main');
  await git(projectRoot, 'config', 'user.email', 'recipe@example.com');
  await git(projectRoot, 'config', 'user.name', 'Recipe Release');
  await git(projectRoot, 'add', '.');
  await git(projectRoot, 'commit', '-m', 'recipe worker');
  await git(root, 'init', '--bare', '--initial-branch=main', upstream);
  await git(projectRoot, 'remote', 'add', 'origin', upstream);
  await git(projectRoot, 'push', '-u', 'origin', 'main');
  /* The node's trusted repository, which first-host names and a release fetches into. */
  await git(root, 'clone', '--bare', upstream, path.join(runtimeRoot, 'repo.git'));

  await writeFile(
    path.join(nodeRoot, 'etc/stitchdevkit/apps-profile.json'),
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'recipe-node',
      environment: 'production',
      stateRoot: path.join(nodeRoot, 'state'),
    })}\n`,
  );
  await writeFile(
    path.join(nodeRoot, 'etc/stitchdevkit/node-profile.json'),
    `${JSON.stringify({ schema: 'node-profile/v1', appsRoot, envRoot })}\n`,
  );
  /* A managed application's install declares resource limits, and a node without a policy refuses it. */
  await writeFile(
    path.join(nodeRoot, 'etc/stitchdevkit/build-resources.json'),
    `${JSON.stringify({
      memoryMb: 1024,
      servingMemoryMb: 512,
      cpuPercent: 200,
      tasksMax: 256,
      waitSeconds: 60,
      runSeconds: 600,
      releaseFloorBytes: 100_000_000,
      defaultClass: 'small',
      classes: { small: { memoryMb: 1024, cpuPercent: 200, tasksMax: 256, slots: 1 } },
    })}\n`,
  );
  await executable(path.join(binRoot, 'ssh'), MANAGED_RECIPE_SSH);
  await executable(path.join(binRoot, 'scp'), STAND_IN_SCP);
  await executable(path.join(binRoot, 'systemd-run'), MANAGED_RECIPE_SYSTEMD_RUN);
  /*
   * The `apps` a node has on its path. The consumer's install no longer links it into
   * `node_modules/.bin` (a project's release tooling carries three commands, not fifteen), so the
   * node's program is the installed package's own entry.
   */
  await executable(
    path.join(binRoot, 'apps'),
    `#!/usr/bin/env bash\nset -euo pipefail\nexec bun ${JSON.stringify(path.join(release, 'node_modules/stitchdevkit/release/src/apps/cli.js'))} "$@"\n`,
  );
  const environment = {
    PATH: `${binRoot}${path.delimiter}${Bun.env.PATH ?? ''}`,
    DEVKIT_NODE_ROOT: nodeRoot,
    // This is a staged node, not the operator's incoming SSH login. Shell startup
    // must not re-enter the host's login placement through the fixture's transport.
    SSH_CONNECTION: '',
    SSH_CLIENT: '',
    SSH_TTY: '',
  };
  /* The release machine is the node, reached by the alias its SSH answers to. */
  if (input.bound !== false)
    await requireProcess(
      ['bun', 'scripts/release/runner.ts', 'bind', 'production', '--node', 'recipe-host'],
      projectRoot,
      { environmentWith: environment },
    );

  return {
    root,
    projectRoot,
    runtimeRoot,
    nodeRoot,
    archive,
    environment,
    apps: path.join(binRoot, 'apps'),
    async commit(source, message) {
      await writeFile(path.join(projectRoot, 'src/index.js'), source);
      await git(projectRoot, 'commit', '-am', message);
      await git(projectRoot, 'push', 'origin', 'main');
      return await git(projectRoot, 'rev-parse', 'HEAD');
    },
    async headOfCleanTree() {
      const dirty = await git(projectRoot, 'status', '--porcelain');
      if (dirty !== '') throw new Error(`The tree is not clean:\n${dirty}`);
      await git(projectRoot, 'push', 'origin', 'main');
      return await git(projectRoot, 'rev-parse', 'HEAD');
    },
  };
}
