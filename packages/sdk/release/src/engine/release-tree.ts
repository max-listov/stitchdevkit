import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import {
  presentationFromPassport,
  RELEASE_PASSPORT_FILE,
} from '../release/passport-read.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';
import { readReleasePassportAtSha } from './declared-placements.ts';
import { pathExists } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';

/**
 * The files of a commit the node reads from the release tree it prepares: the ones the runtime
 * adapter inspects (the manifest and the lockfile a Bun project is installed from) and the
 * candidate's identity files, which its seal binds.
 *
 * One list, read in two places: the release tree of a release that runs nothing holds only these,
 * and the checks before a release ask the commit for each, so a file the node will look for is
 * named on the producer before anything travels, not by the node after the delivery. The seal of
 * the candidate hashes the identity files among them.
 */
export function releaseTreeRequirements(project: RepositoryReleaseProject): string[] {
  return [
    ...new Set([
      ...(project.runtime.treeFiles ?? []),
      ...project.candidate.identityFiles,
    ]),
  ].sort();
}

/**
 * The tree a release keeps when the node neither builds nor runs it: placed from a delivered
 * artifact and starting no process. `null` is the whole tree.
 *
 * Such a release serves the artifact's files and nothing else, and the rest of the commit — the
 * sources, the documentation, the backlog of a private repository — would lie on the node beside
 * them for as long as the release is kept, read by nobody. What it keeps is what the node reads:
 * the requirements above, the passport of the commit (its placement, read again at activation and
 * verification) and the root ignore file, by which the placed outputs stay outside `git status`.
 * The worktree is still registered with the node's repository, so the node proves under its lock
 * that the commit moves the branch forward, and owns, retains and removes the release as it does
 * every other.
 */
export function sparseReleaseTree(
  options: Pick<ReleaseOptions, 'project' | 'releaseArtifact'>,
): string[] | null {
  if (!options.releaseArtifact || options.project.processes.length > 0) return null;
  return [
    ...new Set([
      RELEASE_PASSPORT_FILE,
      '.gitignore',
      ...releaseTreeRequirements(options.project),
    ]),
  ].sort();
}

/**
 * The files a release tree of `options.sha` holds: `sparseReleaseTree`, and the picture the
 * commit's passport names as the release's face, which the node reads from the release tree when a
 * reader asks for the face of the deployment. `null` is the whole commit.
 */
export async function releaseTreeFiles(
  options: Pick<ReleaseOptions, 'project' | 'releaseArtifact' | 'sha'>,
  repositoryRoot: string,
): Promise<string[] | null> {
  const files = sparseReleaseTree(options);
  if (files === null) return null;
  const { source } = await readReleasePassportAtSha({ repositoryRoot, sha: options.sha });
  const asset = presentationAssetOf(JSON.parse(source));
  return asset === null ? files : [...new Set([...files, asset])].sort();
}

/**
 * The picture a passport names as the face, when it names it as one literal path: a sparse pattern
 * and a `git ls-tree` path both read `*`, `?` and `[` as a pattern, which would carry every match.
 */
function presentationAssetOf(written: unknown): string | null {
  const declared = presentationFromPassport(written);
  return declared.status === 'declared' &&
    declared.asset !== null &&
    /^[\w./-]+$/.test(declared.asset)
    ? declared.asset
    : null;
}

/** The face the working tree's passport declares, which every release of the next commit carries. */
async function workingTreePresentationAsset(root: string): Promise<string[]> {
  try {
    const asset = presentationAssetOf(
      JSON.parse(await readFile(path.join(root, RELEASE_PASSPORT_FILE), 'utf8')),
    );
    return asset === null ? [] : [asset];
  } catch {
    // tolerates: a passport the working tree cannot hold as JSON; the passport check names it.
    return [];
  }
}

/**
 * Fill a release worktree with only the files the node reads from it (`sparseReleaseTree`).
 *
 * The patterns go into the worktree's own `info/sparse-checkout`, and the sparse switch is given to
 * the one `read-tree` that fills it: the index records every other file as skip-worktree, so
 * `git status` stays clean and the worktree is registered, retained and removed as any other,
 * while the configuration of the node's repository — shared by every release — is not touched.
 */
