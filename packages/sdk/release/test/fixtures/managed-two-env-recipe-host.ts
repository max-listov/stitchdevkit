import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import type { TemporaryRoot } from '../../../../../test/fixtures/temp-root.ts';
import { packDevkitArtifact } from '../../../test/fixtures/packed-devkit.ts';
import {
  MANAGED_RECIPE_SSH,
  MANAGED_RECIPE_SYSTEMD_RUN,
  RECIPE_APPLICATION_ID,
} from './managed-recipe-host.ts';
import { STAND_IN_SCP } from './openssh-stand-in.ts';

async function executable(file: string, content: string): Promise<void> {
  await writeFile(file, content);
  await chmod(file, 0o755);
}

/** An HTTP server serving its revision, environment and PID on the port declared in its env file. */
export function recipeHttpApplicationSource(revision: string): string {
  const host = ['127', '0', '0', '1'].join('.');
  return [
    '#!/usr/bin/env bun',
    'const port = Number(process.env.APP_PORT);',
    'const environment = process.env.APP_ENV ?? "unknown";',
    'if (!Number.isInteger(port) || port <= 0) throw new Error("invalid APP_PORT: " + String(process.env.APP_PORT));',
    'Bun.serve({',
    `  hostname: ${JSON.stringify(host)},`,
    '  port,',
    '  fetch() {',
    `    return Response.json({ revision: ${JSON.stringify(revision)}, environment, pid: process.pid });`,
    '  },',
    '});',
    '',
  ].join('\n');
}

function allocateLoopbackPort(): number {
  const host = ['127', '0', '0', '1'].join('.');
  const server = Bun.serve({
    hostname: host,
    port: 0,
    fetch: () => new Response('ok'),
  });
  const port = server.port;
  server.stop(true);
  if (typeof port !== 'number' || port <= 0)
    throw new Error('failed to allocate a loopback port');
  return port;
}

export interface TwoEnvironmentRecipeHost {
  root: string;
  projectRoot: string;
  production: {
    runtimeRoot: string;
    port: number;
    stateSentinel: string;
    selector: string;
    processName: string;
  };
  stage: {
    runtimeRoot: string;
    port: number;
    selector: string;
    processName: string;
  };
  environment: Record<string, string>;
  apps: string;
  commit: (source: string, message: string) => Promise<string>;
  headOfCleanTree: () => Promise<string>;
}

/**
 * One prepared node hosting both `production` and `stage` of the same application id.
 *
 * Each environment has its own runner (`scripts/release/runner.ts` and
 * `scripts/release/stage-runner.ts`), runtime root, environment file and HTTP port, while sharing
 * one catalog-backed node profile, one host-apps catalog and one PM2 daemon.
 */
