import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { canonicalDigest } from 'stitchdevkit';
import {
  type ConsumerUpdateIssuerInput,
  ConsumerUpdateStatusUnavailableError,
  issueConsumerUpdateAdmission,
} from '../src/consumer-update/issuer.ts';
import { createConsumerIssuerTargetFixture } from './consumer-issuer-target-fixture.ts';
import { consumerUpdateIssuerFixture } from './consumer-update-issuer-fixture.ts';

test('issuer independently reads twice, signs exact proof and returns identical receipt on retry', async () => {
  const f = await consumerUpdateIssuerFixture();
  const first = await issueConsumerUpdateAdmission(f.input);
  const second = await issueConsumerUpdateAdmission(f.input);
  expect(second).toEqual(first);
  expect(first.receipt.quiescenceEvidenceRef).toBe(
    `sha256:${canonicalDigest(first.exactProof)}`,
  );
  expect(first.receipt.consumerRoot).toBe(f.proof.lease.launch.consumerRoot);
  expect(f.targets()).toBe(1);
  expect(f.calls).toHaveLength(3);
  expect(
    f.calls.every(
      (call) =>
        call.to === 'fixture-peer' && JSON.stringify(call.argv) === '["devkit-status"]',
    ),
  ).toBe(true);
});

type WireCallResult = Awaited<
  ReturnType<NonNullable<ConsumerUpdateIssuerInput['client']>['call']>
>;

/*
 * Wire answers a call it did not deliver with a non-zero code, as it answers a command that failed.
 * A node not reached, or without room for the call, is asked again; a status read the node refused,
 * or ran and failed, is its answer.
 */
test('a status read the node never received is asked again, and one it refused is not', async () => {
  const f = await consumerUpdateIssuerFixture();
  const answered = (over: Partial<WireCallResult>): WireCallResult => ({
    v: 7,
    id: randomUUID(),
    ts: new Date().toISOString(),
    from: 'fixture-peer',
    code: 1,
    stdout: '',
    stderr: '',
    failure: 'none',
    refusal: 'none',
    transportCause: null,
    retryAfterMs: null,
    detail: 'fixture',
    truncated: false,
    ...over,
  });
  const cases: [WireCallResult, boolean][] = [
    [answered({ failure: 'offline', transportCause: 'no-connected-lane' }), true],
    [answered({ failure: 'timeout', transportCause: 'acknowledgement-timeout' }), true],
    [
      answered({ failure: 'transport', transportCause: 'lane-lost-after-dispatch' }),
      true,
    ],
    [answered({ refusal: 'capacity', retryAfterMs: 1_000 }), true],
    [answered({ failure: 'denied' }), false],
    [answered({ refusal: 'policy' }), false],
    [answered({ failure: 'exec' }), false],
    [answered({ code: 3 }), false],
  ];
  for (const [result, retryable] of cases) {
    const refused = await issueConsumerUpdateAdmission({
      ...f.input,
      client: { ...f.input.client, call: async () => result },
    }).catch((error: unknown) => error);
    if (!(refused instanceof ConsumerUpdateStatusUnavailableError))
      throw new Error(
        `${result.failure}/${result.refusal}: not a status refusal: ${refused}`,
      );
    expect([result.failure, result.refusal, result.code, refused.retryable]).toEqual([
      result.failure,
      result.refusal,
      result.code,
      retryable,
    ]);
  }
});

test('request cannot select another root or signer and a non-granted caller performs no read', async () => {
  const f = await consumerUpdateIssuerFixture();
  await expect(
    issueConsumerUpdateAdmission({
      ...f.input,
      request: { ...f.input.request, consumerRoot: '/arbitrary' },
    }),
  ).rejects.toThrow();
  await expect(
    issueConsumerUpdateAdmission({ ...f.input, caller: 'other' }),
  ).rejects.toThrow('not admitted');
  expect(f.calls).toHaveLength(0);
});

