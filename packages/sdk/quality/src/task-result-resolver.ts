import { z } from 'zod';
import { canonicalDigest } from '../../src/canonical-json-web.ts';
import {
  type ReleaseRequirement,
  ReleaseRequirementSchema,
} from './release-requirements.ts';
import {
  releaseVersionAfter,
  sameTaskIdentity,
  sameTaskResult,
  type TaskResultPublicationPage,
  TaskResultPublicationPageSchema,
} from './task-result-contract.ts';
import { verifyTaskResultProof } from './task-result-proof.ts';

const PublicationSchema =
  TaskResultPublicationPageSchema.options[0].shape.publications.element;
const WaitingReasonSchema = z.enum([
  'not-published',
  'work-item-mapping-absent',
  'task-result-mapping-absent',
  'implementation-mismatch',
  'baseline-not-advanced',
]);
const UNAVAILABLE_CAUSE_MAX_LENGTH = 512;
const UnavailableReasonSchema = z.enum([
  'history-unavailable',
  'history-expired',
  'history-corrupt',
  'unsupported-schema',
  'incomplete-link',
  'history-budget-exceeded',
]);
export const ReleaseRequirementResolutionSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('satisfied'),
    requirement: ReleaseRequirementSchema,
    publication: PublicationSchema,
  }),
  z.strictObject({
    status: z.literal('waiting'),
    requirement: ReleaseRequirementSchema,
    reason: WaitingReasonSchema,
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    requirement: ReleaseRequirementSchema,
    reason: UnavailableReasonSchema,
    /** What the reader or the proof check actually reported: for the operator's log, not for end users. */
    cause: z.string().min(1).max(UNAVAILABLE_CAUSE_MAX_LENGTH).optional(),
  }),
]);
export type ReleaseRequirementResolution = z.infer<
  typeof ReleaseRequirementResolutionSchema
>;
export const ReleaseRequirementsResolutionSchema = z.strictObject({
  schema: z.literal('release-requirements-resolution/v1'),
  results: z.array(ReleaseRequirementResolutionSchema),
  pagesRead: z.number().int().nonnegative(),
  historyComplete: z.boolean(),
});
export type ReleaseRequirementsResolution = z.infer<
  typeof ReleaseRequirementsResolutionSchema
>;
export type TaskResultPublicationPageReader = (input: {
  cursor: string | null;
  limit: number;
  signal: AbortSignal;
}) => Promise<unknown>;

