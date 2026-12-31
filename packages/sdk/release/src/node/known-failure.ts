import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { readRuns } from '../../../src/run-record.ts';
import { failedOn } from '../../../src/run-same-files.ts';
import { formatRunSeconds, type RunTime } from '../../../src/run-times.ts';
import { readWorktreeRevision } from '../../../src/worktree-revision.ts';
import { passportProjectOf } from '../product/passport-project.ts';

/*
 * A long run that begins behind a type check known to be red ends red as well, and everybody behind it in the
 * line has waited for that. The runs of the check are kept with the files they ran on, so the answer is there
 * before the line. Only what is known refuses: files nobody checked are not called good or bad.
 */

export async function knownFailure(run: {
  /** The checks that must not be known to fail (`--unless-failed`), by label. */
  checks: readonly string[];
  project: string | undefined;
  cwd: string;
  progressRoot: string;
}): Promise<string | null> {
  const revision = await readWorktreeRevision(run.cwd);
  const tree = revision?.tree ?? null;
  if (tree === null) return null;
  const project = run.project ?? (await passportProjectOf(run.cwd));
  const own = await realpath(run.cwd);
  /* The same files in another checkout may stand beside other dependencies. */
  const isHere = async ({ cwd }: RunTime): Promise<boolean> => {
    const ran = cwd === null ? null : await orNullWhenAbsent(() => realpath(cwd));
    return (
      ran !== null &&
      [path.relative(ran, own), path.relative(own, ran)].some(
        (way) => way !== '..' && !way.startsWith(`..${path.sep}`),
      )
    );
  };
  for (const label of run.checks) {
    const [read] = await readRuns(run.progressRoot, { key: { label, project } });
    const runs: RunTime[] = [];
    for (const one of read?.runs ?? []) if (await isHere(one)) runs.push(one);
    const failed = failedOn(runs, tree);
    if (failed !== null)
      return `run-check-known-failed: "${label}" failed on these very files at ${failed.finishedAt}${
        failed.failedStep === null ? '' : `, at the step ${failed.failedStep}`
      }, after ${formatRunSeconds(failed.durationMs)}; mend them, or run "${label}" again if it is not about them`;
  }
  return null;
}
