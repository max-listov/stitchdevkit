import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { lstatOrNull, readdirOrEmpty, readTextOrNull } from '../../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { writeArchivedReleaseAttempt } from '../engine/attempt.ts';
import { getActiveReleaseSha } from '../engine/layout.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { appendDeploymentJournalEvent } from '../node/observation/deployment-journal-append.ts';
import { sourceNotCaptured } from '../release/content-contract.ts';
import { projectLifecycleEventFromAttempt } from '../release/lifecycle-events.ts';
import type { LauncherEvidence } from './launcher-evidence.ts';

type PreAdmissionRecord = 'recorded' | 'admitted' | 'succeeded';

/**
 * Whether the engine already wrote a record of this invocation.
 *
 * The pointer is the ordinary answer. The attempt archive is asked as well,
 * because the engine writes the pointer fail-open after the attempt: a run that
 * was admitted and then lost its pointer must not be filed a second time as a
 * run that never started.
 */
async function engineAdmitted(input: {
  runtimeRoot: string;
  invocationId: string;
  sha: string;
}): Promise<boolean> {
  const runtime = path.join(input.runtimeRoot, 'state/runtime');
  /*
   * "Not admitted" is a claim the filing below turns into a failed attempt, so only evidence
   * that is not there supports it. Evidence that exists and cannot be read raises, and nothing
   * is filed for a run the engine may have admitted.
   */
  if (await lstatOrNull(path.join(runtime, 'invocations', `${input.invocationId}.json`)))
    return true;
  const archive = path.join(runtime, 'attempts');
  for (const name of await readdirOrEmpty(archive)) {
    if (!name.startsWith(`${input.sha}-`) || !name.endsWith('.json')) continue;
    const raw = await readTextOrNull(path.join(archive, name));
    if (raw === null) continue;
    const attempt = ReleaseAttemptSchema.safeParse(JSON.parse(raw));
    if (attempt.success && attempt.data.invocationId === input.invocationId) return true;
  }
  return false;
}

/**
 * A run the node accepted and the engine never admitted, filed where a reader looks.
 *
 * Refusals this early — a node profile the runner cannot parse, a project that
 * does not load, a lock that is never granted — used to live in the launcher's
 * own evidence and nowhere else: no attempt, no lifecycle event, and on a
 * project's first release not even a source an observer knew to read. The
 * caller learnt of it by polling; everyone else learnt nothing.
 *
 * So the guardian files it as an ordinary failed attempt. The attempt is not
 * the latest report and carries no invocation pointer: the pointer means the
 * engine admitted the run, and the caller's own verdict — a launcher that
 * failed at a named phase — is the more exact one. Its stage is the first one
 * the run did not reach. The detail names the engine's coded refusal when the
 * runner left one (its code is then the failure kind), the phase, the exit code
 * and where the private stderr tail lies; the tail itself stays on the node, and
 * the lifecycle event that leaves it carries only the state and the stage.
 */
export async function recordPreAdmissionFailure(input: {
  runtimeRoot: string;
  launcher: LauncherEvidence;
  observation: ReleaseObservationIdentity | null;
  /** Where this node lists what its observers read; null registers nothing. */
  observationStateRoot: string | null;
  launcherRoot: string;
}): Promise<PreAdmissionRecord> {
  const { launcher, runtimeRoot } = input;
  if (launcher.exitCode === 0) return 'succeeded';
  if (
    await engineAdmitted({
      runtimeRoot,
      invocationId: launcher.invocationId,
      sha: launcher.sha,
    })
  )
    return 'admitted';
  const releasesRoot = path.join(runtimeRoot, 'releases');
  // tolerates: an active release that cannot be read; this failure record of the launcher still has to be written, with the serving release unknown (null).
  const serving = await getActiveReleaseSha({
    currentLink: path.join(runtimeRoot, 'current'),
    releasesRoot,
  }).catch(() => null);
  const now = new Date().toISOString();
  const attemptId = randomUUID();
  const attempt: ReleaseAttempt = ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    releaseContent: sourceNotCaptured(),
    attemptId,
    invocationId: launcher.invocationId,
    observation: input.observation,
    command: 'auto',
    sha: launcher.sha,
    previousSha: serving,
    currentSha: serving,
    status: 'failed',
    stage: 'sync',
    startedAt: launcher.acceptedAt,
    finishedAt: now,
    transitionAt: now,
    transitionOrdinal: 0,
    failureCount: 1,
    failureKind: launcher.refusal?.code ?? `launcher-${launcher.phase}`,
    failureDetail: `${launcher.refusal ? `${launcher.refusal.detail}; ` : ''}release runner exited ${launcher.exitCode ?? 'without a code'} at launcher phase ${launcher.phase}, before the engine admitted the run; diagnostic ${launcher.diagnosticRef}, stderr tail ${path.relative(runtimeRoot, path.join(input.launcherRoot, 'stderr-tail.log'))}`,
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'executed',
      strategy: 'legacy',
      ordering: 'build-before-migrate',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      restorePoint: null,
      safety: null,
      maintenance: null,
      transition: null,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
  });
  const attemptPath = path.join(
    runtimeRoot,
    'state/runtime/attempts',
    `${attempt.sha}-${attemptId}.json`,
  );
  await writeArchivedReleaseAttempt(attemptPath, attempt);
  /*
   * The attempt stays in the archive whatever the journal says. The event follows the rule every
   * writer outside the engine follows: not into a journal the node read further than it reaches,
   * and a discovery failure does not erase the local evidence of the refused attempt.
   */
  const event = projectLifecycleEventFromAttempt(attempt, attemptPath);
  if (input.observation && event)
    await appendDeploymentJournalEvent({
      runtimeRoot,
      identity: input.observation,
      stateRoot: input.observationStateRoot,
      event,
    });
  return 'recorded';
}