function describeCause(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text || 'no message').slice(0, UNAVAILABLE_CAUSE_MAX_LENGTH);
}
function matches(
  requirement: ReleaseRequirement,
  publication: z.infer<typeof PublicationSchema>,
) {
  return (
    publication.project === requirement.project &&
    publication.registry === requirement.registry &&
    publication.package === requirement.package
  );
}
function decision(
  requirement: ReleaseRequirement,
  publications: z.infer<typeof PublicationSchema>[],
): ReleaseRequirementResolution {
  const candidates = publications.filter((publication) =>
    matches(requirement, publication),
  );
  if (!('requires' in requirement)) {
    const found = candidates.find(
      (publication) => publication.version === requirement.version,
    );
    return found
      ? { status: 'satisfied', requirement, publication: found }
      : { status: 'waiting', requirement, reason: 'not-published' };
  }
  let reason: z.infer<typeof WaitingReasonSchema> = 'not-published';
  if (requirement.requires === 'work-item') {
    for (const publication of candidates) {
      const hasWorkItems = publication.workItems !== undefined;
      const hasTaskResults = publication.taskResults !== undefined;
      if (!hasWorkItems && !hasTaskResults) {
        if (reason === 'not-published') reason = 'work-item-mapping-absent';
        continue;
      }
      const matched =
        (publication.workItems?.some((item) =>
          sameTaskIdentity(item, requirement.workItem),
        ) ??
          false) ||
        (publication.taskResults?.some((proof) =>
          sameTaskIdentity(proof.build.result.task, requirement.workItem),
        ) ??
          false);
      if (!matched) continue;
      if (
        requirement.after &&
        !releaseVersionAfter(publication.version, requirement.after)
      ) {
        reason = 'baseline-not-advanced';
        continue;
      }
      return { status: 'satisfied', requirement, publication };
    }
    return { status: 'waiting', requirement, reason };
  }
  for (const publication of candidates) {
    if (!publication.taskResults) {
      if (reason === 'not-published') reason = 'task-result-mapping-absent';
      continue;
    }
    for (const proof of publication.taskResults) {
      if (!sameTaskResult(proof.build.result, requirement.result)) {
        if (
          sameTaskResult(
            {
              ...proof.build.result,
              implementationId: requirement.result.implementationId,
            },
            requirement.result,
          ) &&
          reason !== 'baseline-not-advanced'
        )
          reason = 'implementation-mismatch';
        continue;
      }
      if (
        requirement.after &&
        !releaseVersionAfter(publication.version, requirement.after)
      ) {
        reason = 'baseline-not-advanced';
        continue;
      }
      return { status: 'satisfied', requirement, publication };
    }
  }
  return { status: 'waiting', requirement, reason };
}
/** Transport-neutral reader. Pages are complete history, never a newest-N feed. */
export async function resolveReleaseRequirements(input: {
  requirements: ReleaseRequirement[];
  readPage: TaskResultPublicationPageReader;
  maxPages?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ReleaseRequirementsResolution> {
  const requirements = z
    .array(ReleaseRequirementSchema)
    .min(1)
    .max(256)
    .parse(input.requirements);
  const maxPages = z
    .number()
    .int()
    .min(1)
    .max(100_000)
    .parse(input.maxPages ?? 10_000);
  const timeoutMs = z
    .number()
    .int()
    .positive()
    .max(300_000)
    .parse(input.timeoutMs ?? 30_000);
  const signal = AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    ...(input.signal ? [input.signal] : []),
  ]);
  let cursor: string | null = null;
  let pagesRead = 0;
  let historyComplete = true;
  let reachedEnd = false;
  let unavailable: z.infer<typeof UnavailableReasonSchema> | null = null;
  let unavailableCause: string | undefined;
  const decisions: ReleaseRequirementResolution[] = requirements.map((requirement) => ({
    status: 'waiting',
    requirement,
    reason: 'not-published',
  }));
  const priority = (reason: z.infer<typeof WaitingReasonSchema>) =>
    WaitingReasonSchema.options.indexOf(reason);
  const seen = new Set<string>();
  while (pagesRead < maxPages) {
    let page: TaskResultPublicationPage;
    try {
      signal.throwIfAborted();
      let cancel = () => {};
      const aborted = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(new Error('publication-reader-aborted'));
        signal.addEventListener('abort', cancel, { once: true });
      });
      let raw: unknown;
      try {
        raw = await Promise.race([
          input.readPage({ cursor, limit: 500, signal }),
          aborted,
        ]);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
      if (new TextEncoder().encode(JSON.stringify(raw)).byteLength > 8 * 1024 * 1024) {
        unavailable = 'history-budget-exceeded';
        break;
      }
      const parsed = TaskResultPublicationPageSchema.safeParse(raw);
      if (!parsed.success) {
        const schema = z.object({ schema: z.string() }).safeParse(raw);
        unavailableCause = describeCause(z.prettifyError(parsed.error));
        unavailable =
          schema.success && schema.data.schema !== 'task-result-publications/v1'
            ? 'unsupported-schema'
            : 'incomplete-link';
        break;
      }
      page = parsed.data;
    } catch (error) {
      unavailableCause = describeCause(error);
      unavailable = 'history-unavailable';
      break;
    }
    pagesRead++;
    if (page.status === 'unavailable') {
      unavailable = page.reason;
      break;
    }
    historyComplete &&= page.historyComplete;
    for (const publication of page.publications) {
      try {
        for (const proof of publication.taskResults ?? [])
          await verifyTaskResultProof(proof, 'publication', canonicalDigest);
      } catch (error) {
        unavailableCause = describeCause(error);
        unavailable = 'incomplete-link';
        break;
      }
      if (
        publication.taskResults?.some(
          (proof) =>
            proof.build.project !== publication.project ||
            proof.build.registry !== publication.registry ||
            proof.build.package !== publication.package ||
            proof.build.version !== publication.version ||
            proof.build.sourceSha !== publication.sourceSha,
        )
      ) {
        unavailable = 'incomplete-link';
        break;
      }
      for (const [index, requirement] of requirements.entries()) {
        if (!matches(requirement, publication)) continue;
        const next = decision(requirement, [publication]);
        const previous = decisions[index];
        if (previous?.status === 'satisfied') continue;
        if (
          next.status === 'satisfied' ||
          (next.status === 'waiting' &&
            previous?.status === 'waiting' &&
            priority(next.reason) > priority(previous.reason))
        )
          decisions[index] = next;
      }
    }
    if (unavailable) break;
    if (page.complete) {
      reachedEnd = true;
      if (!historyComplete) unavailable = 'history-expired';
      break;
    }
    if (
      page.nextCursor === null ||
      page.nextCursor === cursor ||
      seen.has(page.nextCursor)
    ) {
      unavailable = 'history-corrupt';
      break;
    }
    cursor = page.nextCursor;
    seen.add(cursor);
  }
  if (!unavailable && !reachedEnd && pagesRead >= maxPages)
    unavailable = 'history-budget-exceeded';
  return ReleaseRequirementsResolutionSchema.parse({
    schema: 'release-requirements-resolution/v1',
    results: unavailable
      ? requirements.map((requirement) => ({
          status: 'unavailable',
          requirement,
          reason: unavailable,
          ...(unavailableCause ? { cause: unavailableCause } : {}),
        }))
      : decisions,
    pagesRead,
    historyComplete: unavailable === null && historyComplete,
  });
}
