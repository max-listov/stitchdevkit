import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RELEASE_ARTIFACT_DIRECTORY } from '../../../src/accountability/schemas.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { assertNoConsumerDevDeliveryForRelease } from '../../../src/consumer-dev-delivery.ts';
import { targetsRequireDarwinNative } from '../../../src/darwin-native-targets.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { lstatOrNull, readDirentsOrEmpty } from '../../../src/fs-presence.ts';
import { resolveThroughExistingAncestor } from '../../../src/path-ancestor.ts';
import { buildOnceUnderHold, publishByRename } from '../../../src/process-hold.ts';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject, RepositoryReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { boundReleaseRunnerProgram } from '../runner/release-runner-program.ts';
import {
  buildRuntimeProgram,
  copyRuntimeProgram,
  runtimeArtifactFiles,
  verifyRuntimeProgram,
} from '../runtime/artifact.ts';
import { LauncherContextSchema } from './launcher-evidence.ts';
import { isSameOrAncestor, isStrictlyInside } from './project-containment.ts';

/** Subdirectory under `.release-artifacts` holding per-runner deployment bundles. */
export const RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY = 'deployments';

async function cleanArtifactRoot(artifactRoot: string): Promise<void> {
  if (path.basename(artifactRoot) !== RELEASE_ARTIFACT_DIRECTORY) {
    await rm(artifactRoot, { recursive: true, force: true });
    return;
  }
  const status = await lstatOrNull(artifactRoot);
  if (!status) return;
  if (!status.isDirectory()) {
    await rm(artifactRoot, { recursive: true, force: true });
    return;
  }
  const entries = await readDirentsOrEmpty(artifactRoot);
  await Promise.all(
    entries
      .filter((entry) => entry.name !== RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY)
      .map((entry) =>
        rm(path.join(artifactRoot, entry.name), { recursive: true, force: true }),
      ),
  );
}

