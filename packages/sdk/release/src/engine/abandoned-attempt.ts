import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readDirentsOrEmpty, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { appendLifecycleEventFromAttempt } from '../release/lifecycle-events.ts';
import { writeReleaseAttempt } from './attempt.ts';
import { ActiveReleaseControlSchema, publisherIsGone } from './control.ts';
import type { ReleaseLayout } from './layout.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from './outcome-schema.ts';

/**
 * The four paths a sweep actually touches.
 *
 * Narrower than a `ReleaseLayout` on purpose: a layout is built from a project
 * declaration, and the party best placed to run this sweep — the node — has no
 * project. It has a runtime root, which is all the four paths are derived from.
 */
export type AbandonedAttemptPaths = Pick<
  ReleaseLayout,
  'runtimeRoot' | 'stateRoot' | 'attemptsRoot' | 'attemptReportPath'
>;

/** One run closed by somebody other than itself, and what it was closed with. */
export interface AbandonedAttemptClosure {
  attemptId: string;
  sha: string;
  stage: ReleaseAttempt['stage'];
  lastTrustworthyAt: string;
  published: boolean;
}

function attemptArchiveName(attempt: { sha: string; attemptId: string }): string {
  return `${attempt.sha}-${attempt.attemptId}.json`;
}

/**
 * The attempt whose process is still running, if there is one.
 *
 * `active.json` names at most one run per deployment, and the pid in it is the
 * whole liveness test: a signal-0 that succeeds means the run still exists and
 * is entitled to its own `running` state, whatever it has or has not written
 * lately. A control file that cannot be read at all is not evidence of a live
 * run, so it yields nothing to protect.
 */
async function liveAttemptId(layout: AbandonedAttemptPaths): Promise<string | null> {
  const target = path.join(layout.stateRoot, 'runtime', 'control', 'active.json');
  const raw = await readTextOrNull(target);
  if (raw === null) return null;
  const parsed = ActiveReleaseControlSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) return null;
  return (await publisherIsGone(parsed.data)) ? null : parsed.data.attemptId;
}

async function readAttempts(attemptsRoot: string): Promise<ReleaseAttempt[]> {
  const entries = await readDirentsOrEmpty(attemptsRoot);
  const attempts: ReleaseAttempt[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    // tolerates: an attempt record that cannot be read; it cannot be closed either and stays as unreadable as it was (this module is fail-open by design).
    const raw = await readFile(path.join(attemptsRoot, entry.name), 'utf8').catch(
      () => null,
    );
    if (raw === null) continue;
    const parsed = ReleaseAttemptSchema.safeParse(parseJsonOrNull(raw));
    if (parsed.success) attempts.push(parsed.data);
  }
  return attempts;
}

/** Whether the latest-attempt pointer still names this exact run. */
async function latestNames(
  attemptReportPath: string,
  attemptId: string,
): Promise<boolean> {
  const raw = await readTextOrNull(attemptReportPath);
  if (raw === null) return false;
  const parsed = ReleaseAttemptSchema.safeParse(parseJsonOrNull(raw));
  return parsed.success && parsed.data.attemptId === attemptId;
}

/**
 * Close every run on this deployment whose process stopped existing.
 *
 * Called by the next run before it writes anything of its own, because that is
 * the first moment somebody is both present and entitled to speak: a run that
 * died cannot report its own death, and a reader who waits for silence to mean
 * something is inventing a threshold rather than learning a fact.
 *
 * Deliberately fail-open. This closes somebody else's record and publishes an
 * event about it; neither is worth refusing a release over, and a run that
 * cannot be closed stays exactly as unreadable as it already was.
 */
export async function closeAbandonedAttempts(input: {
  layout: AbandonedAttemptPaths;
  /** Absent when nobody is running: a node sweeping has no attempt of its own. */
  currentAttemptId?: string;
  /** Report what would be closed and write nothing. */
  dryRun?: boolean;
  now?: () => Date;
}): Promise<AbandonedAttemptClosure[]> {
  const { layout, currentAttemptId } = input;
  const observedAt = (input.now?.() ?? new Date()).toISOString();
  /*
   * A control file that exists and cannot be read does not say which run is live, so no run
   * is closed this time: closing a live run's record as abandoned is a false statement.
   */
  let live: string | null;
  try {
    live = await liveAttemptId(layout);
  } catch (error) {
    console.error(`Abandoned attempts were not examined: ${error}`);
    return [];
  }
  const closures: AbandonedAttemptClosure[] = [];
  for (const attempt of await readAttempts(layout.attemptsRoot)) {
    if (attempt.status !== 'running') continue;
    if (attempt.attemptId === currentAttemptId || attempt.attemptId === live) continue;
    const lastTrustworthyAt = attempt.transitionAt ?? attempt.startedAt;
    const closed = ReleaseAttemptSchema.parse({
      ...attempt,
      status: 'abandoned',
      finishedAt: lastTrustworthyAt,
      abandonment: { reason: 'process-gone', lastTrustworthyAt, observedAt },
    });
    const archive = path.join(layout.attemptsRoot, attemptArchiveName(closed));
    if (input.dryRun) {
      closures.push({
        attemptId: closed.attemptId,
        sha: closed.sha,
        stage: closed.stage,
        lastTrustworthyAt,
        published: false,
      });
      continue;
    }
    try {
      await writeReleaseAttempt(
        {
          archive,
          latest: (await latestNames(layout.attemptReportPath, closed.attemptId))
            ? layout.attemptReportPath
            : archive,
        },
        closed,
      );
    } catch (error) {
      console.error(`Abandoned attempt could not be closed: ${error}`);
      continue;
    }
    let published = false;
    try {
      published =
        (await appendLifecycleEventFromAttempt({
          runtimeRoot: layout.runtimeRoot,
          attempt: closed,
          attemptPath: archive,
        })) !== null;
    } catch (error) {
      console.error(`Abandoned attempt event could not be published: ${error}`);
    }
    closures.push({
      attemptId: closed.attemptId,
      sha: closed.sha,
      stage: closed.stage,
      lastTrustworthyAt,
      published,
    });
  }
  return closures;
}

/** What an operator is told about runs this one closed on its way in. */
export function describeAbandonedAttempts(
  closures: readonly AbandonedAttemptClosure[],
): string | null {
  if (closures.length === 0) return null;
  const named = closures
    .map((closure) => `${closure.attemptId.slice(0, 8)} (${closure.stage})`)
    .join(', ');
  return `! closed ${closures.length} abandoned run${closures.length === 1 ? '' : 's'} whose process no longer exists: ${named}`;
}