test.each([
  'stale',
  'applying',
  'expired-launch',
  'wrong-node',
  'wrong-generation',
  'wrong-revision',
  'oversized-launch',
])('issuer refuses %s measured proof before target verification', async (mode) => {
  const f = await consumerUpdateIssuerFixture();
  const proof = structuredClone(f.proof);
  if (mode === 'stale') proof.capturedAt = new Date(Date.now() - 61_000).toISOString();
  if (mode === 'applying') proof.lease.phase = 'applying';
  if (mode === 'expired-launch')
    proof.lease.launch.expiresAt = new Date(Date.now() - 1).toISOString();
  if (mode === 'wrong-node') proof.lease.launch.nodeId = 'unrelated';
  if (mode === 'wrong-generation') proof.lease.generation = randomUUID();
  if (mode === 'wrong-revision') proof.supportedMutatorRevision = 'd'.repeat(64);
  if (mode === 'oversized-launch')
    proof.lease.launch.expiresAt = new Date(
      Date.parse(proof.lease.launch.createdAt) + 270_001,
    ).toISOString();
  f.setProof(proof);
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'stale or disagrees',
  );
  expect(f.targets()).toBe(0);
});

test('missing/unsupported proof and unverified native status cannot be inferred as quiescence', async () => {
  const f = await consumerUpdateIssuerFixture();
  f.setRead(() => ({ installedVersion: '0.195.2', selfVerification: 'verified' }));
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'no verified native owner proof',
  );
  f.setRead(() => ({ ...f.status(f.proof), selfVerification: 'failed' }));
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'no verified native owner proof',
  );
  expect(f.targets()).toBe(0);
});

test('approved public key must match both secure signing key and peer origin identity', async () => {
  const f = await consumerUpdateIssuerFixture();
  const proof = structuredClone(f.proof);
  proof.lease.launch.originKeyId = 'd'.repeat(64);
  f.setProof(proof);
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'independently approved origin',
  );
  expect(f.targets()).toBe(0);
});

test('changed lease between target verification and final read is never signed', async () => {
  const f = await consumerUpdateIssuerFixture();
  const changed = structuredClone(f.proof);
  changed.lease.lockIdentity.inode = '4';
  f.setRead((number) => f.status(number === 1 ? f.proof : changed));
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow('changed while');
  expect(f.targets()).toBe(1);
});

test('cached receipt cannot replay on a changed lock or generation', async () => {
  const f = await consumerUpdateIssuerFixture();
  await issueConsumerUpdateAdmission(f.input);
  const changed = structuredClone(f.proof);
  changed.lease.lockIdentity.inode = '4';
  f.setProof(changed);
  await expect(issueConsumerUpdateAdmission(f.input)).rejects.toThrow(
    'no longer belongs',
  );
});

test('cancelled issuance has no remote read or signature', async () => {
  const f = await consumerUpdateIssuerFixture();
  await expect(
    issueConsumerUpdateAdmission({
      ...f.input,
      signal: AbortSignal.abort(new Error('cancelled-fixture')),
    }),
  ).rejects.toThrow('cancelled-fixture');
  expect(f.calls).toHaveLength(0);
});

test('real issuer reconstructs the signed target independently and refuses a foreign peer runtime digest', async () => {
  const f = await consumerUpdateIssuerFixture();
  const target = await createConsumerIssuerTargetFixture(f.input.profile, f.proof);
  const proof = structuredClone(f.proof);
  proof.lease.launch.suite.suiteDigest = target.suiteDigest;
  proof.lease.launch.updaterDigest = target.updaterDigest;
  proof.supportedMutatorRevision = target.updaterDigest;
  f.setProof(proof);
  const { verifyTarget: _unitSeam, ...realInput } = f.input;
  const admitted = await issueConsumerUpdateAdmission(realInput);
  expect(admitted.receipt.updaterDigest).toBe(target.updaterDigest);
  expect(admitted.exactProof.lease.launch.suite.suiteDigest).toBe(target.suiteDigest);
  const wrong = structuredClone(proof);
  wrong.lease.leaseId = crypto.randomUUID();
  wrong.lease.launch.updaterDigest = 'd'.repeat(64);
  wrong.supportedMutatorRevision = wrong.lease.launch.updaterDigest;
  f.setProof(wrong);
  await expect(
    issueConsumerUpdateAdmission({
      ...realInput,
      request: { ...realInput.request, leaseId: wrong.lease.leaseId },
    }),
  ).rejects.toThrow('target runtime digest refused');
}, 30_000);
