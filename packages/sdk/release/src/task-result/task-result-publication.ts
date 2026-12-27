import { z } from 'zod';
import {
  type TaskResultBuildProof,
  TaskResultHttpRegistryReceiptSchema,
  type TaskResultPublicationProof,
  TaskResultPublicationProofSchema,
  type TaskResultRegistryReceipt,
} from '../../../quality/src/task-result-contract.ts';
import { verifyTaskResultProof } from '../../../quality/src/task-result-proof.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { verifyTaskResultBuildProof } from './task-result-build.ts';
import {
  TASK_RESULT_ARCHIVE_MAX_BYTES,
  taskResultBytesDigest,
} from './task-result-package.ts';

const TaskResultRegistryObservationSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('published'),
    receipt: TaskResultHttpRegistryReceiptSchema,
    archiveUrl: z
      .url()
      .refine(
        (value) =>
          /^https?:\/\//.test(value) &&
          !new URL(value).username &&
          !new URL(value).password,
      ),
  }),
  z.strictObject({ status: z.literal('absent') }),
  z.strictObject({ status: z.literal('unavailable') }),
]);
/** Installed authority observes metadata; the library fetches and hashes the actual registry archive. */
export interface TaskResultRegistryObserver {
  observe(input: {
    registry: string;
    package: string;
    version: string;
    signal: AbortSignal;
  }): Promise<unknown>;
}
const TaskResultPublicationVerificationSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('verified'),
    proofs: z.array(TaskResultPublicationProofSchema).min(1).max(64),
  }),
  z.strictObject({
    status: z.literal('not-published'),
    reason: z.literal('registry-absent'),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum(['registry-unavailable', 'registry-bytes-unavailable']),
  }),
  z.strictObject({
    status: z.literal('refused'),
    reason: z.enum([
      'build-proof-invalid',
      'mixed-package-builds',
      'registry-receipt-invalid',
      'registry-receipt-foreign',
      'published-bytes-mismatch',
    ]),
  }),
]);
export type TaskResultPublicationVerification = z.infer<
  typeof TaskResultPublicationVerificationSchema
>;
export function verifyTaskResultPublicationProof(
  input: unknown,
): TaskResultPublicationProof {
  return verifyTaskResultProof(input, 'publication', canonicalDigest);
}
/** Typed ownership of this validation failure; callers never classify its text. */
export class MixedTaskResultBuildsError extends Error {
  constructor() {
    super('mixed-package-builds');
    this.name = 'MixedTaskResultBuildsError';
  }
}
/** Both registry transports use the same package-build and byte-bound proof checks. */
export function validatedTaskResultBuilds(input: unknown): TaskResultBuildProof[] {
  const builds = z
    .array(z.unknown())
    .min(1)
    .max(64)
    .parse(input)
    .map(verifyTaskResultBuildProof);
  const first = builds[0];
  if (!first) throw new Error('build-proof-invalid');
  if (
    builds.some(
      (build) =>
        build.project !== first.project ||
        build.registry !== first.registry ||
        build.package !== first.package ||
        build.version !== first.version ||
        build.sourceSha !== first.sourceSha ||
        build.archiveDigest !== first.archiveDigest,
    ) ||
    new Set(builds.map((build) => canonicalDigest(build.result))).size !== builds.length
  )
    throw new MixedTaskResultBuildsError();
  return builds;
}

