import { expect, test } from 'bun:test';
import { canonicalDigest } from 'stitchdevkit';
import { ownerProofOf } from '../../src/consumer-update/owner-contract.ts';
import type { OwnerProtocol } from '../../src/consumer-update/owner-protocol.ts';
import { issueConsumerUpdateAdmission } from '../src/consumer-update/issuer.ts';
import { consumerUpdateIssuerFixture } from './consumer-update-issuer-fixture.ts';

/*
 * A node measures a lease in the form its target's worker reads, so the status an issuer reads from
 * a peer holds whichever form that is. The issuer signs the exact bytes it measured and returns them.
 */
const FORMS: [
  OwnerProtocol,
  'consumer-update-owner-proof/v1' | 'consumer-update-owner-proof/v2',
  boolean,
][] = [
  ['v1-invocations', 'consumer-update-owner-proof/v1', true],
  ['v1', 'consumer-update-owner-proof/v1', false],
  ['v2', 'consumer-update-owner-proof/v2', false],
];

test.each(FORMS)(
  'the issuer signs a proof of protocol %s exactly as measured',
  async (protocol, schema, field) => {
    const f = await consumerUpdateIssuerFixture();
    const proof = ownerProofOf(protocol, {
      lease: f.proof.lease,
      capturedAt: f.proof.capturedAt,
      supportedMutatorRevision: f.proof.supportedMutatorRevision,
    });
    f.setProof(proof);
    const admitted = await issueConsumerUpdateAdmission(f.input);
    expect(admitted.exactProof).toEqual(proof);
    expect(admitted.exactProof.schema).toBe(schema);
    expect('legacyInvocationIds' in admitted.exactProof).toBe(field);
    expect(admitted.receipt.quiescenceEvidenceRef).toBe(
      `sha256:${canonicalDigest(proof)}`,
    );
  },
);

test('a proof of a protocol this issuer does not know is not read as quiescence', async () => {
  const f = await consumerUpdateIssuerFixture();
  const status = f.status(f.proof);
  const unknown = { ...f.proof, schema: 'consumer-update-owner-proof/v3' };
  f.setRead(() => ({
    ...status,
    consumerUpdates: { ...status.consumerUpdates, proofs: [unknown] },
  }));
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'no verified native owner proof',
  );
  expect(f.targets()).toBe(0);
});
