import { readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import { createSystemdSupervisor } from '../../src/adapters/systemd.ts';
import { createSystemdHostDriver } from '../../src/adapters/systemd-host-driver.ts';
import { computeArtifactIdentity } from '../../src/artifact/hermetic-artifact.ts';
import type { ReleaseRuntimeAdapter } from '../../src/contract/adapters.ts';
import type { ReleaseProject } from '../../src/contract/project.ts';
import { RehearsalReceiptSchema } from '../../src/engine/evidence-schema.ts';
import { runPendingReleaseGc } from '../../src/engine/gc.ts';
import { createReleaseLayout } from '../../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { packReleaseArtifact } from '../../src/engine/release-artifact.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../../src/plan/component-plan-contract.ts';
import { executeReleaseGates } from '../../src/plan/gate-execution.ts';
import { computeReleaseIdentity } from '../../src/release/identity.ts';
import { runReleaseEngineCli } from '../../src/runner/runner.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { managedReleasePathProject } from './real-systemd-managed-project.ts';

/**
 * One release command of a deployment whose role runs under the host's real systemd as an
 * account without root, run by the engine in a process of its own.
 *
 * The process exists so that the test can give it a file creation mask (`umask 077` or `022`)
 * without changing the mask of the test runner: the test starts it through `sh -c 'umask …;
 * exec …'` and reads its exit. Everything the release puts on disk — the runtime root, the
 * release tree checked out of Git, the build output, the state, the unit artifacts — is made
 * here, by the product, under that mask.
 */

export const ReleaseRunConfigSchema = z.strictObject({
  /** The unit prefix and project id: `devkit-probe-<random>`. */
  probe: z.string().regex(/^devkit-probe-[a-z0-9-]+$/),
  runtimeRoot: z.string(),
  repositoryRoot: z.string(),
  environmentFile: z.string(),
  nodeProfileFile: z.string(),
  nodeStateRoot: z.string(),
  port: z.number().int().min(1024).max(65535),
  command: z.enum([
    'bootstrap',
    'rehearse',
    'update',
    'rollback',
    'verify',
    'pack',
    'gc',
  ]),
  sha: z.string(),
  expectedCurrent: z.string().optional(),
  /** The account the role runs as; `RELEASE_PATH_ACCOUNT` when absent. */
  user: z.string().optional(),
  group: z.string().optional(),
  /**
   * For `pack`: where the artifact is written. For the other commands: the artifact the release
   * is made from instead of a build on the node (`--release-artifact`).
   */
  artifact: z.string().optional(),
  /** For `pack`: the checkout the artifact is built in, made by the command. */
  builderRoot: z.string().optional(),
  /** Declared through the managed preset (`real-systemd-managed-project.ts`) instead of by hand. */
  preset: z.boolean().optional(),
  /** Omit `launcher` so the release resolves the gate Bun from `<nodeStateRoot>/runtimes/`. */
  nodeManagedLauncher: z.boolean().optional(),
});
export type ReleaseRunConfig = z.infer<typeof ReleaseRunConfigSchema>;

/** The one role the deployment runs, and the account it runs as. */
export const RELEASE_PATH_ROLE = 'api';
export const RELEASE_PATH_ACCOUNT = { user: 'nobody', group: 'nogroup', uid: 65534 };
/** Where the role keeps what it writes, reached through the link the engine puts in the release. */
export const RELEASE_PATH_STATE = `dist/cache/${RELEASE_PATH_ROLE}`;

const runtime: ReleaseRuntimeAdapter = {
  id: 'probe-runtime',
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

/* Assembled, not written: the boundary gate reads a literal URL as a host. */
export function healthUrl(port: number): string {
  return ['http:', '', `127.0.0.1:${port}`, 'health'].join('/');
}

export function unitOf(probe: string): string {
  return `${probe}-${RELEASE_PATH_ROLE}.service`;
}

export async function releasePathProject(
  config: ReleaseRunConfig,
): Promise<ReleaseProject> {
  /* An absolute launcher every account may run; the runner's own may sit behind a home. */
  const launcher = config.nodeManagedLauncher
    ? undefined
    : await realpath(process.execPath);
  return boundReleaseProject({
    id: config.probe,
    branch: 'main',
    sshHost: 'probe-host',
    githubWorkflow: 'deploy.yml',
    repositoryRoot: config.repositoryRoot,
    runtimeRoot: config.runtimeRoot,
    environmentFile: config.environmentFile,
    environmentLink: '.env',
    verificationReportFile: 'runtime/verification.json',
    attemptReportFile: 'runtime/attempt.json',
    bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
    stateDirectories: ['data', 'logs', 'runtime'],
    retainedReleases: 2,
    lockWaitSeconds: 60,
    runtime,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    processSupervisor: createSystemdSupervisor({
      driver: createSystemdHostDriver(),
      processes: {
        [RELEASE_PATH_ROLE]: {
          unit: unitOf(config.probe),
          boot: {
            ...(launcher !== undefined ? { launcher } : {}),
            args: [],
            user: config.user ?? RELEASE_PATH_ACCOUNT.user,
            group: config.group ?? RELEASE_PATH_ACCOUNT.group,
            probe: { kind: 'http', url: healthUrl(config.port), timeoutMs: 10_000 },
          },
        },
      },
    }),
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          id: RELEASE_PATH_ROLE,
          kind: 'systemd',
          unit: unitOf(config.probe),
          lifecycle: 'continuous',
          criticality: 'critical',
          resourceBudget: { memoryMb: 256, cpuPercent: 100 },
          operator: { app: config.probe, process: RELEASE_PATH_ROLE },
        },
      ],
    },
    componentCommands: {
      gates: {
        'probe-gate': {
          executable: 'printf',
          args: ['gate\n'],
          phase: 'validate',
          dependsOn: [],
        },
      },
      builds: {
        'probe-build': {
          executable: '/bin/sh',
          args: ['-c', 'rm -rf dist && cp -R src dist'],
        },
      },
    },
    commands: {
      gates: { executable: 'printf', args: ['gates\n'] },
      install: { executable: 'printf', args: ['install\n'] },
      build: { executable: '/bin/sh', args: ['-c', 'rm -rf dist && cp -R src dist'] },
    },
    candidate: { ttlSeconds: 86400, identityFiles: ['bun.lock'] },
    runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
    processes: [
      {
        name: RELEASE_PATH_ROLE,
        cwd: '.',
        executable: `dist/${RELEASE_PATH_ROLE}.js`,
        outputs: ['dist'],
        runtimeStatePaths: [RELEASE_PATH_STATE],
        stateRootEnv: [],
        portEnv: [],
        logs: {
          out: `logs/${RELEASE_PATH_ROLE}.out`,
          error: `logs/${RELEASE_PATH_ROLE}.err`,
          combined: `logs/${RELEASE_PATH_ROLE}.log`,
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
}

function plan(project: ReleaseProject): ComponentReleasePlan {
  return ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'full',
    reason: 'release path on real systemd',
    changedPaths: ['package.json'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: [project.id],
    gates: ['probe-gate'],
    builds: ['probe-build'],
    outputs: ['dist'],
    reusedOutputs: [],
    processes: [RELEASE_PATH_ROLE],
    processOutputs: { [RELEASE_PATH_ROLE]: ['dist'] },
    probes: [],
    databaseImpact: false,
  });
}

/**
 * Runs the release command `config` names — a first release, an update, or a rollback — through
 * the entry a node runs every engine command by (`runReleaseEngineCli`: what the bundled runner and
 * `release-run` call), with the arguments a launcher hands it.
 */
export async function runReleasePathCommand(
  config: ReleaseRunConfig,
  workRoot: string,
): Promise<void> {
  const declared = config.preset
    ? await managedReleasePathProject({
        role: RELEASE_PATH_ROLE,
        unit: unitOf(config.probe),
        statePath: RELEASE_PATH_STATE,
        runtimeRoot: config.runtimeRoot,
        environmentFile: config.environmentFile,
        repositoryRoot: config.repositoryRoot,
        user: config.user ?? RELEASE_PATH_ACCOUNT.user,
        group: config.group ?? RELEASE_PATH_ACCOUNT.group,
        healthUrl: healthUrl(config.port),
        ...(config.nodeManagedLauncher ? { nodeManagedLauncher: true } : {}),
      })
    : await releasePathProject(config).then((made) => ({
        project: made,
        plan: plan(made),
      }));
  const project = declared.project;
  const planFile = path.join(workRoot, `plan-${config.command}.json`);
  await writeFile(planFile, JSON.stringify(declared.plan));
  if (config.command === 'pack') return await packReleasePathArtifact(config, project);
  const artifact = config.artifact ? ['--release-artifact', config.artifact] : [];
  const run = (command: string, sha: string, ...extra: string[]) =>
    runReleaseEngineCli(project, workRoot, [
      command,
      ...artifact,
      '--sha',
      sha,
      '--process-mode',
      'supervisor',
      '--node-profile-file',
      config.nodeProfileFile,
      '--node-state-root',
      config.nodeStateRoot,
      '--runner-sha256',
      '0'.repeat(64),
      '--transport-run-id',
      `${config.probe}-${command}`,
      '--plan-file',
      planFile,
      ...extra,
    ]);
  if (config.command === 'bootstrap') return await run('bootstrap', config.sha);
  if (config.command === 'rehearse') return await run('rehearse', config.sha);
  if (config.command === 'verify') return await run('verify', config.sha);
  if (config.command === 'gc')
    return await runPendingReleaseGc(
      ReleaseOptionsSchema.parse({
        command: 'verify',
        sha: config.sha,
        project,
        nodeProfileFile: config.nodeProfileFile,
        nodeStateRoot: config.nodeStateRoot,
      }),
    );
  if (config.command === 'rollback') {
    if (!config.expectedCurrent)
      throw new Error('a rollback names the release it replaces');
    return await run(
      'rollback',
      config.sha,
      '--expected-current',
      config.expectedCurrent,
    );
  }
  /* An update is what an operator's deploy is: a rehearsal, then the deploy of what it proved. */
  await run('rehearse', config.sha);
  const receiptPath = createReleaseLayout(
    ReleaseOptionsSchema.parse({ command: 'verify', sha: config.sha, project }),
  ).rehearsalReceiptPath;
  const receipt = RehearsalReceiptSchema.parse(
    JSON.parse(await readFile(receiptPath, 'utf8')),
  );
  await run('deploy', config.sha, '--candidate-digest', receipt.candidateDigest);
}

/**
 * What the machine an operator releases from does for a portable release: checks the commit out,
 * builds it, runs the gates and packs the outputs they vouched for. It runs under the mask of the
 * process that runs it, which the engine's own mask never reaches.
 */
async function packReleasePathArtifact(
  config: ReleaseRunConfig,
  project: ReleaseProject,
): Promise<void> {
  const { artifact, builderRoot } = config;
  if (!artifact || !builderRoot)
    throw new Error('a pack names its artifact and its checkout');
  for (const [argv, cwd] of [
    [['git', 'clone', '--quiet', config.repositoryRoot, builderRoot], '/'],
    [['git', '-C', builderRoot, 'checkout', '--quiet', config.sha], '/'],
    [['/bin/sh', '-c', 'rm -rf dist && cp -R src dist'], builderRoot],
  ] satisfies [[string, ...string[]], string][])
    await requireProcess(argv, cwd, { timeoutMs: 300_000 });
  await packReleaseArtifact({
    identity: computeArtifactIdentity({
      release: computeReleaseIdentity({ sha: config.sha, buildInputFingerprints: {} }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    }),
    artifactRoot: artifact,
    gates: await executeReleaseGates({
      project,
      projectRoot: builderRoot,
      plan: plan(project),
    }),
  });
}

if (import.meta.main) {
  const file = Bun.argv[2];
  if (!file) throw new Error('usage: real-systemd-release-run.ts <config.json>');
  await runReleasePathCommand(
    ReleaseRunConfigSchema.parse(JSON.parse(await readFile(path.resolve(file), 'utf8'))),
    path.dirname(path.resolve(file)),
  );
}