export function taskResultProofsFromDigest(input: {
  builds: TaskResultBuildProof[];
  buildEventId: string;
  publicationEventId: string;
  receipt: TaskResultRegistryReceipt;
  archiveDigest: string;
  verifiedAt: string;
}): TaskResultPublicationVerification {
  const first = input.builds[0];
  if (!first) return { status: 'refused', reason: 'build-proof-invalid' };
  if (
    input.receipt.registry !== first.registry ||
    input.receipt.package !== first.package ||
    input.receipt.version !== first.version ||
    input.receipt.sourceSha !== first.sourceSha ||
    input.receipt.archiveDigest !== first.archiveDigest
  )
    return { status: 'refused', reason: 'registry-receipt-foreign' };
  if (input.archiveDigest !== first.archiveDigest)
    return { status: 'refused', reason: 'published-bytes-mismatch' };
  try {
    const proofs = input.builds.map((build) => {
      const body = {
        schema: 'task-result-publication/v1',
        buildEventId: input.buildEventId,
        publicationEventId: input.publicationEventId,
        build,
        registryReceipt: input.receipt,
        verifiedAt: input.verifiedAt,
      };
      return verifyTaskResultPublicationProof({ ...body, digest: canonicalDigest(body) });
    });
    return { status: 'verified', proofs };
  } catch {
    return { status: 'refused', reason: 'registry-receipt-invalid' };
  }
}
async function publishedBytes(url: string, signal: AbortSignal): Promise<Uint8Array> {
  let current = url;
  let response: Response | null = null;
  for (let redirects = 0; redirects <= 5; redirects++) {
    response = await fetch(current, { signal, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || redirects === 5) throw new Error('registry-archive-redirect-budget');
    const next = new URL(location, current);
    if (!['http:', 'https:'].includes(next.protocol) || next.username || next.password)
      throw new Error('registry-archive-redirect-invalid');
    current = next.href;
  }
  if (!response) throw new Error('registry-archive-unavailable');
  if (!response.ok || !response.body) throw new Error('registry-archive-unavailable');
  const length = response.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > TASK_RESULT_ARCHIVE_MAX_BYTES))
    throw new Error('registry-archive-budget');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const value = await reader.read();
      if (value.done) break;
      size += value.value.byteLength;
      if (size > TASK_RESULT_ARCHIVE_MAX_BYTES) {
        await reader.cancel();
        throw new Error('registry-archive-budget');
      }
      chunks.push(value.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
/** Local tarballs alone cannot produce this receipt: the registry must answer and serve identical bytes. */
export async function verifyPublishedTaskResults(input: {
  builds: TaskResultBuildProof[];
  buildEventId: string;
  publicationEventId: string;
  registryObserver: TaskResultRegistryObserver;
  now?: () => Date;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<TaskResultPublicationVerification> {
  let builds: TaskResultBuildProof[];
  try {
    builds = validatedTaskResultBuilds(input.builds);
  } catch (error) {
    return {
      status: 'refused',
      reason:
        error instanceof MixedTaskResultBuildsError
          ? 'mixed-package-builds'
          : 'build-proof-invalid',
    };
  }
  const first = builds[0];
  if (!first) return { status: 'refused', reason: 'build-proof-invalid' };
  const timeout = z
    .number()
    .int()
    .min(1)
    .max(60_000)
    .parse(input.timeoutMs ?? 15_000);
  const signal = AbortSignal.any([
    AbortSignal.timeout(timeout),
    ...(input.signal ? [input.signal] : []),
  ]);
  let raw: unknown;
  let cancel = () => {};
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new Error('registry-observation-aborted'));
      signal.addEventListener('abort', cancel, { once: true });
    });
    raw = await Promise.race([
      input.registryObserver.observe({
        registry: first.registry,
        package: first.package,
        version: first.version,
        signal,
      }),
      aborted,
    ]);
  } catch {
    return { status: 'unavailable', reason: 'registry-unavailable' };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  const observed = TaskResultRegistryObservationSchema.safeParse(raw);
  if (!observed.success) return { status: 'refused', reason: 'registry-receipt-invalid' };
  if (observed.data.status === 'absent')
    return { status: 'not-published', reason: 'registry-absent' };
  if (observed.data.status === 'unavailable')
    return { status: 'unavailable', reason: 'registry-unavailable' };
  const receipt = observed.data.receipt;
  if (
    receipt.registry !== first.registry ||
    receipt.package !== first.package ||
    receipt.version !== first.version ||
    receipt.sourceSha !== first.sourceSha ||
    receipt.archiveDigest !== first.archiveDigest
  )
    return { status: 'refused', reason: 'registry-receipt-foreign' };
  let bytes: Uint8Array;
  try {
    bytes = await publishedBytes(observed.data.archiveUrl, signal);
  } catch {
    return { status: 'unavailable', reason: 'registry-bytes-unavailable' };
  }
  return taskResultProofsFromDigest({
    builds,
    buildEventId: input.buildEventId,
    publicationEventId: input.publicationEventId,
    receipt,
    archiveDigest: taskResultBytesDigest(bytes),
    verifiedAt: (input.now?.() ?? new Date()).toISOString(),
  });
}
