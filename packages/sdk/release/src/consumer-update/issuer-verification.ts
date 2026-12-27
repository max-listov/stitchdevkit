import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { extractTargetUpdater } from '../../../src/consumer-update/bootstrap.ts';
import { fetchSuite } from '../../../src/consumer-update/fetch.ts';
import {
  type ConsumerUpdateAdmissionRequest,
  type ConsumerUpdateAdmissionResponse,
  type ConsumerUpdateOwnerProof,
  ConsumerUpdateOwnerStatusSchema,
} from '../../../src/consumer-update/owner-contract.ts';
import { verifyConsumerUpdateAuthority } from '../../../src/consumer-update/update-authority.ts';
import { consumerUpdaterRuntimeDigest } from '../../../src/consumer-update/updater-runtime-digest.ts';
import {
  readReleaseOriginPrivateKeySecure,
  releaseOriginKeyId,
  releaseOriginPublicKey,
} from '../../../src/release-origin-identity.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { NodeUpdateProofSchema } from '../node/update/contract.ts';
import type { ConsumerUpdateIssuerProfile } from './issuer-contract.ts';

const Status = z.object({
  installedVersion: z.string(),
  selfVerification: z.literal('verified'),
  proof: NodeUpdateProofSchema,
  consumerUpdates: ConsumerUpdateOwnerStatusSchema,
});

export function consumerUpdateProofFromStatus(
  caller: string,
  request: ConsumerUpdateAdmissionRequest,
  value: unknown,
): ConsumerUpdateOwnerProof {
  const parsed = Status.safeParse(value);
  if (!parsed.success)
    throw new Error('Consumer update peer status has no verified native owner proof');
  const status = parsed.data;
  if (
    status.proof.version !== status.installedVersion ||
    status.proof.planeVersion !== status.installedVersion ||
    status.proof.resident !== 'ready' ||
    status.proof.inventory.outcome !== 'ok' ||
    status.proof.inventory.errors !== 0
  )
    throw new Error('Consumer update peer installed native surface is not verified');
  const matches = status.consumerUpdates.proofs.filter(
    ({ lease }) => lease.leaseId === request.leaseId,
  );
  if (matches.length !== 1) {
    const refusal = status.consumerUpdates.refusals.find(
      (entry) => entry.leaseId === request.leaseId,
    );
    throw new Error('Consumer update peer has no unique live owner lease', {
      ...(refusal ? { cause: new Error(refusal.reason) } : {}),
    });
  }
  const proof = matches[0];
  if (!proof) throw new Error('Consumer update peer owner proof is missing');
  const lease = proof.lease;
  const now = Date.now();
  const fresh = (value: string) =>
    Date.parse(value) <= now && now - Date.parse(value) <= 60_000;
  if (
    !fresh(proof.capturedAt) ||
    !fresh(status.consumerUpdates.capturedAt) ||
    lease.launch.nodeId !== caller ||
    lease.phase !== 'awaiting-admission' ||
    lease.generation !== request.generation ||
    lease.nonce !== request.nonce ||
    proof.supportedMutatorRevision !== lease.launch.updaterDigest ||
    Date.parse(lease.launch.createdAt) > now ||
    Date.parse(lease.launch.expiresAt) <= now ||
    Date.parse(lease.launch.expiresAt) - Date.parse(lease.launch.createdAt) > 270_000
  )
    throw new Error(
      'Consumer update peer proof is stale or disagrees with the admitted operation',
    );
  return proof;
}

export async function readConsumerUpdateIssuerKeys(
  profile: ConsumerUpdateIssuerProfile,
  proof: ConsumerUpdateOwnerProof,
) {
  const publicKeyPem = await readFile(profile.publicKeyPath, 'utf8');
  const privateKeyPem = await readReleaseOriginPrivateKeySecure({
    file: profile.privateKeyPath,
    expectedUid: process.geteuid?.() ?? -1,
  });
  const keyId = releaseOriginKeyId(publicKeyPem);
  if (
    releaseOriginKeyId(releaseOriginPublicKey(privateKeyPem)) !== keyId ||
    proof.lease.launch.originKeyId !== keyId
  )
    throw new Error(
      'Consumer update issuer key disagrees with the independently approved origin',
    );
  return { publicKeyPem, privateKeyPem };
}

/** Reconstruct exact target bytes from the issuer's signed origin, never from the peer's path. */
export async function verifyConsumerUpdateIssuerTarget(
  profile: ConsumerUpdateIssuerProfile,
  proof: ConsumerUpdateOwnerProof,
  publicKeyPem: string,
): Promise<void> {
  await withRunScratch(
    { prefix: 'stitchdevkit-consumer-issue', base: profile.stateRoot },
    async (scratch) => {
      const selected = proof.lease.launch;
      const fetched = await fetchSuite({
        tag: `v${selected.suite.version}`,
        staging: path.join(scratch.root, 'suite'),
        originRoot: profile.originRoot,
        publicKeyPem,
        expectedSuiteDigest: selected.suite.suiteDigest,
      });
      if (
        fetched.suite.sourceSha !== selected.suite.sourceSha ||
        fetched.suite.version !== selected.suite.version
      )
        throw new Error('Consumer update issuer signed target identity refused');
      const extracted = await extractTargetUpdater({
        ...fetched,
        scratchBase: scratch.root,
      });
      try {
        if (
          (await consumerUpdaterRuntimeDigest(
            path.join(extracted.scratch.root, 'package'),
          )) !== selected.updaterDigest
        )
          throw new Error(
            'Consumer update issuer verified target runtime digest refused',
          );
      } finally {
        await extracted.scratch.release();
      }
    },
  );
}

export function assertConsumerUpdateCachedAdmission(
  response: ConsumerUpdateAdmissionResponse,
  proof: ConsumerUpdateOwnerProof,
  publicKeyPem: string,
): void {
  const launch = proof.lease.launch;
  const refusal =
    'Consumer update cached admission is expired or no longer belongs to this live operation';
  try {
    verifyConsumerUpdateAuthority(
      { receipt: response.receipt, publicKeyPem },
      { consumerRoot: launch.consumerRoot, updaterDigest: launch.updaterDigest },
    );
  } catch (cause) {
    throw new Error(refusal, { cause });
  }
  if (
    response.receipt.quiescenceEvidenceRef !==
      `sha256:${canonicalDigest(response.exactProof)}` ||
    canonicalDigest(response.exactProof.lease) !== canonicalDigest(proof.lease) ||
    response.exactProof.supportedMutatorRevision !== proof.supportedMutatorRevision
  )
    throw new Error(refusal);
}
