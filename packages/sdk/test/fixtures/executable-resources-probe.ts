import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';

/**
 * Runs one producer of executable resources against the package root it is given — the author
 * tree, an installed SDK, or an installed SDK with a file taken away — and prints the outcome as
 * one JSON line: `{ok: true, value}` or `{ok: false, message}`. Nothing here imports the author
 * tree; the root alone decides which files exist, and a module is loaded by its emitted name
 * (`.js`) so the author tree answers through the same resolver an installed one does.
 */
const [root, action, extra] = Bun.argv.slice(2);
if (!root || !action || extra) throw new Error('usage: <package root> <action>');

const load = (relative: string) => loadOnDemand(() => import(path.join(root, relative)));
// Run by a plain `bun`, not by the test runner: this process removes what it makes.
const tempRoot = temporaryRoots({ outsideRunner: 'caller-owns' });
const scratch = await tempRoot('resource-probe-');

/** A release project that has only what the artifact builder reads. */
async function releaseConfig() {
  const { defineReleaseDeployConfig, defineReleaseProject } =
    await load('release/src/index.js');
  const { createBunRuntimeAdapter, createSystemdSupervisor } = await load(
    'release/src/adapters/index.js',
  );
  const projectRoot = path.join(scratch, 'project');
  await mkdir(projectRoot);
  await writeFile(path.join(projectRoot, 'runner.ts'), "console.log('runner');\n");
  const repository = defineReleaseProject({
    id: 'resource-probe',
    branch: 'main',
    githubWorkflow: 'deploy.yml',
    environmentLink: '.env',
    verificationReportFile: 'runtime/last-release-verification.json',
    attemptReportFile: 'runtime/last-release-attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap-seed.json',
    stateDirectories: ['data', 'runtime', 'logs', 'build-cache'],
    retainedReleases: 2,
    lockWaitSeconds: 1,
    runtime: createBunRuntimeAdapter({
      packageFile: 'package.json',
      lockfile: 'bun.lock',
    }),
    processSupervisor: createSystemdSupervisor({
      processes: {
        'resource-probe-api': { unit: 'resource-probe-api.service' },
      },
    }),
    commands: {
      gates: { executable: 'bun', args: ['run', 'gates'] },
      install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
      generate: { executable: 'bun', args: ['run', 'generate'] },
      build: { executable: 'bun', args: ['run', 'build'] },
      preflight: { executable: 'bun', args: ['run', 'preflight'] },
    },
    buildCaches: [],
    candidate: { ttlSeconds: 86_400, identityFiles: ['package.json'] },
    impact: { ignoredPaths: ['docs/**'] },
    runtimeErrorSignals: { errorLog: [], combinedLog: ['Error'] },
    processes: [
      {
        name: 'resource-probe-api',
        cwd: 'services/api',
        executable: 'services/api/dist/index.js',
        outputs: ['services/api/dist'],
        stateRootEnv: ['RUNTIME_DATA_ROOT'],
        logs: {
          out: 'logs/api-out.log',
          error: 'logs/api-error.log',
          combined: 'logs/api-combined.log',
        },
      },
    ],
    probes: [],
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  });
  /* The node's answer, written here: the builder stages under the root the node will use. */
  const project = {
    ...repository,
    sshHost: 'production-host',
    repositoryRoot: '/srv/resource-probe/repo.git',
    runtimeRoot: path.join(scratch, 'runtime'),
    environmentFile: '/etc/resource-probe/environment',
  };
  return defineReleaseDeployConfig({
    project,
    projectRoot,
    artifactRoot: path.join(scratch, 'artifact'),
    runnerEntrypoint: path.join(projectRoot, 'runner.ts'),
  });
}

const actions: Record<string, () => Promise<unknown>> = {
  /** bundle.ts: the launcher script, the artifact compiler and the guardian it compiles. */
  artifact: async () => {
    const { buildReleaseArtifact } = await load('release/src/artifact/bundle.js');
    const config = await releaseConfig();
    await buildReleaseArtifact(config, 'a'.repeat(40));
    return { files: (await readdir(config.artifactRoot)).sort() };
  },
  /** project-run-process.ts: the runner program a project run is started with. */
  'project-run': async () => {
    const { resolveProjectRunCommand } = await load(
      'release/src/run/project/project-run-process.js',
    );
    return resolveProjectRunCommand({
      executablePath: process.execPath,
      sourceDirectory: path.join(root, 'release/src/run/project'),
      manifestFile: '/run/launch.json',
    });
  },
  /** run/workload.ts: the guard program, up to the point a node policy is read. */
  workload: async () => {
    const { runNodeWorkload } = await load('release/src/run/workload.js');
    return runNodeWorkload({
      label: 'resource-probe',
      profileFile: path.join(scratch, 'absent-profile.json'),
      mode: 'disposable',
      executable: '/bin/true',
      args: [],
      cwd: scratch,
      scratchRoot: scratch,
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
    });
  },
  /** host-apps/install.ts and node/commands/commands.ts: every program the node's executable is compiled from. */
  'host-resources': async () => {
    const { INSTALLED_COMMAND_SOURCES, NODE_MULTICALL_COMPILER, NODE_MULTICALL_SOURCE } =
      await load('release/src/host-apps/install.js');
    const resources: string[] = [
      path.join(root, NODE_MULTICALL_SOURCE),
      ...Object.values<string>(INSTALLED_COMMAND_SOURCES).map((source) =>
        path.join(root, source),
      ),
      NODE_MULTICALL_COMPILER,
    ];
    const resolved: string[] = [];
    for (const resource of resources) {
      const file = Bun.resolveSync(resource, root);
      if (!(await stat(file)).isFile()) throw new Error(`not a file: ${file}`);
      resolved.push(file);
    }
    return { resolved };
  },
  /** host-apps/install.ts: the install, as far as the compiler program it starts. */
  'host-install': async () => {
    const { installHostApps } = await load('release/src/host-apps/install.js');
    return installHostApps({
      packageRoot: root,
      targetRoot: path.join(scratch, 'host-root'),
      nodeId: 'resource-probe',
    });
  },
};

const run = actions[action];
if (!run) throw new Error(`unknown action: ${action}`);
function messageOf(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message)
    : String(error);
}
try {
  console.log(JSON.stringify({ ok: true, value: await run() }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, message: messageOf(error) }));
} finally {
  await tempRoot.removeAll();
}
