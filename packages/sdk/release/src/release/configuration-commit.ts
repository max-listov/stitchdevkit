import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  boundReleaseRunnerProgram,
  type ReleaseRunnerSource,
} from '../runner/release-runner-program.ts';
import { bundleRuntimeProgram } from '../runtime/artifact.ts';

/**
 * The files of this project the release runner imports: its configuration, as the deploy read it.
 *
 * The deploy builds its plan from the configuration module this process imported, and that came
 * from the working tree; the release itself is the committed SHA. Bundling the runner names every
 * file that module reached, and only the project's own files are judged: installed packages are
 * the lock's, which the release installs from the commit. A runner DevKit generates is in no commit
 * and is not judged; the declaration it imports is, and has to be in the graph.
 */
async function runnerProjectFiles(input: { runner: ReleaseRunnerSource; sha?: string }) {
  const runner = await boundReleaseRunnerProgram(input.runner);
  const { result, executable } = await bundleRuntimeProgram({
    entrypoint: runner.entrypoint,
    ...(runner.files ? { files: runner.files, graphEntry: runner.graphRoot } : {}),
    ...(runner.targets === undefined ? {} : { targets: runner.targets }),
    entry: 'release-runner.js',
    metafile: true,
    minify: input.sha !== undefined,
  });
  const root = path.resolve(input.runner.projectRoot);
  const generated = new Set(
    Object.keys(runner.files ?? {}).map((file) => path.resolve(file)),
  );
  const files = Object.keys(result.metafile?.inputs ?? {})
    .map((input) => path.resolve(input))
    .filter(
      (file) =>
        file.startsWith(`${root}${path.sep}`) &&
        !generated.has(file) &&
        !file.split(path.sep).includes('node_modules'),
    )
    .map((file) => path.relative(root, file))
    .sort();
  if (
    (input.sha || runner.files) &&
    !files.includes(path.relative(root, runner.graphRoot))
  )
    throw new Error('Release runner is outside the committed configuration graph');
  return { files, executable, generated: runner.files !== undefined };
}

/**
 * A runner generated from the declaration stands where a runner file would. A commit that still
 * holds that file releases, from a clean checkout of itself, through the file; deleted only in the
 * working tree, the deploy would ship the generated runner as the behaviour of a commit that names
 * another one, and `devkit release` would refuse a clean checkout of it.
 */
async function assertCommitKeepsNoRunnerFile(context: {
  git: (args: string[]) => Promise<{ stdout: string }>;
  input: { runner: ReleaseRunnerSource };
  sha: string;
}): Promise<void> {
  const runner = path
    .relative(
      path.resolve(context.input.runner.projectRoot),
      context.input.runner.runnerEntrypoint,
    )
    .replaceAll('\\', '/');
  const listed = (
    await context.git(['ls-tree', '--name-only', context.sha, '--', runner])
  ).stdout;
  if (listed.trim() === '') return;
  throw new Error(
    `release-runner-file-committed: ${context.sha} holds ${runner}, and the runner is generated from the declaration because the working tree does not: a clean checkout of that commit releases through the file. Commit its removal, or restore it and run it with \`bun ${runner}\``,
  );
}

/**
 * A committed deploy releases the configuration of its commit or refuses before the gates.
 *
 * An edit to the release configuration that is not committed — `productRelease` added for the
 * next release while this one is gated — made the plan of one commit out of another's
 * configuration, and the node refused it only after the gates, over a field the released
 * `package.json` did not carry. The other direction is worse: a deploy would publish behaviour no
 * commit holds. Every project file the runner imports is compared with the commit.
 */
export async function assertReleaseConfigurationCommitted(input: {
  runner: ReleaseRunnerSource;
  sha?: string;
}): Promise<{ runnerSha256?: string }> {
  const { files, executable, generated } = await runnerProjectFiles(input);
  const projectRoot = input.runner.projectRoot;
  if (files.length === 0) return {};
  const git = async (args: string[]) =>
    runStageCommand({
      command: 'git',
      args: ['--no-optional-locks', ...args],
      cwd: projectRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: {
        capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES },
        exit: 'require-zero',
      },
    });
  const sha = GitShaSchema.parse(input.sha ?? (await git(['rev-parse', 'HEAD'])).stdout);
  if (generated) await assertCommitKeepsNoRunnerFile({ git, input, sha });
  const tracked = new Set(
    (await git(['ls-files', '--', ...files])).stdout.split('\n').filter(Boolean),
  );
  /* Staged or not, a difference from the commit is a difference. */
  const changed = new Set(
    (await git(['diff', '--name-only', sha, '--', ...files])).stdout
      .split('\n')
      .filter(Boolean),
  );
  const differing = files.filter((file) => !tracked.has(file) || changed.has(file));
  if (differing.length > 0)
    throw new Error(
      `deploy-configuration-uncommitted: ${differing.join(', ')} ${differing.length === 1 ? 'differs' : 'differ'} from ${sha}, and the release runner imports ${differing.length === 1 ? 'it' : 'them'}: the plan would come from the working tree and the release from the commit. Commit the change, or release this tree with --dirty.`,
    );
  return input.sha
    ? { runnerSha256: sha256Hex(new Uint8Array(await executable.arrayBuffer())) }
    : {};
}
