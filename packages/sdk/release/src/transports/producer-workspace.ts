import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { restoreDevkitArchive } from '../../../src/devkit-restore.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { runDisposableInstall } from '../build/managed-install.ts';
import { sourceBenchProject } from '../build/source-install.ts';
import { resolveReleaseCommand } from '../contract/environment.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { clearedRetiredHandoffEnvironment } from '../deployment/retired-handoff.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  type ExecutedCommandWitness,
  runCommandWithWitness,
} from '../engine/command-satisfaction.ts';

/**
 * The tree of one exact commit on the machine that releases it, prepared the way a node prepares
 * its own: checked out clean, installed from the lockfile, generated.
 *
 * Both things this machine does with a commit before a node sees it start here — running its
 * source gates, and building the bytes a node will only serve — so the two cannot prepare
 * different trees.
 */

/** The largest file that can be a Git LFS pointer; the specification bounds it. */
const LFS_POINTER_MAX_BYTES = 1024;
const LFS_POINTER =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize \d+\n$/;

async function git(
  cwd: string,
  args: string[],
  maxBytes = STAGE_OUTPUT_MAX_BYTES,
  signal?: AbortSignal,
) {
  return (
    await runStageCommand({
      command: 'git',
      args,
      cwd,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
      output: { capture: { maxBytes }, exit: 'require-zero' },
    })
  ).stdout;
}

/**
 * The files of a checkout that are still Git LFS pointers where the repository asks for the
 * objects themselves.
 *
 * A pointer is three lines of text standing where a video or an image should be. A build copies
 * it like any other file, the release answers 200 at the right address, and what the visitor
 * receives is 130 bytes. Read from the attributes, so only the paths the repository routes
 * through LFS are opened.
 */
export async function lfsPointersIn(workspace: string): Promise<string[]> {
  const listed = await git(
    workspace,
    ['ls-files', '-z', '--', ':(attr:filter=lfs)'],
    REPOSITORY_CONTENT_MAX_BYTES,
  );
  const pointers: string[] = [];
  for (const file of listed.split('\0').filter(Boolean)) {
    const absolute = path.join(workspace, file);
    const metadata = await orNullWhenAbsent(() => lstat(absolute));
    if (!metadata?.isFile() || metadata.size > LFS_POINTER_MAX_BYTES) continue;
    if (LFS_POINTER.test(await readFile(absolute, 'utf8'))) pointers.push(file);
  }
  return pointers.sort();
}

/**
 * A clean checkout of `sha` in `workspace`, borrowing the objects of the project's repository.
 *
 * `--shared` reads the objects from the project's own repository instead of copying them. The
 * full copy was the largest thing such a run wrote: one consumer's history is a 1.4 GB pack,
 * copied whole into every run while the shared host had 3–9 GB free. The checkout still sees the
 * whole history, the workspace owns only its files, and nothing here writes to the source.
 *
 * Git LFS objects are borrowed the same way: the clone is pointed at the store the project's
 * repository already keeps, so the checkout smudges from this machine's disk and asks no server.
 */
export async function checkoutExactCommit(input: {
  projectRoot: string;
  workspace: string;
  sha: string;
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
  await runStageCommand({
    command: 'git',
    args: ['clone', '--shared', '--no-checkout', input.projectRoot, input.workspace],
    cwd: path.dirname(input.workspace),
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  input.signal?.throwIfAborted();
  const lfsStore = path.join(
    await git(
      input.projectRoot,
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      STAGE_OUTPUT_MAX_BYTES,
      input.signal,
    ),
    'lfs',
  );
  if ((await orNullWhenAbsent(() => lstat(lfsStore)))?.isDirectory())
    await git(
      input.workspace,
      ['config', 'lfs.storage', lfsStore],
      STAGE_OUTPUT_MAX_BYTES,
      input.signal,
    );
  input.signal?.throwIfAborted();
  await runStageCommand({
    command: 'git',
    args: ['checkout', '--detach', input.sha],
    cwd: input.workspace,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

/**
 * Install and generate in a checked-out workspace, as a node does before any gate or build runs.
 *
 * The node generates before any gate runs, so a gate that imports generated code — a database
 * client, a workspace package built by `generate` — passes there and failed here with "has no
 * exported member" against a clone that had never generated. This machine prepares the tree the
 * way the node does, or its verdict is about a different tree.
 */
export async function installAndGenerate(input: {
  project: RepositoryReleaseProject;
  projectRoot: string;
  workspace: string;
  /** The state names of the candidate's own root (`gateStateEnvironment`), which its gates get too. */
  stateEnvironment: Record<string, string>;
  signal?: AbortSignal;
}): Promise<ExecutedCommandWitness | null> {
  input.signal?.throwIfAborted();
  await restoreDevkitArchive({ root: input.workspace, clonedFrom: input.projectRoot });
  input.signal?.throwIfAborted();
  await runDisposableInstall(
    {
      ...resolveReleaseCommand(
        input.workspace,
        sourceBenchProject(input.project).commands.install,
      ),
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
      ...(input.signal ? { signal: input.signal } : {}),
    },
    input.workspace,
    { operatorCache: {} },
  );
  input.signal?.throwIfAborted();
  await input.project.runtime.assertCurrent(input.workspace);
  input.signal?.throwIfAborted();
  return input.project.commands.generate
    ? await runCommandWithWitness({
        ...resolveReleaseCommand(input.workspace, input.project.commands.generate),
        env: {
          ...clearedRetiredHandoffEnvironment(),
          ...input.stateEnvironment,
        },
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    : null;
}
