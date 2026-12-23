import { createHash } from 'node:crypto';
import {
  appendFile,
  chmod,
  cp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { z } from 'zod';
import { git } from '../../../../../test/fixtures/git.ts';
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
import type { ReleaseProjectInput } from '../../src/contract/project.ts';
import type { ComponentGraphSchema } from '../../src/plan/component-plan.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { bundledEngine } from './loopback-engine.ts';
import { type LoopbackNode, stageLoopbackNode } from './loopback-node.ts';
import { openSshStandIn, STAND_IN_SCP } from './openssh-stand-in.ts';
import { publishOnce } from './publish-once.ts';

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

const fileTempRoot = temporaryRoots({
  lifetime: 'file',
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
  const prefix = `stitchdevkit-release-${process.pid}-`;
  return (await readdir('/tmp')).filter((name) => name.startsWith(prefix));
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
  const target = JSON.stringify(runtimeRoot);
  const names = (await readdir('/tmp')).filter((name) =>
    name.startsWith('stitchdevkit-release-'),
  );
  await Promise.all(
    names.map(async (name) => {
      const context = path.join('/tmp', name, 'release-launcher-context.json');
      // tolerates: another account's staging (mode 0700) or one without a context; neither is this host's.
      const text = await readFile(context, 'utf8').catch(() => null);
      if (text === null || !text.includes(target)) return;
      await rm(path.join('/tmp', name), { recursive: true, force: true });
    }),
  );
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
 * be OpenSSH: the options come before the host and are read the way OpenSSH reads them
 * (`openssh-stand-in.ts`), everything after the host arrives as one already-quoted string
 * for a shell to parse, and `scp` takes the destination last as `host:path`.
 */
/*
 * The command runs on the loopback node, so it runs under that node's root: the runner reads the
 * node's profiles there and never the profiles of the machine the test happens to run on.
 */
const sshStandIn = (nodeRoot: string, binRoot: string) =>
  openSshStandIn(`export DEVKIT_NODE_ROOT=${JSON.stringify(nodeRoot)}
export PATH=${JSON.stringify(binRoot)}:"$PATH"
exec bash -c "$2"`);

/* A local release runs its launcher here, on the same loopback node, so under the same root. */
const bashStandIn = (nodeRoot: string) => `#!/bin/sh
DEVKIT_NODE_ROOT=${JSON.stringify(nodeRoot)} exec bash "$@"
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
const loopbackComponentGraph: z.input<typeof ComponentGraphSchema> = {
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
  /** The root the loopback node's `/etc` lives under: its profile and the deployment's binding. */
  nodeRoot: string;
  /** The product registry the node answers for the deployment. */
  registryFile: string;
  /** For a test that calls the library directly instead of through the runner. */
  bind: LoopbackNode['bind'];
  /** What `bind` adds, for a child process that binds its own project. */
  node: LoopbackNode['node'];
  projectRoot: string;
  artifactRoot: string;
  /** Where the operator's source gates keep their caches and records: the fixture's, never the user's. */
  operatorStateRoot: string;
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
  /** Keep the fixture root for the whole test file so sequential cases can share one host. */
  lifetime?: 'test' | 'file';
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

const loopbackObservation: ReleaseObservationDeclaration = {
  enabled: true,
  deploymentId: 'primary',
  environment: 'production',
};

/** What the consumer's declaration writes: the project without the facts its node answers. */
function repositoryDeclaration(
  declared: ReturnType<typeof projectDeclaration>,
): Omit<
  ReturnType<typeof projectDeclaration>,
  'sshHost' | 'repositoryRoot' | 'runtimeRoot' | 'environmentFile'
> {
  const { sshHost, repositoryRoot, runtimeRoot, environmentFile, ...repository } =
    declared;
  return repository;
}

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
    /* A node is bound to a deployment, so even an unobserved loopback project names its own. */
    ...(input.observed
      ? { observation: loopbackObservation }
      : { deployment: { deploymentId: 'primary', environment: 'production' } }),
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
      gates: { executable: 'printf', args: ['gates\n'] },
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
          : { executable: 'printf', args: ['install\n'] },
      build: { executable: 'bun', args: ['scripts/build.ts'] },
    },
    componentCommands: {
      gates: {
        'service-gate':
          input.failGate || input.refuseGateWhen || input.sourceGate
            ? {
                executable: 'bun',
                args: [
                  '-e',
                  input.failGate
                    ? "throw new Error('fixture gate failed')"
                    : input.refuseGateWhen
                      ? `if (await Bun.file(${JSON.stringify(input.refuseGateWhen)}).exists()) throw new Error('fixture gate refused the tree')`
                      : [
                          "if (process.cwd().includes('/runtime/releases/')) throw new Error('source gate ran on target')",
                          `const file = Bun.file(${JSON.stringify(path.join(paths.runtimeRoot, 'operator-source-gate-runs'))})`,
                          "await Bun.write(file, ((await file.exists()) ? await file.text() : '') + 'ran\\n')",
                        ].join(';'),
                ],
                phase: 'validate',
                dependsOn: [],
                execution:
                  input.sourceGate || input.refuseGateWhen ? 'source' : undefined,
              }
            : {
                executable: 'printf',
                args: ['service gate\n'],
                phase: 'validate',
                dependsOn: [],
                execution: undefined,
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
  const supervisor = input.supervisedProcesses
    ? `{
    id: 'loopback-supervisor',
    capabilities: { targetBindingHandoff: true },
    inspect: async (context) => {
      const state = Bun.file(loopbackJoin(context.stateRoot, 'runtime/loopback-processes.json'));
      return (await state.exists()) ? await state.json() : {};
    },
    plan: async (_context, activation) => ({
      'service-api': activation.selectedProcesses.includes('service-api')
        ? { action: 'reconcile', reason: 'target-binding-change' }
        : { action: 'skip', reason: 'unselected' },
    }),
    activate: async (context, activation) => {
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
      await Bun.write(loopbackJoin(context.stateRoot, 'runtime/loopback-processes.json'), JSON.stringify(after));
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
  return `${input.supervisedProcesses ? "import { join as loopbackJoin } from 'node:path';\n" : ''}import { defineReleaseProject } from ${JSON.stringify(releaseSource)};

export const project = defineReleaseProject({
  ...${JSON.stringify(repositoryDeclaration(projectDeclaration(paths, input)), null, 2)},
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
  processMode: 'supervisor' | 'filesystem',
): string {
  return `import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { defineReleaseDeployConfig, runReleaseProjectCommand } from ${JSON.stringify(releaseSource)};
import { project } from './project';

const root = (() => {
  const contextFile = path.join(import.meta.dir, 'release-launcher-context.json');
  if (existsSync(contextFile)) {
    const context = JSON.parse(readFileSync(contextFile, 'utf8'));
    if (typeof context?.runtimeRoot === 'string') {
      return path.resolve(context.runtimeRoot, '../..');
    }
  }
  const envNodeRoot = Bun.env.DEVKIT_NODE_ROOT;
  if (envNodeRoot && existsSync(path.join(envNodeRoot, 'etc/stitchdevkit/node-profile.json'))) {
    return path.dirname(envNodeRoot);
  }
  let cursor = import.meta.dir;
  while (true) {
    if (existsSync(path.join(cursor, 'node/etc/stitchdevkit/node-profile.json'))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return path.dirname(Bun.env.DEVKIT_NODE_ROOT ?? path.resolve(import.meta.dir, '../..'));
})();
const projectRoot = path.join(root, 'project');
const nodeRoot = path.join(root, 'node');
/*
 * This runner is the loopback node's, however it was started (the SSH stand-in, or the launcher of
 * a local release the test ran in its own process): it reads that node's profiles, never the
 * machine's or the test run's.
 */
Bun.env.DEVKIT_NODE_ROOT = nodeRoot;
await runReleaseProjectCommand({
  declaration: {
    releaseDeployConfig: defineReleaseDeployConfig({
      project,
      projectRoot,
      artifactRoot: path.join(projectRoot, '.release-artifacts'),
      runnerEntrypoint: path.join(projectRoot, 'scripts/runner.ts'),
    }),
  },
  projectRoot,
  node: { targetRoot: nodeRoot },
  args: [
    ...Bun.argv.slice(2),
    '--process-mode',
    ${JSON.stringify(processMode)},
  ],
});
`;
}

async function executable(file: string, content: string): Promise<string> {
  await writeFile(file, content);
  await chmod(file, 0o755);
  return file;
}

const LOOPBACK_TEMPLATE_META_FILE = '.loopback-template.json';
const LOOPBACK_UPSTREAM_PLACEHOLDER = '__LOOPBACK_UPSTREAM_URL__';
const LOOPBACK_TEMPLATE_HOLD_LIMIT_MS = 60_000;

const LoopbackTemplateMetaSchema = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  projectConfig: z.string().min(1),
  repoConfig: z.string().min(1),
});

interface LoopbackTemplate {
  dir: string;
  sha: string;
  projectConfig: string;
  repoConfig: string;
}

const loopbackTemplates = new Map<string, Promise<LoopbackTemplate>>();
let loopbackHostSelfBytes: Promise<Buffer> | null = null;

async function writeLoopbackProjectFiles(
  projectRoot: string,
  releaseSource: string,
  paths: HostPaths,
  input: LoopbackDeployFixtureInput,
): Promise<void> {
  await mkdir(path.join(projectRoot, 'scripts'), { recursive: true });
  await Promise.all([
    writeFile(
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
    ),
    writeFile(path.join(projectRoot, 'bun.lock'), 'loopback-lock\n'),
    writeFile(
      path.join(projectRoot, '.gitignore'),
      '.env\n.release-artifacts\nbuild-output\nnode_modules\nsite\n',
    ),
    /*
     * The consumer declares which repository it is, because the engine seals that
     * key into the runtime manifest and refuses a release that cannot say it. This
     * fixture is a real consumer checkout driven through a real release, so the file
     * belongs to the checkout rather than to the release root.
     */
    writeFile(
      path.join(projectRoot, '.passport.json'),
      `${JSON.stringify(
        { schemaVersion: 1, identity: { repositoryId: 'owner/loopback-consumer' } },
        null,
        2,
      )}\n`,
    ),
    writeFile(
      path.join(projectRoot, 'scripts/build.ts'),
      `${input.artifactDelivery || input.producerBuild ? "if (process.cwd().includes('/loopback-primary-production/releases/')) throw new Error('receiver build ran');\n" : ''}await Bun.write('build-output', 'built');\n${input.producerBuild ? "for (const name of ['a.txt', 'b.txt', 'big.bin']) await Bun.write('site/' + name, Bun.file('content/' + name));\nawait Bun.write('site/built-at.txt', process.cwd() + '\\n');\n" : ''}`,
    ),
    writeFile(
      path.join(projectRoot, 'scripts/project.ts'),
      projectSource(releaseSource, paths, input),
    ),
    writeFile(
      path.join(projectRoot, 'scripts/runner.ts'),
      runnerSource(
        releaseSource,
        input.supervisedProcesses ? 'supervisor' : 'filesystem',
      ),
    ),
  ]);
  if (input.producerBuild) {
    await mkdir(path.join(projectRoot, 'content'), { recursive: true });
    await Promise.all([
      writeFile(path.join(projectRoot, 'content/a.txt'), 'first page\n'),
      writeFile(path.join(projectRoot, 'content/b.txt'), 'second page\n'),
      writeFile(path.join(projectRoot, 'content/big.bin'), Buffer.alloc(2_000_000, 7)),
    ]);
  }
}

async function buildLoopbackTemplate(
  scratch: string,
  releaseSource: string,
  input: LoopbackDeployFixtureInput,
): Promise<void> {
  const projectRoot = path.join(scratch, 'project');
  const upstreamRoot = path.join(scratch, 'upstream.git');
  const repoRoot = path.join(scratch, 'repo.git');
  const placeholderPaths: HostPaths = {
    repositoryRoot: repoRoot,
    runtimeRoot: path.join(scratch, 'apps', 'loopback-primary-production'),
    environmentFile: path.join(scratch, 'etc', 'env'),
  };
  await writeLoopbackProjectFiles(projectRoot, releaseSource, placeholderPaths, input);
  await Promise.all([
    git(projectRoot, 'init', '-b', 'main'),
    git(scratch, 'init', '--bare', '--initial-branch=main', upstreamRoot),
  ]);
  await appendFile(
    path.join(projectRoot, '.git', 'config'),
    `[user]\n\temail = loopback@example.com\n\tname = Loopback Release\n[remote "origin"]\n\turl = ${upstreamRoot}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );
  await git(projectRoot, 'add', '.');
  await git(projectRoot, 'commit', '-m', 'loopback consumer');
  await git(projectRoot, 'push', '-u', 'origin', 'main');
  await cp(upstreamRoot, repoRoot, { recursive: true });
  await appendFile(
    path.join(repoRoot, 'config'),
    `[remote "origin"]\n\turl = ${upstreamRoot}\n`,
  );
  const sha = (
    await readFile(path.join(projectRoot, '.git', 'refs', 'heads', 'main'), 'utf8')
  ).trim();
  if (!/^[0-9a-f]{40}$/.test(sha))
    throw new Error(`Unexpected loopback HEAD SHA: ${sha}`);
  const projectConfigPath = path.join(projectRoot, '.git', 'config');
  const repoConfigPath = path.join(repoRoot, 'config');
  const [rawProjectConfig, rawRepoConfig] = await Promise.all([
    readFile(projectConfigPath, 'utf8'),
    readFile(repoConfigPath, 'utf8'),
  ]);
  const targetUrl = `url = ${upstreamRoot}`;
  if (!rawProjectConfig.includes(targetUrl))
    throw new Error(`Expected remote origin url in ${projectConfigPath}`);
  if (!rawRepoConfig.includes(targetUrl))
    throw new Error(`Expected remote origin url in ${repoConfigPath}`);
  const projectConfig = rawProjectConfig.replace(
    targetUrl,
    () => `url = ${LOOPBACK_UPSTREAM_PLACEHOLDER}`,
  );
  const repoConfig = rawRepoConfig.replace(
    targetUrl,
    () => `url = ${LOOPBACK_UPSTREAM_PLACEHOLDER}`,
  );
  await Promise.all([
    writeFile(projectConfigPath, projectConfig),
    writeFile(repoConfigPath, repoConfig),
    writeFile(
      path.join(scratch, LOOPBACK_TEMPLATE_META_FILE),
      JSON.stringify({ sha, projectConfig, repoConfig }),
    ),
  ]);
}

function loopbackTemplate(
  releaseSource: string,
  input: LoopbackDeployFixtureInput,
): Promise<LoopbackTemplate> {
  const variant = JSON.stringify({ releaseSource, input });
  const existing = loopbackTemplates.get(variant);
  if (existing) return existing;
  const promise = (async () => {
    loopbackHostSelfBytes ??= readFile(path.join(import.meta.dir, 'loopback-host.ts'));
    const selfBytes = await loopbackHostSelfBytes;
    const key = createHash('sha256')
      .update('loopback-host-template-v1\0')
      .update(selfBytes)
      .update('\0')
      .update(variant)
      .digest('hex')
      .slice(0, 16);
    const dir = path.join(
      os.tmpdir(),
      `devkit-loopback-host-template-${process.getuid?.() ?? 'shared'}`,
      `template-${key}`,
    );
    await publishOnce(
      dir,
      (scratch) => buildLoopbackTemplate(scratch, releaseSource, input),
      LOOPBACK_TEMPLATE_HOLD_LIMIT_MS,
    );
    const meta = LoopbackTemplateMetaSchema.parse(
      JSON.parse(await readFile(path.join(dir, LOOPBACK_TEMPLATE_META_FILE), 'utf8')),
    );
    return { dir, ...meta };
  })().catch((error: unknown) => {
    loopbackTemplates.delete(variant);
    throw error;
  });
  loopbackTemplates.set(variant, promise);
  return promise;
}

export async function createLoopbackDeployFixture(
  input: LoopbackDeployFixtureInput = {},
): Promise<LoopbackDeployFixture> {
  const { lifetime = 'test', ...templateInput } = input;
  const root = await (lifetime === 'file' ? fileTempRoot : tempRoot)(
    'devkit-deploy-loopback-',
  );
  const projectRoot = path.join(root, 'project');
  const upstreamRoot = path.join(root, 'upstream.git');
  const binRoot = path.join(root, 'bin');
  const [loopbackNode, releaseSource] = await Promise.all([
    stageLoopbackNode({ root, binRoot }),
    bundledEngine(),
  ]);
  const { nodeRoot, answer } = loopbackNode;
  const paths: HostPaths = {
    repositoryRoot: answer.facts.repositoryRoot,
    runtimeRoot: answer.deploymentRoot,
    environmentFile: answer.facts.environmentFile,
  };
  await Promise.all([
    mkdir(path.dirname(paths.environmentFile), { recursive: true }),
    mkdir(path.dirname(paths.repositoryRoot), { recursive: true }),
    mkdir(binRoot, { recursive: true }),
  ]);

  /* Source-gate fixtures embed `paths.runtimeRoot` in the gate command itself for exact digest binding. */
  const canUseTemplate = !(
    templateInput.sourceGate &&
    !templateInput.failGate &&
    !templateInput.refuseGateWhen
  );
  let sha: string;
  let ssh: string;
  let bash: string;
  let scp: string;
  if (canUseTemplate) {
    const template = await loopbackTemplate(releaseSource, templateInput);
    const [, , , , sshFile, bashFile, scpFile] = await Promise.all([
      cp(path.join(template.dir, 'project'), projectRoot, { recursive: true }),
      cp(path.join(template.dir, 'upstream.git'), upstreamRoot, { recursive: true }),
      cp(path.join(template.dir, 'repo.git'), paths.repositoryRoot, { recursive: true }),
      writeFileExactMode(paths.environmentFile, 'LOOPBACK=true\n', { mode: 0o600 }),
      executable(path.join(binRoot, 'ssh'), sshStandIn(nodeRoot, binRoot)),
      executable(path.join(binRoot, 'node-bash'), bashStandIn(nodeRoot)),
      executable(path.join(binRoot, 'scp'), STAND_IN_SCP),
      executable(path.join(binRoot, 'systemd-run'), SYSTEMD_RUN),
    ]);
    await Promise.all([
      writeFile(
        path.join(projectRoot, '.git', 'config'),
        template.projectConfig.replace(LOOPBACK_UPSTREAM_PLACEHOLDER, () => upstreamRoot),
      ),
      writeFile(
        path.join(paths.repositoryRoot, 'config'),
        template.repoConfig.replace(LOOPBACK_UPSTREAM_PLACEHOLDER, () => upstreamRoot),
      ),
    ]);
    sha = template.sha;
    ssh = sshFile;
    bash = bashFile;
    scp = scpFile;
  } else {
    await writeFileExactMode(paths.environmentFile, 'LOOPBACK=true\n', { mode: 0o600 });
    await writeLoopbackProjectFiles(projectRoot, releaseSource, paths, input);
    const [, , sshFile, bashFile, scpFile] = await Promise.all([
      git(projectRoot, 'init', '-b', 'main'),
      git(root, 'init', '--bare', '--initial-branch=main', upstreamRoot),
      executable(path.join(binRoot, 'ssh'), sshStandIn(nodeRoot, binRoot)),
      executable(path.join(binRoot, 'node-bash'), bashStandIn(nodeRoot)),
      executable(path.join(binRoot, 'scp'), STAND_IN_SCP),
      executable(path.join(binRoot, 'systemd-run'), SYSTEMD_RUN),
    ]);
    await appendFile(
      path.join(projectRoot, '.git', 'config'),
      `[user]\n\temail = loopback@example.com\n\tname = Loopback Release\n[remote "origin"]\n\turl = ${upstreamRoot}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    );
    await git(projectRoot, 'add', '.');
    await git(projectRoot, 'commit', '-m', 'loopback consumer');
    await git(projectRoot, 'push', '-u', 'origin', 'main');
    await cp(upstreamRoot, paths.repositoryRoot, { recursive: true });
    await appendFile(
      path.join(paths.repositoryRoot, 'config'),
      `[remote "origin"]\n\turl = ${upstreamRoot}\n`,
    );
    sha = (
      await readFile(path.join(projectRoot, '.git', 'refs', 'heads', 'main'), 'utf8')
    ).trim();
    if (!/^[0-9a-f]{40}$/.test(sha))
      throw new Error(`Unexpected loopback HEAD SHA: ${sha}`);
    ssh = sshFile;
    bash = bashFile;
    scp = scpFile;
  }
  const artifactRoot = path.join(projectRoot, '.release-artifacts');
  const operatorStateRoot = path.join(root, 'operator-state');
  return {
    root,
    runtimeRoot: paths.runtimeRoot,
    nodeRoot,
    registryFile: answer.facts.productReleaseRegistryFile,
    bind: loopbackNode.bind,
    node: loopbackNode.node,
    projectRoot,
    artifactRoot,
    operatorStateRoot,
    sha,
    config: defineReleaseDeployConfig({
      project: boundReleaseProject({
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
      operatorStateRoot,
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
    executables: { ssh, scp, bash, gh: 'gh' },
  };
}