export async function createTwoEnvironmentRecipeHost(input: {
  tempRoot: TemporaryRoot;
  pm2Home: string;
}): Promise<TwoEnvironmentRecipeHost> {
  const root = await input.tempRoot('managed-two-env-');
  const projectRoot = path.join(root, 'project');
  const nodeRoot = path.join(root, 'node');
  const prodRuntimeRoot = path.join(root, 'runtime-production');
  const stageRuntimeRoot = path.join(root, 'runtime-stage');
  const prodEnvFile = path.join(root, 'env-production');
  const stageEnvFile = path.join(root, 'env-stage');
  const binRoot = path.join(root, 'bin');
  const release = path.join(projectRoot, 'scripts/release');
  const prodPort = allocateLoopbackPort();
  let stagePort = allocateLoopbackPort();
  if (stagePort === prodPort) stagePort = allocateLoopbackPort();

  for (const directory of [
    release,
    path.join(projectRoot, 'src'),
    path.join(projectRoot, 'tools/noop'),
    path.join(projectRoot, 'vendor/stitchdevkit'),
    path.join(nodeRoot, 'etc/stitchdevkit'),
    path.join(nodeRoot, 'state'),
    path.join(prodRuntimeRoot, 'state'),
    path.join(stageRuntimeRoot, 'state'),
    binRoot,
  ])
    await mkdir(directory, { recursive: true });

  const prodSentinel = path.join(prodRuntimeRoot, 'state/sentinel.txt');
  await writeFile(prodSentinel, 'prod-state-intact\n');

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
        dependencies: { 'recipe-noop': 'file:./tools/noop' },
        scripts: {
          'install:boundaries': 'cd scripts/release && bun install --frozen-lockfile',
          check: 'true',
          test: 'true',
          'test:lifecycle': 'true',
          build:
            'mkdir -p dist && cp src/index.js dist/index.js && chmod 755 dist/index.js',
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
    recipeHttpApplicationSource('first'),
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
        placement: {
          ports: {
            notApplicable: 'loopback listener ports come from per-environment files',
          },
          routes: { notApplicable: 'the two-environment recipe serves no public route' },
        },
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

function defineEnvironmentRelease(input: {
  environment: string;
  runtimeRoot: string;
  environmentFile: string;
}) {
  return defineManagedApplicationRelease({
    application: {
      id: ${JSON.stringify(RECIPE_APPLICATION_ID)},
      entrypoint: 'dist/index.js',
      inputs: ['src/**', 'tools/**', 'package.json', 'bun.lock'],
      outputs: ['dist'],
      scripts: { check: 'check', test: 'test', lifecycle: 'test:lifecycle', build: 'build' },
      runtime: {
        mode: 'pm2',
        runtimeRoot: input.runtimeRoot,
        environmentFile: input.environmentFile,
      },
      resourceBudget: { memoryMb: 128, cpuPercent: 50 },
      stateExporter: 'stitchkit-application-snapshot/v1',
    },
    project: {
      branch: 'main',
      sshHost: 'recipe-host',
      candidate: { identityFiles: ['bun.lock', 'scripts/release/bun.lock'] },
      environmentNames: { required: ['APP_ENV', 'APP_PORT'], ports: [] },
      stateDirectories: ['data', 'logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
    },
    observation: { deploymentId: 'primary', environment: input.environment },
    readiness: { async verify() {} },
  });
}

export const productionRelease = defineEnvironmentRelease({
  environment: 'production',
  runtimeRoot: ${JSON.stringify(prodRuntimeRoot)},
  environmentFile: ${JSON.stringify(prodEnvFile)},
});

export const stageRelease = defineEnvironmentRelease({
  environment: 'stage',
  runtimeRoot: ${JSON.stringify(stageRuntimeRoot)},
  environmentFile: ${JSON.stringify(stageEnvFile)},
});
`,
  );
  await writeFile(
    path.join(release, 'runner.ts'),
    `import { runReleaseProjectCommand } from 'stitchdevkit/release';
import { productionRelease } from './declaration';

await runReleaseProjectCommand({
  declaration: { managedApplicationRelease: productionRelease },
  projectRoot: ${JSON.stringify(projectRoot)},
  args: Bun.argv.slice(2),
});
`,
  );
  await writeFile(
    path.join(release, 'stage-runner.ts'),
    `import { runReleaseProjectCommand } from 'stitchdevkit/release';
import { stageRelease } from './declaration';

await runReleaseProjectCommand({
  declaration: { managedApplicationRelease: stageRelease },
  projectRoot: ${JSON.stringify(projectRoot)},
  args: Bun.argv.slice(2),
  runner: 'scripts/release/stage-runner.ts',
});
`,
  );
  await writeFile(prodEnvFile, `APP_ENV=production\nAPP_PORT=${prodPort}\n`);
  await chmod(prodEnvFile, 0o600);
  await writeFile(stageEnvFile, `APP_ENV=stage\nAPP_PORT=${stagePort}\n`);
  await chmod(stageEnvFile, 0o600);

  await requireProcess(['bun', 'install', '--ignore-scripts'], projectRoot, {
    timeoutMs: 120_000,
  });
  await requireProcess(
    ['bun', 'install', '--ignore-scripts', '--backend', 'copyfile'],
    release,
    { timeoutMs: 180_000 },
  );

  const upstream = path.join(root, 'upstream.git');
  await git(projectRoot, 'init', '-b', 'main');
  await git(projectRoot, 'config', 'user.email', 'recipe@example.com');
  await git(projectRoot, 'config', 'user.name', 'Recipe Release');
  await git(projectRoot, 'add', '.');
  await git(projectRoot, 'commit', '-m', 'two-environment worker');
  await git(root, 'init', '--bare', '--initial-branch=main', upstream);
  await git(projectRoot, 'remote', 'add', 'origin', upstream);
  await git(projectRoot, 'push', '-u', 'origin', 'main');
  await git(root, 'clone', '--bare', upstream, path.join(prodRuntimeRoot, 'repo.git'));
  await git(root, 'clone', '--bare', upstream, path.join(stageRuntimeRoot, 'repo.git'));

  const pm2 = Bun.which('pm2');
  if (!pm2) throw new Error('the recipe host needs pm2 on PATH');
  await writeFile(
    path.join(nodeRoot, 'etc/stitchdevkit/apps-profile.json'),
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      adapters: ['systemd', 'pm2'],
      nodeId: 'recipe-node',
      environment: 'production',
      stateRoot: path.join(nodeRoot, 'state'),
      pm2Command: pm2,
    })}\n`,
  );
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
  await executable(
    path.join(binRoot, 'apps'),
    `#!/usr/bin/env bash\nset -euo pipefail\nexec bun ${JSON.stringify(path.join(release, 'node_modules/stitchdevkit/release/src/apps/cli.js'))} "$@"\n`,
  );

  return {
    root,
    projectRoot,
    production: {
      runtimeRoot: prodRuntimeRoot,
      port: prodPort,
      stateSentinel: prodSentinel,
      selector: `${RECIPE_APPLICATION_ID}/primary/production/${RECIPE_APPLICATION_ID}`,
      processName: RECIPE_APPLICATION_ID,
    },
    stage: {
      runtimeRoot: stageRuntimeRoot,
      port: stagePort,
      selector: `${RECIPE_APPLICATION_ID}/primary/stage/${RECIPE_APPLICATION_ID}`,
      processName: `${RECIPE_APPLICATION_ID}-stage`,
    },
    environment: {
      PATH: `${binRoot}${path.delimiter}${Bun.env.PATH ?? ''}`,
      PM2_HOME: input.pm2Home,
      DEVKIT_NODE_ROOT: nodeRoot,
      SSH_CONNECTION: '',
      SSH_CLIENT: '',
      SSH_TTY: '',
    },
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
