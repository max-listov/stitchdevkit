import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, presenceOf } from '../../../src/fs-presence.ts';
import type { AppTreeSnapshot } from '../app/app-tree-snapshot.ts';
import {
  assertRunnerEntrypointInsideProject,
  isSameOrAncestor,
} from '../artifact/project-containment.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { canonicalRepositoryPath } from '../system/canonical-repository-path.ts';

/**
 * The release runner a project releases with, whichever form it keeps it in: a runner file of its
 * own, or nothing but a declaration, from which DevKit generates the runner.
 *
 * Everything that builds the runner (the artifact, the configuration a deploy compares with its
 * commit, the packaging a check proves, the digest a hosted gate attests) builds `entrypoint` with
 * `files`; everything that runs it again with other arguments (a check or a gate under the node's
 * run place) runs `invocation`; the graph a commit must hold starts at `graphRoot`. The generated
 * runner takes the canonical runner path in the declaration's directory, so the artifact root, the
 * release control plane (the runner's directory) and the usage stay what they are for a runner file.
 */
export interface ReleaseRunnerProgram {
  /** The path the bundler builds from; for a generated runner, a path that is not on disk. */
  entrypoint: string;
  /** The generated runner's source by `entrypoint`, for the bundler; absent for a runner file. */
  files?: Readonly<Record<string, string>>;
  /** The project file the runner's import graph starts at on disk: the runner file or the declaration. */
  graphRoot: string;
  /** What runs this runner again with other arguments: the runner file, or the `devkit release` program. */
  invocation: readonly string[];
  /** Declared release unit targets when present on the project (`productRelease.unit.targets`). */
  targets?: readonly string[];
}

/** What the runner is resolved from: a deploy configuration, or the part of one a command was given. */
export type ReleaseRunnerSource = Pick<
  ReleaseDeployConfig,
  'projectRoot' | 'runnerEntrypoint' | 'generatedRunner'
> & {
  project: Pick<RepositoryReleaseProject, 'candidate'> &
    Partial<Pick<RepositoryReleaseProject, 'productRelease'>>;
};

/**
 * The runner DevKit generates for a declaration: the body every project's own runner had, one call
 * of `runReleaseProjectCommand` with the declaration module and the project root next to it, and
 * what expanding a short declaration read of the repository, because the node it runs on holds the
 * runner and not the repository. It is a function of the paths and of that tree, so two builds of
 * one tree are the same bytes.
 */
export function generatedRunnerSource(input: {
  entrypoint: string;
  declaration: string;
  projectRoot: string;
  environment?: string | undefined;
  appTree?: AppTreeSnapshot | undefined;
}): string {
  const root =
    path
      .relative(path.dirname(input.entrypoint), input.projectRoot)
      .replaceAll('\\', '/') || '.';
  return [
    "import path from 'node:path';",
    "import { runReleaseProjectCommand } from 'stitchdevkit/release';",
    `import * as declaration from ${JSON.stringify(`./${path.basename(input.declaration)}`)};`,
    '',
    'await runReleaseProjectCommand({',
    '  declaration,',
    `  projectRoot: path.resolve(import.meta.dir, ${JSON.stringify(root)}),`,
    '  args: Bun.argv.slice(2),',
    ...(input.environment !== undefined
      ? [`  environment: ${JSON.stringify(input.environment)},`]
      : []),
    ...(input.appTree !== undefined
      ? [`  appTree: ${JSON.stringify(input.appTree)},`]
      : []),
    '  reportFailures: true,',
    '});',
    '',
  ].join('\n');
}

/** The runner of `source`, without asking the disk: what a command passes on and runs again. */
export function releaseRunnerProgram(source: ReleaseRunnerSource): ReleaseRunnerProgram {
  const targets = source.project.productRelease?.unit.targets;
  const targetFields = targets !== undefined ? { targets: [...targets] } : {};
  const generated = source.generatedRunner;
  if (!generated)
    return {
      entrypoint: source.runnerEntrypoint,
      graphRoot: source.runnerEntrypoint,
      invocation: [source.runnerEntrypoint],
      ...targetFields,
    };
  /* `defineReleaseDeployConfig` holds the declaration to the runner's directory, which the source imports it from. */
  return {
    entrypoint: source.runnerEntrypoint,
    files: {
      [source.runnerEntrypoint]: generatedRunnerSource({
        entrypoint: source.runnerEntrypoint,
        declaration: generated.declaration,
        projectRoot: source.projectRoot,
        environment: generated.environment,
        appTree: generated.appTree,
      }),
    },
    graphRoot: generated.declaration,
    invocation: [generated.program],
    ...targetFields,
  };
}

