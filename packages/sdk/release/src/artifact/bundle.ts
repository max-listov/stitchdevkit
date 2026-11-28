import { chmod, copyFile, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RELEASE_ARTIFACT_DIRECTORY } from '../../../src/accountability/schemas.ts';
import {
  fileSha256,
  isMissing,
  lstatOrNull,
  readDirentsOrEmpty,
} from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { buildRuntimeProgram, runtimeArtifactFiles } from '../runtime/artifact.ts';
import { LauncherContextSchema } from './launcher-evidence.ts';

/** Subdirectory under `.release-artifacts` holding per-runner deployment bundles. */
export const RELEASE_ARTIFACT_DEPLOYMENTS_DIRECTORY = 'deployments';

/** `child` is below `parent`, by the two paths as written; neither is resolved. */
export function isStrictlyInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** `candidate` is `target` or one of its ancestors, by the two paths as written. */
export function isSameOrAncestor(candidate: string, target: string): boolean {
  return candidate === target || isStrictlyInside(candidate, target);
}

/**
 * Verify that a runner entrypoint written inside the project root does not leave it through a
 * symlink (on the file itself or on an ancestor directory).
 *
 * The question is whether the path lies about where it is. An entrypoint written outside the
 * project root does not: whether a configuration may name one is the rule of
 * `defineReleaseDeployConfig`, and a configuration built without it (a control-plane runner staged
 * from the package's own files) names its entrypoint in the open.
 */
export async function assertRunnerEntrypointInsideProject(
  projectRoot: string,
  runnerEntrypoint: string,
): Promise<void> {
  if (!isStrictlyInside(path.resolve(projectRoot), path.resolve(runnerEntrypoint)))
    return;
  const status = await lstatOrNull(runnerEntrypoint);
  if (!status) return;
  const realRoot = await realpath(projectRoot);
  let realEntrypoint: string;
  try {
    realEntrypoint = await realpath(runnerEntrypoint);
  } catch (error) {
    if (isMissing(error) && status.isSymbolicLink()) {
      throw new Error(
        `Release runner entrypoint is a broken symbolic link: ${runnerEntrypoint}`,
        { cause: error },
      );
    }
    throw error;
  }
  if (!isStrictlyInside(realRoot, realEntrypoint)) {
    throw new Error(
      `Release runner entrypoint resolves outside the project root: ${runnerEntrypoint}`,
    );
  }
}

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

async function resolveThroughExistingAncestor(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    const entry = await lstatOrNull(current);
    if (entry !== null) {
      try {
        return path.join(await realpath(current), ...missing.reverse());
      } catch (error) {
        if (isMissing(error) && entry.isSymbolicLink()) {
          throw new Error(
            `Release artifact root traverses a broken symbolic link: ${current}`,
            { cause: error },
          );
        }
        throw error;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return path.join(current, ...missing.reverse());
    missing.push(path.basename(current));
    current = parent;
  }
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

export async function assertArtifactRootSafe(config: ReleaseDeployConfig): Promise<void> {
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
  const realProjectRoot = await resolveThroughExistingAncestor(resolvedProjectRoot);
  const realArtifactRoot = await resolveThroughExistingAncestor(resolvedArtifactRoot);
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
  config: ReleaseDeployConfig,
  releaseSha?: string,
): Promise<void> {
  await assertRunnerEntrypointInsideProject(config.projectRoot, config.runnerEntrypoint);
  await assertArtifactRootSafe(config);
  await cleanArtifactRoot(config.artifactRoot);
  await mkdir(config.artifactRoot, { recursive: true });
  await buildRuntimeProgram({
    entrypoint: config.runnerEntrypoint,
    root: config.artifactRoot,
    entry: 'release-runner.js',
  });

  const launcherPath = path.join(config.artifactRoot, 'release-launcher.sh');
  await copyFile(path.join(import.meta.dir, 'release-launcher.sh'), launcherPath);
  await chmod(launcherPath, 0o755);
  // Keep this independent compilation outside the calling runtime: covered Bun
  // workers cannot safely rebuild the modules they are currently executing.
  await runStageCommand({
    command: 'bun',
    args: [
      Bun.resolveSync('../runtime/artifact-cli.js', import.meta.dir),
      Bun.resolveSync('./launcher-guardian.js', import.meta.dir),
      config.artifactRoot,
      'release-launcher-guardian.js',
    ],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  await writeFile(
    path.join(config.artifactRoot, 'release-launcher-context.json'),
    JSON.stringify(
      LauncherContextSchema.parse({
        schema: 'release-launcher-context/v1',
        runtimeRoot: releaseRuntimeRoot(config.project),
        lockWaitSeconds: config.project.lockWaitSeconds,
        observation: resolveReleaseObservationIdentity(config.project),
      }),
    ),
  );
  /*
   * The artifact names the release it belongs to. HEAD is only a default for
   * the consumer's own artifact build; a snapshot release is not HEAD, so the
   * transport passes the exact sha it is releasing.
   */
  const sha =
    releaseSha ??
    (
      await runStageCommand({
        command: 'git',
        args: ['rev-parse', 'HEAD'],
        cwd: config.projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
  await writeFile(path.join(config.artifactRoot, 'release-sha'), `${sha}\n`);
  await writeArtifactChecksums(
    config.artifactRoot,
    await releaseArtifactFiles(config.artifactRoot),
  );
}
