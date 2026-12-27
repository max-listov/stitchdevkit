import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { mergePublicationAuthorityEvidence } from './authority-evidence.ts';
import {
  PublicationAuthoritySnapshotSchema,
  PublicationCandidateCheckpointSchema,
  PublicationCandidateDeclarationSchema,
  PublicationCandidateOutcomeSchema,
  type PublicationCandidateSupersessionSchema,
  StrictPublicationCandidateSupersessionSchema,
} from './candidate-contract.ts';
import {
  appendPublicationCoordination,
  declarePublicationCandidateLocked,
  type PublicationAuthorityObserver,
  publicationCandidateIntentDigest,
} from './candidate-observer.ts';
import {
  publicationCandidateTransitionLockPath,
  readPublicationCandidateCheckpoint,
  writePublicationCandidateCheckpoint,
} from './candidate-storage.ts';

const PublicationCandidateSupersedeRequestSchema = z.strictObject({
  expectedInvocationId: z.uuid(),
  expectedSha: GitShaSchema,
  declaration: PublicationCandidateDeclarationSchema,
  reason: z.string().trim().min(1).max(512),
});
const PublicationCandidateSupersedeOutcomeSchema = z.union([
  PublicationCandidateOutcomeSchema,
  z.object({
    status: z.literal('already-superseded'),
    checkpoint: PublicationCandidateCheckpointSchema,
  }),
]);
type PublicationCandidateSupersedeOutcome = z.infer<
  typeof PublicationCandidateSupersedeOutcomeSchema
>;

/** Serializes local observation and replacement; it never cancels a provider workflow. */
export async function supersedePublicationCandidate(input: {
  root: string;
  request: z.input<typeof PublicationCandidateSupersedeRequestSchema>;
  observer: PublicationAuthorityObserver;
  now?: Date;
}): Promise<PublicationCandidateSupersedeOutcome> {
  const request = PublicationCandidateSupersedeRequestSchema.parse(input.request);
  const next = request.declaration;
  return withKernelFileLock(
    publicationCandidateTransitionLockPath(input.root, next.observerId),
    async () => {
      const current = await readPublicationCandidateCheckpoint({
        root: input.root,
        observerId: next.observerId,
      });
      if (!current) throw new Error('publication-supersede-candidate-absent');
      const sameLink = (value: z.infer<typeof PublicationCandidateSupersessionSchema>) =>
        value.previousInvocationId === request.expectedInvocationId &&
        value.previousSha === request.expectedSha &&
        value.nextInvocationId === next.invocationId &&
        value.nextSha === next.sha &&
        value.reason === request.reason;
      if (
        current.intentDigest === publicationCandidateIntentDigest(next) &&
        current.supersedes &&
        sameLink(current.supersedes)
      )
        return PublicationCandidateSupersedeOutcomeSchema.parse({
          status: 'already-superseded',
          checkpoint: current,
        });
      if (
        current.declaration.invocationId !== request.expectedInvocationId ||
        current.declaration.sha !== request.expectedSha
      )
        throw new Error('publication-supersede-stale-candidate');
      if (
        next.invocationId === request.expectedInvocationId ||
        next.sha === request.expectedSha
      )
        throw new Error('publication-supersede-requires-new-invocation-and-sha');
      if (
        next.version !== current.declaration.version ||
        next.tag !== current.declaration.tag ||
        canonicalDigest(next.identity) !==
          canonicalDigest(current.declaration.identity) ||
        canonicalDigest(next.policy) !== canonicalDigest(current.declaration.policy)
      )
        throw new Error('publication-supersede-identity-or-policy-mismatch');
      const pending = current.coordination.supersededBy;
      if (pending && !sameLink(pending))
        throw new Error('publication-supersede-conflict');

      const snapshot = PublicationAuthoritySnapshotSchema.parse(
        await input.observer.observe(current.declaration),
      );
      const now = input.now ?? new Date();
      const age = now.getTime() - new Date(snapshot.observedAt).getTime();
      if (age < -1000 || age > current.declaration.policy.staleAfterMs)
        throw new Error('publication-supersede-stale-authority');
      // A queued workflow WITH a run id is an accepted publication, not an absent workflow.
      const unstarted = (evidence: typeof snapshot.publication) =>
        evidence.state === 'queued' &&
        evidence.runId === null &&
        evidence.jobs.length === 0 &&
        evidence.supersededRuns.length === 0 &&
        (evidence.siblingRuns?.length ?? 0) === 0;
      if (
        snapshot.tag?.state !== 'absent' ||
        snapshot.tag.sha !== null ||
        snapshot.registry.state !== 'absent' ||
        !unstarted(snapshot.publication) ||
        !unstarted(current.coordination.publication) ||
        current.coordination.publication.laterRuns.length > 0 ||
        current.coordination.publication.priorAttempts.length > 0 ||
        current.coordination.registry.state !== 'absent'
      )
        throw new Error('publication-supersede-publication-started-or-unproven');
      const link =
        pending ??
        StrictPublicationCandidateSupersessionSchema.parse({
          previousInvocationId: request.expectedInvocationId,
          previousSha: request.expectedSha,
          nextInvocationId: next.invocationId,
          nextSha: next.sha,
          reason: request.reason,
          occurredAt: now.toISOString(),
        });
      const coordination = {
        ...current.coordination,
        ci: mergePublicationAuthorityEvidence(current.coordination.ci, snapshot.ci),
        supersededBy: link,
        health: {
          ...current.coordination.health,
          status: 'settled',
          observedAt: link.occurredAt,
          nextPollAt: null,
          detail: 'candidate explicitly superseded before publication',
        },
      };
      const closed = await writePublicationCandidateCheckpoint(input.root, {
        ...current,
        coordination: {
          ...coordination,
          health: { ...coordination.health, status: 'settled' },
        },
        updatedAt: link.occurredAt,
      });
      await appendPublicationCoordination({
        root: input.root,
        declaration: current.declaration,
        coordination: closed.coordination,
        transitionKey: canonicalDigest(link),
        transition: { stage: 'publish', state: 'superseded', ordinal: 3 },
      });
      return declarePublicationCandidateLocked({
        root: input.root,
        declaration: next,
        supersedes: link,
      });
    },
  );
}
