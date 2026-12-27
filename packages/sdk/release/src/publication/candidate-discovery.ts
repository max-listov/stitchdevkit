import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { GitShaSchema } from '../../../src/wire-primitives.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  PublicationCandidateDeclarationSchema,
  type PublicationCandidateOutcome,
  type PublicationObserverDefinition,
} from './candidate-contract.ts';
import { declarePublicationCandidateLocked } from './candidate-observer.ts';
import {
  publicationCandidateTransitionLockPath,
  readPublicationCandidateCheckpoint,
  readPublicationDiscoveryAttempt,
  writePublicationDiscoveryAttempt,
} from './candidate-storage.ts';
import { terminal } from './candidate-verdict.ts';
import { findSiblingReleaseMetadata } from './sibling-metadata.ts';

/** A release the registry reports as published. */
interface RegistryRelease {
  tag: string;
  version: string;
}

/** Where an observer whose registry is the publication authority lists what it published. */
export interface PublicationRegistryReader {
  publishedReleases(
    definition: PublicationObserverDefinition,
  ): Promise<readonly RegistryRelease[]>;
  /** The commit a published tag stands on, or `null` when the tag is gone. */
  tagCommit(
    definition: PublicationObserverDefinition,
    tag: string,
  ): Promise<z.infer<typeof GitShaSchema> | null>;
}

/** One run per observer, tag and commit, so a repeated discovery declares the same run again. */
function discoveredRunId(observerId: string, tag: string, sha: string): string {
  const hex = canonicalDigest({ observerId, tag, sha });
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/**
 * The next release an observer should follow: the oldest published one above the version it last
 * followed, so releases that came while nobody declared them are each recorded in order; the
 * newest when it has followed none, because a history it never watched is not its to replay.
 */
export function nextRegistryRelease(
  releases: readonly RegistryRelease[],
  followed: string | null,
): RegistryRelease | null {
  const ordered = releases
    .filter((release) => Bun.semver.satisfies(release.version, '*'))
    .toSorted((left, right) => Bun.semver.order(left.version, right.version));
  if (followed === null) return ordered.at(-1) ?? null;
  return (
    ordered.find((release) => Bun.semver.order(release.version, followed) > 0) ?? null
  );
}

/**
 * How long a finished observer waits between reads of its registry: the policy's `maxBackoffMs`,
 * the longest the observer is already allowed to leave its provider unasked (five minutes by
 * default). Not `pollIntervalMs`: that is how closely a RUNNING job is watched, and the timer
 * that fires at that rate found a settled candidate on every tick and listed the repository's
 * releases through the provider each time, 8,640 reads a day for an answer that changes once per
 * release. A release nobody declared reaches the journal at most one interval late.
 */
function discoveryIntervalMs(policy: PublicationObserverDefinition['policy']): number {
  return policy.maxBackoffMs;
}

/**
 * Whether the last registry read is recent enough to stand. A record dated after `now` (a clock
 * that moved back) does not hold the observer for longer than one interval.
 */
function discoveryIsDue(
  attemptedAt: string | null,
  now: Date,
  intervalMs: number,
): boolean {
  if (attemptedAt === null) return true;
  const age = now.getTime() - new Date(attemptedAt).getTime();
  return age < 0 || age >= intervalMs;
}

/**
 * Declare the next published release of a registry-authority observer once its candidate is
 * finished.
 *
 * Such an observer's registry is what publishes, so a release cut without anyone declaring a
 * candidate is still a publication: without this step it reached the registry and never the
 * journal, and a reader of the journal saw the project stop at the last declared version. The
 * declaration is the same one an operator writes, with a run id derived from the tag and its
 * commit; the timer that reconciles candidates observes it from its next tick.
 */
export async function discoverPublicationCandidate(input: {
  root: string;
  definition: PublicationObserverDefinition;
  registry: PublicationRegistryReader;
  now?: Date;
}): Promise<PublicationCandidateOutcome | null> {
  const { policy, identity } = input.definition;
  if (policy.publicationAuthority !== 'provider-registry') return null;
  const lock = publicationCandidateTransitionLockPath(input.root, policy.id);
  const current = await readPublicationCandidateCheckpoint({
    root: input.root,
    observerId: policy.id,
  });
  if (current && (!terminal(current) || current.coordination.supersededBy)) return null;
  const now = input.now ?? new Date();
  if (
    !discoveryIsDue(
      await readPublicationDiscoveryAttempt({ root: input.root, observerId: policy.id }),
      now,
      discoveryIntervalMs(policy),
    )
  )
    return null;
  /* Before the read, so a registry that fails is asked again at the next interval, not tick. */
  await writePublicationDiscoveryAttempt({
    root: input.root,
    observerId: policy.id,
    attemptedAt: now.toISOString(),
  });
  const next = nextRegistryRelease(
    await input.registry.publishedReleases(input.definition),
    current?.declaration.version ?? null,
  );
  if (next === null) return null;
  const sha = await input.registry.tagCommit(input.definition, next.tag);
  if (sha === null) return null;
  return withKernelFileLock(lock, async () => {
    const latest = await readPublicationCandidateCheckpoint({
      root: input.root,
      observerId: policy.id,
    });
    if (latest?.intentDigest !== current?.intentDigest) return null;
    const sibling = await findSiblingReleaseMetadata({
      root: input.root,
      identity,
      sha,
      version: next.version,
    });
    return declarePublicationCandidateLocked({
      root: input.root,
      declaration: PublicationCandidateDeclarationSchema.parse({
        schema: 'publication-candidate/v1',
        observerId: policy.id,
        identity,
        invocationId: discoveredRunId(policy.id, next.tag, sha),
        sha,
        version: next.version,
        tag: next.tag,
        policy,
        declaredAt: now.toISOString(),
        ...(sibling.releaseContent ? { releaseContent: sibling.releaseContent } : {}),
        ...(sibling.releaseIntent ? { releaseIntent: sibling.releaseIntent } : {}),
        ...(sibling.actor ? { actor: sibling.actor } : {}),
        ...(sibling.attemptNumber !== undefined
          ? { attemptNumber: sibling.attemptNumber }
          : {}),
      }),
    });
  });
}
