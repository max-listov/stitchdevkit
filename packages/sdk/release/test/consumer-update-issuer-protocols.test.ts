import { expect, test } from 'bun:test';
import { canonicalDigest } from 'stitchdevkit';
import { ownerProofOf } from '../../src/consumer-update/owner-contract.ts';
import type { OwnerProtocol } from '../../src/consumer-update/owner-protocol.ts';
import { issueConsumerUpdateAdmission } from '../src/consumer-update/issuer.ts';
import { consumerUpdateIssuerFixture } from './consumer-update-issuer-fixture.ts';

/*
 * A node measures a lease in the form its target's worker reads, so the status an issuer reads from
 * a peer holds that form. The issuer signs the exact bytes it measured and returns them.
 */
const PROTOCOLS: OwnerProtocol[] = ['v2'];

test.each(PROTOCOLS)(
  'the issuer signs a proof of protocol %s exactly as measured',
  async (protocol) => {
    const f = await consumerUpdateIssuerFixture();
    const proof = ownerProofOf(protocol, {
      lease: f.proof.lease,
      capturedAt: f.proof.capturedAt,
      supportedMutatorRevision: f.proof.supportedMutatorRevision,
    });
    f.setProof(proof);
    const admitted = await issueConsumerUpdateAdmission(f.input);
    expect(admitted.exactProof).toEqual(proof);
    expect(admitted.exactProof.schema).toBe(`consumer-update-owner-proof/${protocol}`);
    expect(admitted.receipt.quiescenceEvidenceRef).toBe(
      `sha256:${canonicalDigest(proof)}`,
    );
  },
);

test.each(['consumer-update-owner-proof/v1', 'consumer-update-owner-proof/v3'])(
  'a proof of a protocol this issuer does not know (%s) is not read as quiescence',
  async (schema) => {
    const f = await consumerUpdateIssuerFixture();
    const status = f.status(f.proof);
    const unknown = { ...f.proof, schema };
    f.setRead(() => ({
      ...status,
      consumerUpdates: { ...status.consumerUpdates, proofs: [unknown] },
    }));
    await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
      'no verified native owner proof',
    );
    expect(f.targets()).toBe(0);
  },
);
