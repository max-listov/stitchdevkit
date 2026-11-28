import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { AUTHORITY_VALIDITY_MAX_MS } from '../src/consumer-update/budgets.ts';
import {
  signConsumerUpdateAuthority,
  verifyConsumerUpdateAuthority,
} from '../src/consumer-update/update-authority.ts';

const ROOT = '/srv/consumer';
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const keys = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function signed(
  overrides: {
    issuedAt?: number;
    expiresAt?: number;
    consumerRoot?: string;
    updaterDigest?: string;
  } = {},
) {
  const now = Date.now();
  return {
    publicKeyPem: keys.publicKey,
    receipt: signConsumerUpdateAuthority(
      {
        schema: 'consumer-update-authority/v2',
        consumerRoot: overrides.consumerRoot ?? ROOT,
        updaterDigest: overrides.updaterDigest ?? DIGEST,
        protocol: 'owner-file/v1',
        issuedAt: new Date(overrides.issuedAt ?? now - 1000).toISOString(),
        expiresAt: new Date(overrides.expiresAt ?? now + 60_000).toISOString(),
        quiescenceEvidenceRef: 'sha256:fixture',
      },
      keys.privateKey,
    ),
  };
}
const expected = { consumerRoot: ROOT, updaterDigest: DIGEST };

test('a receipt for this root and updater inside its validity is accepted', () => {
  expect(() => verifyConsumerUpdateAuthority(signed(), expected)).not.toThrow();
});

test('every way a receipt can disagree with its holder is refused with its own reason', () => {
  const now = Date.now();
  const stranger = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).publicKey;
  const tampered = signed();
  const cases: Array<[string, () => void, string]> = [
    [
      'a receipt altered after signing',
      () =>
        verifyConsumerUpdateAuthority(
          {
            ...tampered,
            receipt: { ...tampered.receipt, updaterDigest: OTHER_DIGEST },
          },
          expected,
        ),
      'signature',
    ],
    [
      'a key that did not sign it',
      () =>
        verifyConsumerUpdateAuthority({ ...signed(), publicKeyPem: stranger }, expected),
      'signature',
    ],
    [
      'an expired receipt',
      () =>
        verifyConsumerUpdateAuthority(
          signed({ issuedAt: now - 120_000, expiresAt: now - 1000 }),
          expected,
        ),
      'validity',
    ],
    [
      'a receipt issued in the future',
      () =>
        verifyConsumerUpdateAuthority(
          signed({ issuedAt: now + 60_000, expiresAt: now + 120_000 }),
          expected,
        ),
      'validity',
    ],
    [
      'a receipt valid for longer than the finite maximum',
      () =>
        verifyConsumerUpdateAuthority(
          signed({ expiresAt: now + AUTHORITY_VALIDITY_MAX_MS + 60_000 }),
          expected,
        ),
      'validity',
    ],
    [
      'another consumer root',
      () =>
        verifyConsumerUpdateAuthority(signed({ consumerRoot: '/srv/other' }), expected),
      'root or updater revision',
    ],
    [
      'another updater revision',
      () =>
        verifyConsumerUpdateAuthority(signed({ updaterDigest: OTHER_DIGEST }), expected),
      'root or updater revision',
    ],
  ];
  for (const [label, attempt, reason] of cases) expect(attempt, label).toThrow(reason);
});

test('a v1 receipt, which still carried a separate sole-mutator field, has no reader', () => {
  const current = signed();
  /* Round-tripped through JSON, as a stored v1 file reaches a reader: untyped bytes. */
  const v1 = JSON.parse(
    JSON.stringify({
      ...current.receipt,
      schema: 'consumer-update-authority/v1',
      soleMutatorRevision: DIGEST,
    }),
  );
  expect(() =>
    verifyConsumerUpdateAuthority({ ...current, receipt: v1 }, expected),
  ).toThrow();
});

test('a receipt of another schema is refused naming both versions and the update order', () => {
  const current = signed();
  for (const issued of ['consumer-update-authority/v1', 'consumer-update-authority/v3']) {
    const foreign = JSON.parse(JSON.stringify({ ...current.receipt, schema: issued }));
    let refusal = '';
    try {
      verifyConsumerUpdateAuthority({ ...current, receipt: foreign }, expected);
    } catch (cause) {
      refusal = cause instanceof Error ? cause.message : String(cause);
    }
    expect(refusal).toContain(`issued ${issued}`);
    expect(refusal).toContain('reads consumer-update-authority/v2');
    expect(refusal).toContain('Update the node surface first, then consumers');
    expect(refusal).toContain('downgrade needs the node on the same or an older suite');
  }
});