async function checkOutSparseTree(releaseRoot: string, files: readonly string[]) {
  const gitDirectory = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', '--absolute-git-dir'],
      cwd: releaseRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: 64 * 1024 }, exit: 'require-zero' },
    })
  ).stdout.trim();
  await mkdir(path.join(gitDirectory, 'info'), { recursive: true });
  await writeFile(
    path.join(gitDirectory, 'info', 'sparse-checkout'),
    files.map((file) => `/${file}\n`).join(''),
  );
  await runStageCommand({
    command: 'git',
    args: ['-c', 'core.sparseCheckout=true', 'read-tree', '-mu', 'HEAD'],
    cwd: releaseRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
}

/**
 * Register the release tree of `sha` with the node's repository: the whole commit, or only what
 * `sparse` names. A sparse tree is filled after it is registered, and one whose filling failed is
 * removed at once: its index is empty, so every file of the commit reads as deleted, and a
 * worktree that is not clean is one no later release of the SHA may remove.
 */
export async function addReleaseWorktree(input: {
  repositoryRoot: string;
  releaseRoot: string;
  sha: string;
  sparse: readonly string[] | null;
}): Promise<void> {
  const git = (args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: input.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  await git([
    'worktree',
    'add',
    '--detach',
    ...(input.sparse ? ['--no-checkout'] : []),
    input.releaseRoot,
    input.sha,
  ]);
  if (!input.sparse) return;
  try {
    await checkOutSparseTree(input.releaseRoot, input.sparse);
  } catch (error) {
    try {
      await git(['worktree', 'remove', '--force', input.releaseRoot]);
    } catch (removal) {
      throw new AggregateError(
        [error, removal],
        `release-tree-unfilled: ${input.releaseRoot} was registered and not filled, and could not be removed; remove it with git worktree remove --force`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * The requirements the commit at `HEAD` of the repository at `root` does not hold, asked of Git
 * rather than of the working tree: a file present but never committed is absent from every
 * release. A repository with no commit yet holds none of them.
 */
export async function releaseTreeFilesMissing(
  root: string,
  project: RepositoryReleaseProject,
): Promise<string[]> {
  const required = [
    ...new Set([
      ...releaseTreeRequirements(project),
      ...(await workingTreePresentationAsset(root)),
    ]),
  ];
  if (required.length === 0) return [];
  const listed = await runStageCommand({
    command: 'git',
    args: ['ls-tree', '-r', '--name-only', 'HEAD', '--', ...required],
    cwd: root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (listed.exitCode !== 0) return required;
  /* An identity entry may be a directory: it is held when the commit holds a file under it. */
  const held = listed.stdout.split('\n').filter(Boolean);
  return required.filter(
    (file) => !held.some((entry) => entry === file || entry.startsWith(`${file}/`)),
  );
}

/** A requirement the commit lacks, by where it stands in the working tree, which decides the remedy. */
export interface UncommittedTreeFile {
  file: string;
  /** Nowhere; there and ignored by Git, so no commit takes it; or there and a commit away. */
  state: 'absent' | 'ignored' | 'uncommitted';
}

/** Each requirement the commit or working tree lacks, with where it stands in the working tree. */
export async function releaseTreeFilesNotCommitted(
  root: string,
  project: RepositoryReleaseProject,
): Promise<UncommittedTreeFile[]> {
  const required = [
    ...new Set([
      ...releaseTreeRequirements(project),
      ...(await workingTreePresentationAsset(root)),
    ]),
  ];
  const missingFromHead = new Set(await releaseTreeFilesMissing(root, project));
  const files: UncommittedTreeFile[] = [];
  for (const file of required) {
    if (!(await pathExists(path.join(root, file)))) {
      files.push({ file, state: 'absent' });
      continue;
    }
    if (!missingFromHead.has(file)) continue;
    const ignored = await runStageCommand({
      command: 'git',
      args: ['check-ignore', '--quiet', '--', file],
      cwd: root,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    files.push({ file, state: ignored.exitCode === 0 ? 'ignored' : 'uncommitted' });
  }
  return files;
}

/** The sentence a check before a release says about the requirements a commit lacks, and the remedy. */
export function describeReleaseTreeFilesMissing(
  files: readonly UncommittedTreeFile[],
): string {
  const named = (state: UncommittedTreeFile['state']) =>
    files.filter((one) => one.state === state).map((one) => one.file);
  const remedies = [
    named('absent').length > 0
      ? `create ${named('absent').join(', ')} and commit, or declare candidate.identityFiles without ${named('absent').join(', ')}`
      : null,
    named('ignored').length > 0
      ? `${named('ignored').join(', ')}: ignored by Git, so no commit takes it as the tree stands; commit it past the ignore (git add -f)`
      : null,
    named('uncommitted').length > 0 ? `commit ${named('uncommitted').join(', ')}` : null,
  ].filter((remedy) => remedy !== null);
  return `the commit holds no ${files.map((one) => one.file).join(', ')}, which the node reads from every release tree (the runtime's manifest and lockfile, and candidate.identityFiles); ${remedies.join('; ')}`;
}