/**
 * The command line that runs a runner again with `args`. A compiled executable is its own program
 * (its entry lives in `$bunfs`), so it is started without a script; any other runner is the script
 * or program its invocation names, run by the same Bun.
 */
export function rerunArgv(
  execPath: string,
  invocation: readonly string[],
  args: readonly string[],
): [string, ...string[]] {
  return invocation.some((part) => part.includes('$bunfs'))
    ? [execPath, ...args]
    : [execPath, '--no-env-file', ...invocation, ...args];
}

/**
 * The project directory whose `node_modules` the runner takes DevKit from: the nearest one from the
 * runner's directory up to the project root. `null` when DevKit comes from outside the project (a
 * workspace path), where no lock of this project binds it.
 */
async function runnerInstallRoot(
  source: ReleaseRunnerSource,
  graphRoot: string,
): Promise<string | null> {
  const projectRoot = path.resolve(source.projectRoot);
  for (
    let directory = path.dirname(path.resolve(graphRoot));
    isSameOrAncestor(projectRoot, directory);
    directory = path.dirname(directory)
  ) {
    try {
      await lstat(path.join(directory, 'node_modules', 'stitchdevkit'));
      return directory;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return null;
}

/**
 * The lock that installed `<installRoot>/node_modules`: the nearest `bun.lock` from the install root
 * up to the project root. A Bun workspace has one lock, at its root, and installs a member's own
 * `node_modules` from it, so a member without a lock of its own is bound by the workspace's. With no
 * lock anywhere in the project, the install root's own is named: it is the one that is missing.
 */
async function installingLock(projectRoot: string, installRoot: string): Promise<string> {
  for (
    let directory = installRoot;
    isSameOrAncestor(projectRoot, directory);
    directory = path.dirname(directory)
  ) {
    const lock = path.join(directory, 'bun.lock');
    const presence = await presenceOf(() => lstat(lock));
    if (presence.status === 'unavailable') throw presence.cause;
    if (presence.status === 'ok') return lock;
    if (directory === projectRoot) break;
  }
  return path.join(installRoot, 'bun.lock');
}

/**
 * The runner of `source`, held to what a build of it needs: its graph does not leave the project
 * through a link, and the lock its DevKit is installed from is part of the candidate's identity.
 *
 * The node executes the bundle of this runner, built with the DevKit that lock installs. A lock
 * outside the identity lets two releases with different DevKits read as the same candidate, which
 * is the shape a move of the release tooling between install roots takes: the lock of the root
 * installation is named, the one of `scripts/release` is gone, or the other way round.
 */
export async function boundReleaseRunnerProgram(
  source: ReleaseRunnerSource,
): Promise<ReleaseRunnerProgram> {
  const program = releaseRunnerProgram(source);
  await assertRunnerEntrypointInsideProject(source.projectRoot, program.graphRoot);
  const installRoot = await runnerInstallRoot(source, program.graphRoot);
  if (installRoot === null) return program;
  const projectRoot = path.resolve(source.projectRoot);
  const lock = canonicalRepositoryPath(
    path.relative(projectRoot, await installingLock(projectRoot, installRoot)),
  );
  const identity = source.project.candidate.identityFiles.map(canonicalRepositoryPath);
  if (!identity.some((entry) => lock === entry || lock.startsWith(`${entry}/`)))
    throw new Error(
      `release-runner-lock-unbound: the release runner takes stitchdevkit from ${path.relative(source.projectRoot, installRoot) || '.'}/node_modules, installed by ${lock}, and candidate.identityFiles (${identity.join(', ')}) does not name it: two releases built with different DevKits would read as one candidate; add ${lock} to candidate.identityFiles`,
    );
  return program;
}
