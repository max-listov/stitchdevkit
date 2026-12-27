import { readlink, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { lstatOrNull, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { RELEASE_CURRENT_LINK } from '../contract/static-site-contract.ts';
import {
  recordDeploymentLayout,
  releaseEnvironmentLink,
} from '../deployment/running-layout.ts';
import { parseCurrentReleaseSha } from '../product/production-lineage.ts';
import { assertReleaseEnvironmentFile } from './env.ts';
import type { ReleaseOptions } from './options-schema.ts';

export interface ReleaseLayout {
  repositoryRoot: string;
  runtimeRoot: string;
  releasesRoot: string;
  stateRoot: string;
  environmentFile: string;
  /**
   * Whether anything of this release reads its environment: a process, or a build that declares
   * a name. A release that runs nothing and names nothing has an empty environment, and the file
   * that holds it is written by the release rather than asked of the operator.
   */
  environmentRead: boolean;
  currentLink: string;
  releaseRoot: string;
  metadataPath: string;
  attemptReportPath: string;
  attemptsRoot: string;
  invocationsRoot: string;
  bootstrapSeedMarkerPath: string;
  rehearsalReceiptPath: string;
  runtimeStateRoot: string;
  lifecycleReceiptPath: string;
  gcIntentsRoot: string;
  gcReceiptsRoot: string;
  gcTrashRoot: string;
  gcIntentPath: string;
  gcReceiptPath: string;
  environmentLink: string;
  projectStateDirectories: string[];
}

/**
 * The prewarm marker's name, known here because two stages must agree on it:
 * one writes it into a candidate, the other decides whether a candidate is
 * clean. It lived beside the writer, so the reader refused the engine's own
 * artifact as an intruder's edit and a consumer's releases stopped until the
 * directory was removed by hand.
 */
export const PREWARM_MARKER_NAME = '.devkit-prewarm.json';

/**
 * The deploy lock's file name, known here because every holder must name the
 * same file: the engine and maintenance take it as a kernel `flock`, and the
 * remote repair and recovery scripts take it with `flock(1)`.
 */
export const DEPLOY_LOCK_NAME = '.deploy.lock';
export const BUILD_WORKSPACE_DIR_NAME = 'build-workspace';
export const BUILD_WORKSPACE_LOCK_NAME = '.build-workspace.lock';

export function deployLockFile(runtimeRoot: string): string {
  return path.join(runtimeRoot, DEPLOY_LOCK_NAME);
}

/**
 * The stable project build directory shared across releases so path-keyed caches
 * (Next.js webpack and Turbopack `.next/cache`) survive `releases/<sha>` rotation.
 */
export function buildWorkspaceRoot(runtimeRoot: string): string {
  return path.join(runtimeRoot, BUILD_WORKSPACE_DIR_NAME);
}

/** Kernel flock serializing writes to a project's stable build workspace. */
export function buildWorkspaceLockFile(runtimeRoot: string): string {
  return path.join(runtimeRoot, BUILD_WORKSPACE_LOCK_NAME);
}

export function releaseRunnersRoot(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state/runtime/runners');
}

export function createReleaseLayout(options: ReleaseOptions): ReleaseLayout {
  const repositoryRoot = path.resolve(options.project.repositoryRoot);
  const runtimeRoot = path.resolve(releaseRuntimeRoot(options.project));
  if (runtimeRoot === path.parse(runtimeRoot).root) {
    throw new Error('Runtime root cannot be a filesystem root');
  }
  if (repositoryRoot === runtimeRoot) {
    throw new Error('Repository and runtime roots must be different');
  }

  const releasesRoot = path.join(runtimeRoot, 'releases');
  const releaseRoot = path.join(releasesRoot, options.sha);
  return {
    repositoryRoot,
    runtimeRoot,
    releasesRoot,
    stateRoot: path.join(runtimeRoot, 'state'),
    environmentFile: path.resolve(options.project.environmentFile),
    environmentRead:
      options.project.processes.length > 0 ||
      (options.project.environmentNames?.required.length ?? 0) > 0,
    currentLink: path.join(runtimeRoot, RELEASE_CURRENT_LINK),
    releaseRoot,
    metadataPath: path.join(releaseRoot, '.release.json'),
    attemptReportPath: path.join(runtimeRoot, 'state', options.project.attemptReportFile),
    attemptsRoot: path.join(runtimeRoot, 'state', 'runtime', 'attempts'),
    invocationsRoot: path.join(runtimeRoot, 'state', 'runtime', 'invocations'),
    bootstrapSeedMarkerPath: path.join(
      runtimeRoot,
      'state',
      options.project.bootstrapSeedMarkerFile,
    ),
    /* Candidate integrity receipts are engine-owned state. Their location is
     * deliberately not configurable because no consumer reads or writes them. */
    rehearsalReceiptPath: path.join(
      runtimeRoot,
      'state',
      'runtime',
      'rehearsals',
      `${options.sha}.json`,
    ),
    runtimeStateRoot: path.join(runtimeRoot, 'state', 'runtime', 'releases', options.sha),
    lifecycleReceiptPath: path.join(
      runtimeRoot,
      'state/runtime/receipts',
      `${options.sha}.json`,
    ),
    gcIntentsRoot: gcIntentsRootOf(runtimeRoot),
    gcReceiptsRoot: path.join(runtimeRoot, 'state/runtime/maintenance/receipts'),
    gcTrashRoot: path.join(runtimeRoot, 'state/runtime/maintenance/trash'),
    gcIntentPath: path.join(
      runtimeRoot,
      'state/runtime/maintenance/intents',
      `${options.sha}.json`,
    ),
    gcReceiptPath: path.join(
      runtimeRoot,
      'state/runtime/maintenance/receipts',
      `${options.sha}.json`,
    ),
    environmentLink: options.project.environmentLink,
    projectStateDirectories: options.project.stateDirectories,
  };
}

export function assertDirectReleasePath(layout: ReleaseLayout, target: string): void {
  const resolved = path.resolve(target);
  if (path.dirname(resolved) !== layout.releasesRoot) {
    throw new Error(`Release target escapes releases root: ${target}`);
  }
  GitShaSchema.parse(path.basename(resolved));
}

async function exists(target: string): Promise<boolean> {
  return (await lstatOrNull(target)) !== null;
}

/** Where a runtime root keeps its retention intents. */
export function gcIntentsRootOf(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state/runtime/maintenance/intents');
}

/**
 * The mode a runtime root is made with, by whichever step reaches it first (the deploy lock, the
 * release's disk admission, the release layout): its owner's alone. Who else enters is the
 * deployment's barrier (`adoptDeploymentAccess`), given when a release is activated; an existing
 * root is not changed here, so a step that only prepares a release changes nobody's access.
 */
export const RUNTIME_ROOT_MODE = 0o750;

/** Makes the runtime root with `RUNTIME_ROOT_MODE` when it is missing; an existing one is kept. */
export async function ensureRuntimeRoot(runtimeRoot: string): Promise<void> {
  await mkdirExactMode(runtimeRoot, { mode: RUNTIME_ROOT_MODE, recursive: true });
}

export async function ensureReleaseDirectories(layout: ReleaseLayout): Promise<void> {
  await ensureRuntimeRoot(layout.runtimeRoot);
  await mkdirExactMode(layout.releasesRoot, { mode: 0o755, recursive: true });
  await mkdirExactMode(layout.stateRoot, { mode: 0o750, recursive: true });
  for (const directory of layout.projectStateDirectories) {
    await mkdirExactMode(path.join(layout.stateRoot, directory), {
      mode: 0o750,
      recursive: true,
    });
  }
  if (!(await exists(layout.environmentFile))) {
    if (layout.environmentRead)
      throw new Error(`Production environment is missing: ${layout.environmentFile}`);
    await mkdirExactMode(path.dirname(layout.environmentFile), {
      mode: 0o750,
      recursive: true,
    });
    await writeFileExactMode(layout.environmentFile, '', { mode: 0o600 });
  }
  await assertReleaseEnvironmentFile(layout.environmentFile);
  await recordDeploymentLayout(layout);
}

export async function linkReleaseEnvironment(layout: ReleaseLayout): Promise<void> {
  const linkPath = releaseEnvironmentLink(layout.releaseRoot, layout.environmentLink);
  if (await exists(linkPath))
    throw new Error(`Candidate .env already exists: ${linkPath}`);
  await symlink(layout.environmentFile, linkPath);
}

/**
 * Run the gates of a candidate with its environment link taken out of the tree, and put the link
 * back whatever they answer. The link names the deployment's own environment file: a gate that
 * reads it, as a test runner or a configuration module reads `.env` beside the code, would run
 * against the database and with the credentials the deployment serves with. A gate judges the
 * tree; the builds and the processes that follow are what the link is for.
 *
 * Only a link to the declared environment file is taken out: anything else at that path is not
 * the engine's and stops the release, before the gates when it was there and after them when a
 * gate wrote it. A candidate whose link is absent, as a run killed between the two steps leaves
 * it, gets it back the same way.
 */
export async function withoutReleaseEnvironment<T>(
  layout: ReleaseLayout,
  action: () => Promise<T>,
): Promise<T> {
  const linkPath = path.join(layout.releaseRoot, layout.environmentLink);
  const entry = await lstatOrNull(linkPath);
  if (entry !== null) {
    if (!entry.isSymbolicLink() || (await readlink(linkPath)) !== layout.environmentFile)
      throw new Error(`Candidate environment link is not the engine's: ${linkPath}`);
    await rm(linkPath);
  }
  let outcome: T;
  try {
    outcome = await action();
  } catch (error) {
    if (!(await exists(linkPath))) await symlink(layout.environmentFile, linkPath);
    throw error;
  }
  if (await exists(linkPath))
    throw new Error(`A gate wrote the candidate environment link: ${linkPath}`);
  await symlink(layout.environmentFile, linkPath);
  return outcome;
}

/**
 * Make a declared state directory mean the state root from inside the release.
 *
 * A release root is immutable and rotated; the state root is neither. An
 * application that resolves a declared state directory relative to its working
 * directory therefore writes live data into a release that is three releases
 * from deletion — and nothing notices, because the directory it created is a
 * perfectly ordinary directory. Measured on one project: a database grew for a
 * day and a half inside a retained release while an orphan of the same name sat
 * untouched in the state root, and first-host, preflight and verify were green
 * throughout. The systemd sandbox exposed it by accident, mounting the
 * release root read-only so the same `mkdir` finally failed.
 *
 * A link makes the relative path resolve to the persistent state instead of
 * failing more loudly. It is created before the read-only mount matters and the
 * writes land under `ReadWritePaths`, so both runtime modes get the same
 * meaning for the same declaration.
 *
 * What a link cannot absorb is content of the same name: a declaration saying
 * `data` is state while the repository ships `data` as a real directory is two
 * statements that cannot both hold, and it is refused by name.
 *
 * Declared directories nest — a managed application declares an application log
 * root under one — so they are bound shortest first, and a path that already
 * resolves into the state root through an ancestor's link is left alone. It is
 * already the state directory; giving it a second link would point the state
 * root at itself.
 */
export async function bindReleaseStateDirectories(layout: ReleaseLayout): Promise<void> {
  for (const directory of [...layout.projectStateDirectories].sort()) {
    const target = path.join(layout.stateRoot, directory);
    await mkdirExactMode(target, { mode: 0o750, recursive: true });
    const resolvedTarget = await realpath(target);
    const linkPath = path.join(layout.releaseRoot, directory);
    if ((await orNullWhenAbsent(() => realpath(linkPath))) === resolvedTarget) continue;
    const existing = await lstatOrNull(linkPath);
    /* A run that died during its database gates left the link at the gates' root. */
    if (
      existing?.isSymbolicLink() &&
      path
        .resolve(path.dirname(linkPath), await readlink(linkPath))
        .startsWith(`${path.join(layout.runtimeRoot, 'candidate-state')}${path.sep}`)
    ) {
      await rm(linkPath);
      await symlink(path.relative(path.dirname(linkPath), target), linkPath, 'dir');
      continue;
    }
    if (existing?.isSymbolicLink()) {
      throw new Error(
        `Declared state directory ${directory} links outside the state root: ${await readlink(linkPath)}`,
      );
    }
    if (existing) {
      throw new Error(
        `Declared state directory ${directory} exists in the release as ${
          existing.isDirectory() ? 'a directory' : 'a file'
        }; it is declared state and belongs in ${target}, so the release cannot ship it`,
      );
    }
    await mkdirExactMode(path.dirname(linkPath), { mode: 0o755, recursive: true });
    /* Relative, like the runtime-state links beside it: a runtime root that is
     * moved or mounted elsewhere keeps meaning the same thing. */
    await symlink(path.relative(path.dirname(linkPath), target), linkPath, 'dir');
  }
}

export async function getActiveReleaseSha(
  layout: Pick<ReleaseLayout, 'currentLink' | 'releasesRoot'>,
): Promise<string | null> {
  if (!(await exists(layout.currentLink))) return null;
  const link = await readlink(layout.currentLink);
  const target = path.resolve(path.dirname(layout.currentLink), link);
  if (path.dirname(target) !== layout.releasesRoot) {
    throw new Error(`Current link points outside releases root: ${target}`);
  }
  return parseCurrentReleaseSha(path.basename(target), layout.currentLink);
}

export async function pathExists(target: string): Promise<boolean> {
  return exists(target);
}
