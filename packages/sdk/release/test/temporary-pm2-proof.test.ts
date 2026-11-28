import { expect, test } from 'bun:test';
import { sha256Hex } from '../../src/canonical-json.ts';
import type { Pm2TemporaryHistoricalProof } from '../src/process/pm2-temporary-reconciliation-contract.ts';
import { assertPm2TemporaryHistoricalProof } from '../src/process/pm2-temporary-reconciliation-proof.ts';
import { temporaryAttempt, temporaryIdentity } from './fixtures/temporary-pm2.ts';

test('historical evidence is fenced to exact attempt, time, physical and logical identity', () => {
  const attempt = temporaryAttempt();
  const digest = 'd'.repeat(64);
  const request = {
    requestId: crypto.randomUUID(),
    identity: temporaryIdentity,
    servingSha: attempt.sha,
    attempts: [
      {
        sha: attempt.sha,
        attemptId: attempt.attemptId,
        sha256: sha256Hex(JSON.stringify(attempt)),
      },
    ],
    processNames: ['overlap-west'],
  };
  const proof: Pm2TemporaryHistoricalProof = {
    status: 'verified',
    coverage: 'complete-for-requested-registrations',
    evidenceDigests: [digest],
    registrations: [
      {
        logicalProcess: 'service',
        processName: 'overlap-west',
        attemptId: attempt.attemptId,
        pmId: 3,
        registeredAt: new Date().toISOString(),
        proofDigest: digest,
      },
    ],
  };
  const validate = (next: Pm2TemporaryHistoricalProof) =>
    assertPm2TemporaryHistoricalProof({
      request,
      proof: next,
      attempts: [attempt],
      permanentNames: ['service'],
    });
  expect(() => validate(proof)).not.toThrow();
  for (const mutation of [
    { processName: 'service' },
    { logicalProcess: 'foreign' },
    { attemptId: crypto.randomUUID() },
    { registeredAt: '2000-01-01T00:00:00.000Z' },
    { proofDigest: 'e'.repeat(64) },
  ]) {
    const next = structuredClone(proof);
    const registration = next.registrations[0];
    if (!registration) throw new Error('expected registration');
    Object.assign(registration, mutation);
    expect(() => validate(next)).toThrow('historical-proof-conflict');
  }
  expect(() => validate({ ...proof, registrations: [] })).toThrow(
    'historical-proof-incomplete',
  );
  expect(() =>
    validate({
      ...proof,
      registrations: [...proof.registrations, ...proof.registrations],
    }),
  ).toThrow('historical-proof-conflict');
});
