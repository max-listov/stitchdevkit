import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  PublicationAuthoritySnapshotSchema,
  type PublicationCandidateCheckpoint,
} from './candidate-contract.ts';
import {
  appendPublicationCoordination,
  type PublicationAuthorityObserver,
} from './candidate-observer.ts';
import {
  publicationCandidateTransitionLockPath,
  readPublicationCandidateCheckpoint,
  writePublicationCandidateCheckpoint,
} from './candidate-storage.ts';
import { terminal } from './candidate-verdict.ts';

const PublicationCandidateRetireRequestSchema = z.strictObject({
  observerId: z.string().min(1),
  expectedInvocationId: z.uuid(),
  expectedSha: GitShaSchema,
  reason: z.string().trim().min(1).max(512),
});

/**
 * Close a candidate whose version was published from another commit.
 *
 * The tag of a release can land on a commit fixed after the one the candidate declared, and
 * then nothing the observer reads will ever finish the declared one: its tag is not on it,
 * and `supersede` only replaces a candidate whose publication never started. Retiring is the
 * operator's close for exactly that case, and only that case: the authority itself must show
 * the tag on another commit and the release published, so a candidate still on its way to
 * publication cannot be closed by it.
 */
export async function retirePublicationCandidate(input: {
  root: string;
  request: z.input<typeof PublicationCandidateRetireRequestSchema>;
  observer: PublicationAuthorityObserver;
  now?: Date;
}): Promise<{
  status: 'retired' | 'already-retired';
  checkpoint: PublicationCandidateCheckpoint;
}> {
  const request = PublicationCandidateRetireRequestSchema.parse(input.request);
  return withKernelFileLock(
    publicationCandidateTransitionLockPath(input.root, request.observerId),
    async () => {
      const current = await readPublicationCandidateCheckpoint({
        root: input.root,
        observerId: request.observerId,
      });
      if (!current) throw new Error('publication-retire-candidate-absent');
      if (
        current.declaration.invocationId !== request.expectedInvocationId ||
        current.declaration.sha !== request.expectedSha
      )
        throw new Error('publication-retire-stale-candidate');
      if (current.coordination.retired)
        return { status: 'already-retired', checkpoint: current };
      if (terminal(current))
        throw new Error('publication-retire-candidate-already-terminal');
      const snapshot = PublicationAuthoritySnapshotSchema.parse(
        await input.observer.observe(current.declaration),
      );
      const now = input.now ?? new Date();
      const age = now.getTime() - new Date(snapshot.observedAt).getTime();
      if (age < -1000 || age > current.declaration.policy.staleAfterMs)
        throw new Error('publication-retire-stale-authority');
      const tagSha = snapshot.tag?.state === 'present' ? snapshot.tag.sha : null;
      /*
       * The observer calls a release published from another commit `unknown`, not
       * `published`: it is not this candidate's publication. What retiring asks is only that
       * the release exists and was published, which its id and publication time say.
       */
      const releasedElsewhere =
        snapshot.registry.releaseId !== null && snapshot.registry.eventAt !== null;
      if (tagSha === null || tagSha === current.declaration.sha || !releasedElsewhere)
        throw new Error(
          `publication-retire-requires-tag-elsewhere-and-published: tag ${current.declaration.tag} is ${tagSha === null ? 'absent' : `on ${tagSha}`}, the registry is ${snapshot.registry.state}; a candidate still on its way to publication is not retired`,
        );
      const occurredAt = now.toISOString();
      const retired = { reason: request.reason, tagSha, occurredAt };
      const closed = await writePublicationCandidateCheckpoint(input.root, {
        ...current,
        coordination: {
          ...current.coordination,
          registry: snapshot.registry,
          retired,
          health: {
            ...current.coordination.health,
            status: 'settled',
            observedAt: occurredAt,
            nextPollAt: null,
            detail: `retired: ${current.declaration.tag} was published from ${tagSha}, not the declared ${current.declaration.sha}; ${request.reason}`,
          },
        },
        updatedAt: occurredAt,
      });
      await appendPublicationCoordination({
        root: input.root,
        declaration: current.declaration,
        coordination: closed.coordination,
        transitionKey: canonicalDigest({
          retired,
          invocationId: request.expectedInvocationId,
        }),
        transition: { stage: 'publish', state: 'superseded', ordinal: 3 },
      });
      return { status: 'retired', checkpoint: closed };
    },
  );
}
