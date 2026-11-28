import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import type { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../../test/fixtures/until.ts';
import type {
  ReleaseProcessSupervisor,
  ReleaseRuntimeAdapter,
} from '../../src/contract/adapters.ts';
import {
  defineReleaseDeployConfig,
  type ReleaseDeployConfig,
} from '../../src/contract/deploy-config.ts';
import type { ReleaseObservationDeclaration } from '../../src/contract/observation.ts';
import {
  defineReleaseProject,
  type ReleaseProjectInput,
} from '../../src/contract/project.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../../src/engine/command.ts';
import type { ComponentGraphSchema } from '../../src/plan/component-plan.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import { verifyRuntimeProgram } from '../../src/runtime/artifact.ts';
import { sourceDigest } from './source-digest.ts';

/*
 * Same rule as the release fixture: the harness cleans up after itself, because
 * remembering to is not a mechanism and a died-mid-test run remembers nothing.
 *
 * The helper registers its hook only when there is a test runner to register
 * with. One acceptance has to run this fixture inside a plain `bun` process — the
 * one that proves a gate run killed by a signal takes its workspace with it, which
 * `bun test` cannot answer because its own preload wraps the whole run in a
 * scratch root that dies with it and would remove a leak along with everything
 * else. Outside the runner the caller owns the lifetime and says so.
 */
const tempRoot = temporaryRoots({
  outsideRunner: 'caller-owns',
  beforeRemoval: async (root) => {
    await stagingOfThisProcessGone();
    await stagingOfTheHostGone(root);
  },
});

/**
 * A direct deploy stages its artifact in the host's real `/tmp` — the launcher runs only from
 * there — as `stitchdevkit-release-<pid>-<ms>` of the process that deployed, and the detached launcher
 * removes it when it ends. The deploy returns once the invocation is accepted, so a test can end
 * first; under a loaded gate the run then killed the launcher and its staging stayed for good.
 * The fixture gives the launchers it started a moment to take their staging with them (less than
 * a hook's own deadline) and removes what is left: these directories are this process's.
 */
async function stagingOfThisProcess(): Promise<string[]> {
  return Array.fromAsync(
    new Bun.Glob(`stitchdevkit-release-${process.pid}-*`).scan({
      cwd: '/tmp',
      onlyFiles: false,
    }),
  );
}

async function stagingOfThisProcessGone(): Promise<void> {
  // tolerates: a launcher still running past the wait; what it would have removed is removed below.
  await until(
    async () => (await stagingOfThisProcess()).length === 0,
    3_000,
    'the detached launchers of this test removed their staging',
  ).catch(() => undefined);
  for (const name of await stagingOfThisProcess())
    await rm(path.join('/tmp', name), { recursive: true, force: true });
}

/**
 * The staging a deploy made for this host from another process — a test that runs `deploy` as an
 * operator does, in a child — is named after that child, which the rule above cannot know. A
 * launcher that never started (a test whose `ssh` refuses the launch on purpose) never removes it,
 * and such directories collected in the machine's `/tmp` run after run. Each one names the host it
 * was made for in its launcher context, so the host's own root finds them.
 */
async function stagingOfTheHostGone(root: string): Promise<void> {
  const runtimeRoot = path.join(root, 'runtime');
  const names = await Array.fromAsync(
    new Bun.Glob('stitchdevkit-release-*').scan({ cwd: '/tmp', onlyFiles: false }),
  );
  for (const name of names) {
    const context = path.join('/tmp', name, 'release-launcher-context.json');
    // tolerates: another account's staging (mode 0700) or one without a context; neither is this host's.
    const text = await readFile(context, 'utf8').catch(() => null);
    if (text === null || !text.includes(JSON.stringify(runtimeRoot))) continue;
    await rm(path.join('/tmp', name), { recursive: true, force: true });
  }
}

/**
 * A production host that is this machine.
 *
 * The deploy transport is the one layer the engine tests cannot reach: it needs
 * a host, an OpenSSH argument convention and a real launcher. Everything it
 * shells out to is injectable, so a deployment-in `ssh` that runs the command
 * locally and a `scp` that copies files turns the whole path — artifact,
 * transfer, launcher, bundled runner, receipts — into an ordinary test.
 *
 * The deployment-ins reproduce the conventions that matter rather than pretending to
 * be OpenSSH: everything after the host arrives as one already-quoted string
 * for a shell to parse, and `scp` takes the destination last as `host:path`.
 */
const SSH = `#!/usr/bin/env bash
set -euo pipefail
export PATH="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd):$PATH"
exec bash -c "$2"
`;

const SCP = `#!/usr/bin/env bash
set -euo pipefail
args=("$@")
# Bash 3.2 (macOS /bin/bash) has no negative index.
last=$((\${#args[@]} - 1))
destination="\${args[$last]#*:}"
unset "args[$last]"
cp "\${args[@]}" "$destination"
`;

/*
 * Housekeeping is scheduled as a transient unit, and the launcher already
 * treats a scheduling failure as retryable. Accepting the call keeps the test
 * about the transport instead of about whichever init system is present.
 */
const SYSTEMD_RUN = `#!/usr/bin/env bash
set -euo pipefail
unit=""
while [ $# -gt 0 ]; do
  case "$1" in
    --quiet|--collect|--property=*|--setenv=*) shift ;;
    --unit) unit="$2"; shift 2 ;;
    *) break ;;
  esac
done
[[ "$unit" == stitchdevkit-release-gc-* ]] && exit 0
# A transient unit owns its own process group, as the real systemd-run does. macOS has no setsid(1);
# perl starts the session there (a backgrounded child of this script is not a group leader).
if command -v setsid >/dev/null 2>&1; then
  setsid nohup "$@" >/dev/null 2>&1 &
else
  nohup perl -MPOSIX=setsid -e 'setsid() >= 0 or die "setsid failed"; exec @ARGV or die "exec failed"' "$@" >/dev/null 2>&1 &
fi
`;

/** One component owning everything this host runs. */
export const loopbackComponentGraph: z.input<typeof ComponentGraphSchema> = {
  schemaVersion: 2,
  universalProbes: ['service-ready'],
  components: [
    {
      id: 'service',
      inputs: ['package.json', 'bun.lock', 'scripts/**'],
      gates: ['service-gate'],
      builds: ['service-build'],
      outputs: ['build-output'],
      processes: ['service-api'],
      probes: [],
    },
  ],
};

export interface LoopbackDeployFixture {
  root: string;
  runtimeRoot: string;
  projectRoot: string;
  artifactRoot: string;
  sha: string;
  config: ReleaseDeployConfig;
  executables: { ssh: string; scp: string; bash: string; gh: string };
}

export const loopbackReleasePlan = ComponentReleasePlanSchema.parse({
  schemaVersion: 5,
  kind: 'full',
  reason: 'loopback transport rehearsal',
  changedPaths: ['package.json'],
  adoptionPaths: [],
  controlPlanePaths: [],
  components: ['service'],
  gates: ['service-gate'],
  builds: ['service-build'],
  outputs: ['build-output'],
  reusedOutputs: [],
  processes: ['service-api'],
  processOutputs: { 'service-api': ['build-output'] },
  probes: [],
  databaseImpact: false,
});

interface HostPaths {
  repositoryRoot: string;
  runtimeRoot: string;
  environmentFile: string;
}

interface LoopbackDeployFixtureInput {
  artifactDelivery?: boolean;
  /**
   * The project is built on the machine that deploys: its install and its build refuse to run
   * on the receiving side, and the build leaves a `site` directory made from `content/`.
   */
  producerBuild?: boolean;
  failGate?: boolean;
  /**
   * The source gate fails exactly while this file, relative to the checkout, is in the tree it
   * gates, so one host can release and then be refused on the operator's machine.
   */
  refuseGateWhen?: string;
  measuredAvailability?: boolean;
  /** The deployment is named and its releases are recorded in its observation journal. */
  observed?: boolean;
  sourceGate?: boolean;
  supervisedProcesses?: boolean;
  publicProbes?: boolean;
}

const runtime: ReleaseRuntimeAdapter = {
  id: 'loopback-runtime',
  inspect: async () => ({
    name: 'bun',
    version: Bun.version,
    lockfileSha256: '0'.repeat(64),
  }),
  assertCurrent: async () => ({
    name: 'bun',
    version: Bun.version,
    lockfileSha256: '0'.repeat(64),
  }),
};

/*
 * Declared so the component graph can name one. Filesystem activation never
 * runs post-activation probes, and this host has nothing to probe — but a probe
 * carries a function, which is why it is written on both sides rather than
 * serialised with the rest of the declaration.
 */
function probes(input: LoopbackDeployFixtureInput): ReleaseProjectInput['probes'] {
  return [
    {
      id: 'service-ready',
      phase: input.publicProbes ? 'public' : 'post-activation',
      verify: async () => {},
    },
  ];
}

const availabilityMeasurement: NonNullable<
  ReleaseProjectInput['availabilityMeasurement']
> = {
  probeId: 'service-ready',
  sampleIntervalMs: 10,
  preWindowMs: 0,
  postWindowMs: 0,
  // Covers real spawned activation and verification, not a 100ms unit-test window.
  timeoutMs: 30_000,
  sample: async () => 'ready',
};

/* Never invoked: the release runs in filesystem process mode. */
const processSupervisor: ReleaseProcessSupervisor = {
  id: 'loopback-supervisor',
  inspect: async () => ({}),
  plan: async () => ({}),
  activate: async () => {
    throw new Error('Loopback release does not supervise processes');
  },
  assertHealthy: async () => {},
};

/** The deployment an observed host names, so its releases are recorded in its journal. */
const loopbackObservation: ReleaseObservationDeclaration = {
  enabled: true,
  deploymentId: 'primary',
  environment: 'production',
};

/*
 * The host declaration exists twice on purpose and from one set of values: the
 * orchestrator needs it as an object, the bundled runner needs it as a file it
 * can be built from. Only the scalars are shared; adapters stay on the side
 * that uses them.
 */
function projectDeclaration(
  paths: HostPaths,
  input: LoopbackDeployFixtureInput = {},
): Omit<ReleaseProjectInput, 'runtime' | 'processSupervisor' | 'probes'> {
  return {
    id: 'loopback',
    ...(input.observed ? { observation: loopbackObservation } : {}),
    ...(input.artifactDelivery || input.producerBuild
      ? { buildMode: 'portable-artifact' }
      : {}),
    ...(input.producerBuild ? { buildSite: 'producer' } : {}),
    branch: 'main',
    sshHost: 'loopback-host',
    githubWorkflow: 'deploy.yml',
    repositoryRoot: paths.repositoryRoot,
    runtimeRoot: paths.runtimeRoot,
    environmentFile: paths.environmentFile,
    environmentLink: '.env',
    verificationReportFile: 'runtime/verification.json',
    attemptReportFile: 'runtime/attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
    stateDirectories: ['data', 'logs', 'runtime'],
    retainedReleases: 2,
    lockWaitSeconds: 60,
    runtimeErrorSignals: { errorLog: ['\\bReferenceError\\b'], combinedLog: [] },
    commands: {
      gates: { executable: 'bun', args: ['-e', "console.log('gates')"] },
      install: input.artifactDelivery
        ? {
            executable: 'bun',
            args: ['-e', "throw new Error('receiver install ran')"],
            buildResourceLimits: { memoryMb: 512 },
          }
        : input.producerBuild
          ? {
              executable: 'bun',
              args: [
                '-e',
                "if (process.cwd().includes('/runtime/releases/')) throw new Error('receiver install ran'); console.log('install')",
              ],
            }
          : { executable: 'bun', args: ['-e', "console.log('install')"] },
      build: { executable: 'bun', args: ['scripts/build.ts'] },
    },
    componentCommands: {
      gates: {
        'service-gate': {
          executable: 'bun',
          args: [
            '-e',
            input.failGate
              ? "throw new Error('fixture gate failed')"
              : input.refuseGateWhen
                ? `if (await Bun.file(${JSON.stringify(input.refuseGateWhen)}).exists()) throw new Error('fixture gate refused the tree')`
                : input.sourceGate
                  ? [
                      "if (process.cwd().includes('/runtime/releases/')) throw new Error('source gate ran on target')",
                      `const file = Bun.file(${JSON.stringify(path.join(paths.runtimeRoot, 'operator-source-gate-runs'))})`,
                      "await Bun.write(file, ((await file.exists()) ? await file.text() : '') + 'ran\\n')",
                    ].join(';')
                  : "console.log('service gate')",
          ],
          phase: 'validate',
          dependsOn: [],
          execution: input.sourceGate || input.refuseGateWhen ? 'source' : undefined,
        },
      },
      builds: {
        'service-build': { executable: 'bun', args: ['scripts/build.ts'] },
      },
    },
    candidate: { ttlSeconds: 86400, identityFiles: ['bun.lock'] },
    processes: [
      {
        name: 'service-api',
        cwd: '.',
        executable: 'build-output',
        outputs: input.producerBuild ? ['build-output', 'site'] : ['build-output'],
        stateRootEnv: [],
        logs: {
          out: 'logs/out.log',
          error: 'logs/error.log',
          combined: 'logs/combined.log',
        },
      },
    ],
    recovery: {
      verificationFailure: {
        withoutDatabaseChanges: 'rollback',
        withDatabaseChanges: 'manual',
      },
    },
  };
}

function projectSource(
  releaseSource: string,
  paths: HostPaths,
  input: LoopbackDeployFixtureInput,
): string {
  const processState = path.join(
    paths.runtimeRoot,
    'state/runtime/loopback-processes.json',
  );
  const supervisor = input.supervisedProcesses
    ? `{
    id: 'loopback-supervisor',
    capabilities: { targetBindingHandoff: true },
    inspect: async () => {
      const state = Bun.file(${JSON.stringify(processState)});
      return (await state.exists()) ? await state.json() : {};
    },
    plan: async (_context, activation) => ({
      'service-api': activation.selectedProcesses.includes('service-api')
        ? { action: 'reconcile', reason: 'target-binding-change' }
        : { action: 'skip', reason: 'unselected' },
    }),
    activate: async (_context, activation) => {
      const binding = activation.bindings['service-api'];
      if (!binding) throw new Error('Loopback process binding is missing');
      const previous = activation.before['service-api'];
      const after = {
        'service-api': {
          pid: previous?.pid ?? 100,
          restartCount: (previous?.restartCount ?? -1) + 1,
          startedAt: Date.now(),
          status: 'online',
          cwd: binding.releaseRoot,
          executable: binding.releaseRoot + '/build-output',
          releaseSha: binding.sha,
          releaseRoot: binding.releaseRoot,
          definitionCanonical: true,
        },
      };
      await Bun.write(${JSON.stringify(processState)}, JSON.stringify(after));
      if (!activation.sameRelease) await activation.switchCurrent();
      return {
        actions: activation.actions,
        after,
        observation: 'complete',
        operations: [
          { id: 'inspect', durationMs: 0 },
          { id: 'delete', durationMs: 0 },
          { id: 'start-reload', durationMs: 0 },
          { id: 'readback', durationMs: 0 },
          { id: 'save', durationMs: 0 },
        ],
        handoff: previous ? {
          mode: 'target-binding',
          previousShas: [previous.releaseSha],
          targetSha: binding.sha,
          states: ['old-serving', 'target-starting', 'target-ready', 'traffic-switched', 'old-stopped'],
        } : null,
      };
    },
    assertHealthy: async () => {},
  }`
    : `{
    id: 'loopback-supervisor',
    capabilities: { targetBindingHandoff: false },
    inspect: async () => ({}),
    plan: async () => ({}),
    activate: async () => { throw new Error('Loopback release does not supervise processes'); },
    assertHealthy: async () => {},
  }`;
  return `import { defineReleaseProject } from ${JSON.stringify(releaseSource)};

export const project = defineReleaseProject({
  ...${JSON.stringify(projectDeclaration(paths, input), null, 2)},
  probes: [{ id: 'service-ready', phase: ${JSON.stringify(input.publicProbes ? 'public' : 'post-activation')}, verify: async () => {} }],
  availabilityMeasurement: ${input.measuredAvailability ? `{ probeId: 'service-ready', sampleIntervalMs: 10, preWindowMs: 0, postWindowMs: 0, timeoutMs: ${availabilityMeasurement.timeoutMs}, sample: async () => 'ready' }` : 'undefined'},
  runtime: {
    id: 'loopback-runtime',
    inspect: async () => ({ name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) }),
    assertCurrent: async () => ({ name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) }),
  },
  processSupervisor: ${supervisor},
});
`;
}

/*
 * The consumer owns the process mode: this host runs no supervisor, so its
 * runner asks for filesystem activation the way a supervisor-less consumer
 * would. Everything else on the command line arrives from the launcher.
 */
function runnerSource(
  releaseSource: string,
  projectRoot: string,
  processMode: 'supervisor' | 'filesystem',
): string {
  return `import { runReleaseEngineCli } from ${JSON.stringify(releaseSource)};
import { project } from './project';


await runReleaseEngineCli(project, ${JSON.stringify(projectRoot)}, [
  ...Bun.argv.slice(2),
  '--process-mode',
  ${JSON.stringify(processMode)},
]);
`;
}

/**
 * The engine, bundled once for the whole process.
 *
 * Each host builds its own release runner, and that build resolves whatever the
 * runner imports. Pointing every generated host at one pre-built engine keeps
 * those builds down to four local files: no module resolution into the
 * workspace, no dependency on a node_modules that this project does not have,
 * and the same bundle in every host of a run.
 */
let engineBundle: Promise<string> | null = null;

async function bundledEngine(): Promise<string> {
  if (engineBundle) return engineBundle;
  engineBundle = (async () => {
    const sourceRoot = path.dirname(
      Bun.resolveSync('stitchdevkit/release', import.meta.dir),
    );
    /*
     * The run's own temporary root, named for the user, holding a file named
     * for what it was built from.
     *
     * A fixed `/tmp/devkit-loopback-engine` belongs to whoever created it first:
     * a bundle written by a privileged run leaves the unprivileged gates unable
     * to rebuild it, and which of the two goes first is a matter of luck. The
     * companion cache in `compiled-binary.ts` failed a release exactly that
     * way. And a modification time is not the content — `git checkout` writes
     * an old file with a new timestamp — so the digest decides instead: a
     * bundle built from other sources has another name and is never read.
     */
    const root = path.join(
      os.tmpdir(),
      `devkit-loopback-engine-${process.getuid?.() ?? 'shared'}`,
    );
    const graphRoot = path.join(root, `engine-${await sourceDigest(sourceRoot)}`);
    const file = path.join(graphRoot, 'engine.js');
    const built = await stat(file).catch(() => null);
    if (built) {
      await verifyRuntimeProgram({ root: graphRoot, entry: 'engine.js' });
      return file;
    }
    await mkdir(root, { recursive: true });
    /*
     * Built in a subprocess and published by atomic rename. In-process
     * Bun.build inside a covered test worker corrupted its own module reads
     * (EISDIR on real files), and several test files build this bundle
     * concurrently after an engine edit — each builds privately, any winner's
     * bytes are equivalent.
     */
    const scratch = await mkdtemp(path.join(root, 'build-'));
    try {
      const build = await runProcess(
        [
          'bun',
          Bun.resolveSync(path.join(sourceRoot, 'runtime/artifact-cli.js'), sourceRoot),
          Bun.resolveSync(path.join(sourceRoot, 'index.js'), sourceRoot),
          scratch,
          'engine.js',
        ],
        process.cwd(),
        { timeoutMs: 120_000 },
      );
      if (build.exitCode !== 0) {
        throw new Error(`Loopback engine bundle failed: ${build.stderr}`);
      }
      await rename(scratch, graphRoot).catch(async (error: unknown) => {
        if (
          !error ||
          typeof error !== 'object' ||
          !('code' in error) ||
          (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY')
        )
          throw error;
        await verifyRuntimeProgram({ root: graphRoot, entry: 'engine.js' });
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    return file;
  })();
  return engineBundle;
}

async function executable(file: string, content: string): Promise<string> {
  await writeFile(file, content);
  await chmod(file, 0o755);
  return file;
}

export async function createLoopbackDeployFixture(
  input: LoopbackDeployFixtureInput = {},
): Promise<LoopbackDeployFixture> {
  const root = await tempRoot('devkit-deploy-loopback-');
  const projectRoot = path.join(root, 'project');
  const upstreamRoot = path.join(root, 'upstream.git');
  const binRoot = path.join(root, 'bin');
  const paths: HostPaths = {
    repositoryRoot: path.join(root, 'repository.git'),
    runtimeRoot: path.join(root, 'runtime'),
    environmentFile: path.join(root, 'environment'),
  };
  const releaseSource = await bundledEngine();

  await mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await mkdir(binRoot, { recursive: true });
  await writeFileExactMode(paths.environmentFile, 'LOOPBACK=true\n', { mode: 0o600 });
  await writeFile(
    path.join(projectRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: 'loopback-consumer',
        private: true,
        type: 'module',
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(projectRoot, 'bun.lock'), 'loopback-lock\n');
  await writeFile(
    path.join(projectRoot, '.gitignore'),
    '.env\n.release-artifacts\nbuild-output\nnode_modules\nsite\n',
  );
  /*
   * The consumer declares which repository it is, because the engine seals that
   * key into the runtime manifest and refuses a release that cannot say it. This
   * fixture is a real consumer checkout driven through a real release, so the file
   * belongs to the checkout rather than to the release root.
   */
  await writeFile(
    path.join(projectRoot, '.passport.json'),
    `${JSON.stringify(
      { schemaVersion: 1, identity: { repositoryId: 'owner/loopback-consumer' } },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(projectRoot, 'scripts/build.ts'),
    `${input.artifactDelivery || input.producerBuild ? "if (process.cwd().includes('/runtime/releases/')) throw new Error('receiver build ran');\n" : ''}await Bun.write('build-output', 'built');\n${input.producerBuild ? "for (const name of ['a.txt', 'b.txt', 'big.bin']) await Bun.write('site/' + name, Bun.file('content/' + name));\nawait Bun.write('site/built-at.txt', process.cwd() + '\\n');\n" : ''}`,
  );
  if (input.producerBuild) {
    await mkdir(path.join(projectRoot, 'content'), { recursive: true });
    await writeFile(path.join(projectRoot, 'content/a.txt'), 'first page\n');
    await writeFile(path.join(projectRoot, 'content/b.txt'), 'second page\n');
    await writeFile(
      path.join(projectRoot, 'content/big.bin'),
      Buffer.alloc(2_000_000, 7),
    );
  }
  await writeFile(
    path.join(projectRoot, 'scripts/project.ts'),
    projectSource(releaseSource, paths, input),
  );
  await writeFile(
    path.join(projectRoot, 'scripts/runner.ts'),
    runnerSource(
      releaseSource,
      projectRoot,
      input.supervisedProcesses ? 'supervisor' : 'filesystem',
    ),
  );
  await git(projectRoot, 'init', '-b', 'main');
  await git(projectRoot, 'config', 'user.email', 'loopback@example.com');
  await git(projectRoot, 'config', 'user.name', 'Loopback Release');
  await git(projectRoot, 'add', '.');
  await git(projectRoot, 'commit', '-m', 'loopback consumer');
  await git(root, 'init', '--bare', '--initial-branch=main', upstreamRoot);
  await git(projectRoot, 'remote', 'add', 'origin', upstreamRoot);
  await git(projectRoot, 'push', '-u', 'origin', 'main');
  await git(root, 'clone', '--bare', upstreamRoot, paths.repositoryRoot);

  const ssh = await executable(path.join(binRoot, 'ssh'), SSH);
  const scp = await executable(path.join(binRoot, 'scp'), SCP);
  await executable(path.join(binRoot, 'systemd-run'), SYSTEMD_RUN);

  const sha = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  const artifactRoot = path.join(projectRoot, '.release-artifacts');
  return {
    root,
    runtimeRoot: paths.runtimeRoot,
    projectRoot,
    artifactRoot,
    sha,
    config: defineReleaseDeployConfig({
      project: defineReleaseProject({
        ...projectDeclaration(paths, input),
        probes: probes(input),
        availabilityMeasurement: input.measuredAvailability
          ? availabilityMeasurement
          : undefined,
        runtime,
        processSupervisor,
      }),
      projectRoot,
      artifactRoot,
      runnerEntrypoint: path.join(projectRoot, 'scripts/runner.ts'),
      componentGraph: input.producerBuild
        ? {
            ...loopbackComponentGraph,
            components: loopbackComponentGraph.components.map((component) => ({
              ...component,
              inputs: [...(component.inputs ?? []), 'content/**'],
              outputs: [...(component.outputs ?? []), 'site'],
            })),
          }
        : loopbackComponentGraph,
    }),
    executables: { ssh, scp, bash: 'bash', gh: 'gh' },
  };
}