async function assertNoSymlinkSegmentsBelow(root: string, target: string): Promise<void> {
  const segments = path.relative(root, target).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const entry = await lstatOrNull(current);
    if (entry === null) return;
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Release artifact root cannot traverse or be a symbolic link: ${current}`,
      );
    }
  }
}

export async function assertArtifactRootSafe(
  config: ReleaseDeployConfig<RepositoryReleaseProject>,
): Promise<void> {
  const resolvedProjectRoot = path.resolve(config.projectRoot);
  const resolvedArtifactRoot = path.resolve(resolvedProjectRoot, config.artifactRoot);
  const deploymentsRoot = path.join(
    resolvedProjectRoot,
    RELEASE_ARTIFACT_DIRECTORY,
    RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY,
  );
  if (isSameOrAncestor(resolvedArtifactRoot, resolvedProjectRoot)) {
    throw new Error(
      `Release artifact root cannot be the project root or an ancestor of it: ${config.artifactRoot}`,
    );
  }
  if (resolvedArtifactRoot === deploymentsRoot) {
    throw new Error(
      `Release artifact root cannot be the shared deployments directory: ${config.artifactRoot}`,
    );
  }
  const targetEntry = await lstatOrNull(resolvedArtifactRoot);
  if (targetEntry?.isSymbolicLink()) {
    throw new Error(
      `Release artifact root cannot be a symbolic link: ${config.artifactRoot}`,
    );
  }
  const artifactAncestorOptions = {
    onBrokenSymlink: (symlinkPath: string, cause: unknown) =>
      new Error(
        `Release artifact root traverses a broken symbolic link: ${symlinkPath}`,
        {
          cause,
        },
      ),
  };
  const realProjectRoot = await resolveThroughExistingAncestor(
    resolvedProjectRoot,
    artifactAncestorOptions,
  );
  const realArtifactRoot = await resolveThroughExistingAncestor(
    resolvedArtifactRoot,
    artifactAncestorOptions,
  );
  const realDeploymentsRoot = path.join(
    realProjectRoot,
    RELEASE_ARTIFACT_DIRECTORY,
    RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY,
  );
  if (isSameOrAncestor(realArtifactRoot, realProjectRoot)) {
    throw new Error(
      `Release artifact root resolves to the project root or an ancestor of it: ${config.artifactRoot}`,
    );
  }
  if (realArtifactRoot === realDeploymentsRoot) {
    throw new Error(
      `Release artifact root cannot resolve to the shared deployments directory: ${config.artifactRoot}`,
    );
  }
  if (isStrictlyInside(resolvedProjectRoot, resolvedArtifactRoot)) {
    await assertNoSymlinkSegmentsBelow(resolvedProjectRoot, resolvedArtifactRoot);
    const relative = path.relative(resolvedProjectRoot, resolvedArtifactRoot);
    if (realArtifactRoot !== path.join(realProjectRoot, relative)) {
      throw new Error(
        `Release artifact root resolves through a symbolic link: ${config.artifactRoot}`,
      );
    }
    const ignored = await runStageCommand({
      command: 'git',
      args: [
        'check-ignore',
        '--quiet',
        '--no-index',
        path.join(relative, '.devkit-release-artifact-check'),
      ],
      cwd: config.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (ignored.exitCode !== 0) {
      throw new Error(
        `Release artifact root inside the project must be ignored by Git: ${config.artifactRoot}`,
      );
    }
    return;
  }
  /*
   * A root outside the project is judged by where it really is: not the project, not above it and
   * not inside it. A link among its ancestors is otherwise the operator's own layout — the system
   * temporary directory of a Mac is one — and names a directory that is theirs to give.
   */
  if (isStrictlyInside(realProjectRoot, realArtifactRoot)) {
    throw new Error(
      `Release artifact root resolves inside the project through a symbolic link: ${config.artifactRoot}`,
    );
  }
}

export async function writeArtifactChecksums(
  artifactRoot: string,
  names: string[],
): Promise<void> {
  const lines = await Promise.all(
    names.map(
      async (name) => `${await fileSha256(path.join(artifactRoot, name))}  ${name}`,
    ),
  );
  await writeFile(path.join(artifactRoot, 'checksums.sha256'), `${lines.join('\n')}\n`);
}

export async function releaseArtifactFiles(root: string): Promise<string[]> {
  return [
    ...(await runtimeArtifactFiles(root)),
    'release-launcher.sh',
    'release-sha',
    'release-launcher-context.json',
  ];
}

export async function releaseArtifactTransferFiles(root: string): Promise<string[]> {
  return [
    ...new Set((await releaseArtifactFiles(root)).map((name) => name.split('/')[0])),
  ]
    .filter((name): name is string => name !== undefined)
    .concat('checksums.sha256');
}

const LAUNCHER_GUARDIAN_ENTRY = 'release-launcher-guardian.js';
const launcherGuardians = new Map<boolean, Promise<string>>();

async function compileLauncherGuardianInto(
  root: string,
  cwd: string,
  darwinNative: boolean,
): Promise<void> {
  // Keep this independent compilation outside the calling runtime: covered Bun
  // workers cannot safely rebuild the modules they are currently executing.
  await runStageCommand({
    command: 'bun',
    args: [
      Bun.resolveSync('../runtime/artifact-cli.js', import.meta.dir),
      Bun.resolveSync('./launcher-guardian.js', import.meta.dir),
      root,
      LAUNCHER_GUARDIAN_ENTRY,
      '--minify',
      ...(darwinNative ? [] : ['--no-darwin-native']),
    ],
    cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
}

/**
 * The launcher guardian, built once per process (or once per isolated test run when the run owns
 * its scratch root): it is the package's own program and identical for every artifact written from
 * the same immutable source tree.
 */
function builtLauncherGuardian(cwd: string, darwinNative: boolean): Promise<string> {
  const existing = launcherGuardians.get(darwinNative);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    if (Bun.env.DEVKIT_TEST_SCRATCH_OWNED === '1') {
      const guardianEntry = Bun.resolveSync('./launcher-guardian.js', import.meta.dir);
      const artifactCli = Bun.resolveSync('../runtime/artifact-cli.js', import.meta.dir);
      const key = sha256Hex(
        [
          Bun.version,
          process.platform,
          process.arch,
          guardianEntry,
          artifactCli,
          'minify',
          darwinNative ? 'darwin-native' : 'no-darwin-native',
        ].join('\0'),
      ).slice(0, 16);
      const target = path.join(os.tmpdir(), `devkit-launcher-guardian-${key}`);
      const reuse = async () => {
        try {
          await verifyRuntimeProgram({ root: target, entry: LAUNCHER_GUARDIAN_ENTRY });
          return true;
        } catch {
          // tolerates: cache entry not yet published in this test run scratch.
          return false;
        }
      };
      await buildOnceUnderHold({
        hold: `${target}.hold`,
        reuse,
        build: async () => {
          const staging = `${target}.building-${process.pid}-${randomUUID()}`;
          await mkdir(staging, { recursive: true });
          try {
            await compileLauncherGuardianInto(staging, cwd, darwinNative);
            await publishByRename(staging, target);
          } catch (error) {
            await rm(staging, { recursive: true, force: true });
            throw error;
          }
        },
        holdLimitMs: STAGE_QUERY_TIMEOUT_MS + 60_000,
        expired: (holder) =>
          new Error(
            `launcher-guardian-build-hold-expired: ${target}.hold held by ${holder ?? 'unknown pid'}`,
          ),
      });
      return target;
    }
    /* Held for the life of the process; the run-scratch sweeper takes it once the process is gone. */
    const { root } = await acquireRunScratch({ prefix: 'launcher-guardian' });
    await compileLauncherGuardianInto(root, cwd, darwinNative);
    return root;
  })().catch((error: unknown) => {
    launcherGuardians.delete(darwinNative);
    throw error;
  });
  launcherGuardians.set(darwinNative, pending);
  return pending;
}

/**
 * Build the runner half of a release artifact: `release-runner.js`,
 * `release-launcher.sh`, `release-sha` and their checksums.
 *
 * It is deliberately not a launchable artifact. `release-plan.json` and
 * `source.bundle` describe one particular release and are produced by the
 * transport, which is what decides the plan; a launcher started against this
 * directory alone has no plan to execute. Consumers call this from their own
 * `bundle.ts` to prove the runner builds — running a release is `deploy`.
 */
export async function buildReleaseArtifact(
  config: ReleaseDeployConfig<ReleaseProject>,
  releaseSha?: string,
): Promise<void> {
  await assertNoConsumerDevDeliveryForRelease(config.projectRoot);
  const runner = await boundReleaseRunnerProgram(config);
  await assertArtifactRootSafe(config);
  await cleanArtifactRoot(config.artifactRoot);
  await mkdir(config.artifactRoot, { recursive: true });
  const darwinNative = targetsRequireDarwinNative(runner.targets);
  await buildRuntimeProgram({
    entrypoint: runner.entrypoint,
    ...(runner.files ? { files: runner.files, graphEntry: runner.graphRoot } : {}),
    ...(runner.targets === undefined ? {} : { targets: runner.targets }),
    root: config.artifactRoot,
    entry: 'release-runner.js',
    minify: true,
  });

  const launcherPath = path.join(config.artifactRoot, 'release-launcher.sh');
  const launcherContext = JSON.stringify(
    LauncherContextSchema.parse({
      schema: 'release-launcher-context/v1',
      runtimeRoot: releaseRuntimeRoot(config.project),
      lockWaitSeconds: config.project.lockWaitSeconds,
      observation: resolveReleaseObservationIdentity(config.project),
    }),
  );
  const [, guardianRoot] = await Promise.all([
    (async () => {
      await copyFile(path.join(import.meta.dir, 'release-launcher.sh'), launcherPath);
      await chmod(launcherPath, 0o755);
    })(),
    builtLauncherGuardian(config.projectRoot, darwinNative),
    writeFile(
      path.join(config.artifactRoot, 'release-launcher-context.json'),
      launcherContext,
    ),
    /*
     * The artifact names the release it belongs to. HEAD is only a default for
     * the consumer's own artifact build; a snapshot release is not HEAD, so the
     * transport passes the exact sha it is releasing.
     */
    (async () => {
      const sha =
        releaseSha ??
        (
          await runStageCommand({
            command: 'git',
            args: ['rev-parse', 'HEAD'],
            cwd: config.projectRoot,
            descendants: 'terminate-after-leader',
            timeoutMs: STAGE_QUERY_TIMEOUT_MS,
            output: {
              capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES },
              exit: 'require-zero',
            },
          })
        ).stdout;
      await writeFile(path.join(config.artifactRoot, 'release-sha'), `${sha}\n`);
    })(),
  ]);
  await copyRuntimeProgram({
    from: guardianRoot,
    root: config.artifactRoot,
    entry: LAUNCHER_GUARDIAN_ENTRY,
  });
  await writeArtifactChecksums(
    config.artifactRoot,
    await releaseArtifactFiles(config.artifactRoot),
  );
}
