import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';

/** Streams a repository keeps when the operator names no file; older ones are removed. */
export const RELEASE_PROGRESS_RETAINED = 50;

/**
 * The directory of a repository's progress streams: inside its git directory, which no
 * release snapshot, artifact staging or ignore rule ever reaches, and which belongs to the
 * checkout the operator releases from.
 */
export async function releaseProgressDirectory(projectRoot: string): Promise<string> {
  const gitDirectory = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', '--absolute-git-dir'],
      cwd: projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  return path.join(gitDirectory, 'stitchdevkit', 'release-progress');
}

/** One file per invocation, so a watcher that knows the invocation id knows the path. */
export async function defaultReleaseProgressFile(
  projectRoot: string,
  invocationId: string,
): Promise<string> {
  return path.join(await releaseProgressDirectory(projectRoot), `${invocationId}.ndjson`);
}

/**
 * Keep the newest streams and their gate output, by the time each stream last changed.
 * A stream a release is still writing is the newest there is and is never the one removed.
 */
export async function pruneReleaseProgress(
  directory: string,
  keep = RELEASE_PROGRESS_RETAINED,
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  const streams = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ndjson'))
      .map(async (entry) => {
        const file = path.join(directory, entry.name);
        return { file, changed: (await Bun.file(file).stat()).mtimeMs };
      }),
  );
  streams.sort((left, right) => right.changed - left.changed);
  for (const { file } of streams.slice(keep)) {
    await rm(file, { force: true });
    await rm(`${file.replace(/\.ndjson$/, '')}.gates`, { recursive: true, force: true });
  }
}
