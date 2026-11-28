import { z } from 'zod';
import { canonicalDigest } from '../canonical-json.ts';
import { releaseOriginKeyId } from '../release-origin-identity.ts';
import { ADMISSION_WAIT_MAX_MS, OWNER_PROOF_FRESHNESS_MS } from './budgets.ts';
import { readConsumerOriginProfile } from './origin-profile.ts';
import {
  type ConsumerUpdateAdmissionResponse,
  ConsumerUpdateAdmissionResponseSchema,
  type ConsumerUpdateLease,
  ownerProofProtocolOf,
} from './owner-contract.ts';
import { readConsumerUpdateOwnerProof } from './owner-proof.ts';
import { launchOwnerContract } from './owner-protocol.ts';
import {
  admissionRecord,
  type ConsumerUpdateOwnerContext,
  isMissingOwnerRecord,
  listConsumerUpdateLeases,
  readConsumerUpdateLease,
  readOwnerRecord,
  writeOwnerRecord,
} from './owner-state.ts';
import {
  type ConsumerUpdateAuthorityInput,
  verifyConsumerUpdateAuthority,
} from './update-authority.ts';
import { consumerUpdaterRuntimeDigest } from './updater-runtime-digest.ts';

/** Native transport accepts only the issuer's signed receipt and exact independently observed proof. */
export async function deliverConsumerUpdateAdmission(
  input: {
    leaseId: string;
    generation: string;
    nonce: string;
    receipt: ConsumerUpdateAdmissionResponse['receipt'];
    exactProof: ConsumerUpdateAdmissionResponse['exactProof'];
  },
  context: ConsumerUpdateOwnerContext = {},
): Promise<void> {
  const response = ConsumerUpdateAdmissionResponseSchema.parse({
    receipt: input.receipt,
    exactProof: input.exactProof,
  });
  const lease = (await listConsumerUpdateLeases(context)).find(
    (candidate) => candidate.leaseId === input.leaseId,
  );
  if (
    lease?.phase !== 'awaiting-admission' ||
    lease.generation !== input.generation ||
    lease.nonce !== input.nonce
  )
    throw new Error('Consumer update admission live lease generation or nonce refused');
  await assertConsumerUpdateAdmission(lease, response, context);
  await writeOwnerRecord(
    admissionRecord(lease.launch.launchId),
    response,
    context,
    false,
  );
}

async function assertConsumerUpdateAdmission(
  lease: ConsumerUpdateLease,
  response: ConsumerUpdateAdmissionResponse,
  context: ConsumerUpdateOwnerContext = {},
): Promise<ConsumerUpdateAuthorityInput> {
  const exact = response.exactProof;
  if (
    canonicalDigest(exact.lease) !== canonicalDigest(lease) ||
    exact.supportedMutatorRevision !== lease.launch.updaterDigest ||
    response.receipt.quiescenceEvidenceRef !== `sha256:${canonicalDigest(exact)}`
  )
    throw new Error(
      'Consumer update admission exact proof lease, generation or nonce refused',
    );
  /* A proof in a form the target's worker does not read would be admitted here and refused there, after the quiescence it proves was spent. */
  if (
    ownerProofProtocolOf(exact) !==
    (await launchOwnerContract(lease.launch)).ownerProtocol
  )
    throw new Error(
      'Consumer update admission exact proof form is not the owner protocol of the target',
    );
  if (
    Date.parse(exact.capturedAt) > Date.now() ||
    Date.now() - Date.parse(exact.capturedAt) > OWNER_PROOF_FRESHNESS_MS
  )
    throw new Error('Consumer update admission native proof freshness refused');
  const profile = await readConsumerOriginProfile(context.profileInput);
  if (
    profile.status !== 'installed' ||
    releaseOriginKeyId(profile.publicKeyPem) !== lease.launch.originKeyId
  )
    throw new Error(
      'Consumer update admission independently approved origin key refused',
    );
  const authority = { receipt: response.receipt, publicKeyPem: profile.publicKeyPem };
  verifyConsumerUpdateAuthority(authority, {
    consumerRoot: lease.launch.consumerRoot,
    updaterDigest: lease.launch.updaterDigest,
  });
  if (
    (await consumerUpdaterRuntimeDigest(lease.launch.updaterRoot)) !==
    lease.launch.updaterDigest
  )
    throw new Error('Consumer update admitted updater runtime digest refused');
  return authority;
}

const CancellationSchema = z.strictObject({
  schema: z.literal('consumer-update-cancellation/v1'),
  launchId: z.uuid(),
});
export async function requestConsumerUpdateCancellation(
  launchId: string,
  context: ConsumerUpdateOwnerContext = {},
): Promise<void> {
  const parsed = z.uuid().parse(launchId);
  const lease = await readConsumerUpdateLease(parsed, context);
  if (
    lease?.phase === 'applying' ||
    lease?.phase === 'settling' ||
    lease?.phase === 'completed' ||
    lease?.phase === 'refused'
  )
    return;
  await writeOwnerRecord(
    `${parsed}.cancel.json`,
    CancellationSchema.parse({
      schema: 'consumer-update-cancellation/v1',
      launchId: parsed,
    }),
    context,
  );
}

/** No cancellation is consulted once the transaction has started. */
export async function awaitConsumerUpdateAdmission(
  lease: ConsumerUpdateLease,
  context: ConsumerUpdateOwnerContext = {},
  cancelled: () => boolean = () => false,
) {
  const waitMs = context.admissionWaitMs ?? ADMISSION_WAIT_MAX_MS;
  if (!Number.isFinite(waitMs) || waitMs < 1 || waitMs > ADMISSION_WAIT_MAX_MS)
    throw new Error('Consumer update admission wait budget refused');
  const deadline = Math.min(Date.parse(lease.launch.expiresAt), Date.now() + waitMs);
  while (Date.now() < deadline) {
    if (cancelled()) throw new Error('Consumer update cancelled before admission');
    try {
      CancellationSchema.parse(
        await readOwnerRecord(`${lease.launch.launchId}.cancel.json`, context),
      );
      throw new Error('Consumer update cancelled before admission');
    } catch (error) {
      if (!isMissingOwnerRecord(error)) throw error;
    }
    try {
      const response = ConsumerUpdateAdmissionResponseSchema.parse(
        await readOwnerRecord(admissionRecord(lease.launch.launchId), context),
      );
      const authority = await assertConsumerUpdateAdmission(lease, response, context);
      await readConsumerUpdateOwnerProof(lease, context);
      return { response, authority };
    } catch (error) {
      if (!isMissingOwnerRecord(error)) throw error;
    }
    await Bun.sleep(50);
  }
  throw new Error('Consumer update admission missing or expired before mutation');
}
