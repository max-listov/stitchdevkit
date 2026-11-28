import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { ReleaseAttempt } from '../engine/outcome-schema.ts';
import type { Pm2TemporaryProcessHistoryRecord } from '../node/read/pm2-temporary-contract.ts';
import type {
  Pm2TemporaryHistoricalProof,
  Pm2TemporaryReconciliationReceipt,
  Pm2TemporaryReconciliationRequest,
} from './pm2-temporary-reconciliation-contract.ts';

/** The provider owns native historical interpretation; the controller fences every returned claim. */
export function assertPm2TemporaryHistoricalProof(input: {
  request: Pm2TemporaryReconciliationRequest;
  attempts: readonly ReleaseAttempt[];
  proof: Pm2TemporaryHistoricalProof;
  permanentNames: readonly string[];
}): void {
  const { request, proof } = input;
  const keys = new Set<string>();
  const names = new Set<string>();
  const attempts = new Set<string>();
  for (const item of proof.registrations) {
    const attempt = input.attempts.find((one) => one.attemptId === item.attemptId);
    const registeredAt = Date.parse(item.registeredAt);
    if (
      !request.processNames.includes(item.processName) ||
      input.permanentNames.includes(item.processName) ||
      !input.permanentNames.includes(item.logicalProcess) ||
      !attempt ||
      !attempt.finishedAt ||
      canonicalDigest(attempt.observation) !== canonicalDigest(request.identity) ||
      !attempt.processActivation?.handoff ||
      !attempt.processActivation.selectedProcesses.includes(item.logicalProcess) ||
      attempt.processActivation.actions[item.logicalProcess] === 'skip' ||
      registeredAt < Date.parse(attempt.startedAt) ||
      registeredAt > Date.parse(attempt.finishedAt) ||
      !proof.evidenceDigests.includes(item.proofDigest)
    )
      throw new Error('temporary-pm2-historical-proof-conflict');
    const key = canonicalDigest({
      attemptId: item.attemptId,
      processName: item.processName,
      pmId: item.pmId,
      registeredAt: item.registeredAt,
    });
    if (keys.has(key)) throw new Error('temporary-pm2-historical-proof-conflict');
    keys.add(key);
    names.add(item.processName);
    attempts.add(item.attemptId);
  }
  if (
    names.size !== new Set(request.processNames).size ||
    attempts.size !== input.attempts.length
  )
    throw new Error('temporary-pm2-historical-proof-incomplete');
}

/** Receipt replay and node reads use the same binding checks. */
export function assertPm2TemporaryReconciliationReceipt(input: {
  receipt: Pm2TemporaryReconciliationReceipt;
  attempts: readonly ReleaseAttempt[];
  permanentNames: readonly string[];
}): void {
  const { receipt, attempts } = input;
  if (
    receipt.requestId !== receipt.request.requestId ||
    canonicalDigest(receipt.identity) !== canonicalDigest(receipt.request.identity) ||
    canonicalDigest(receipt.attempts) !== canonicalDigest(receipt.request.attempts) ||
    canonicalDigest([...receipt.absence.processNames].sort()) !==
      canonicalDigest([...receipt.request.processNames].sort()) ||
    canonicalDigest({
      request: receipt.request,
      proof: receipt.proof,
      absence: receipt.absence,
    }) !== receipt.proofDigest ||
    receipt.attempts.length !== attempts.length ||
    receipt.attempts.some(
      (reference) =>
        !attempts.some(
          (attempt) =>
            attempt.sha === reference.sha &&
            attempt.attemptId === reference.attemptId &&
            attempt.status !== 'running' &&
            attempt.finishedAt !== null,
        ),
    )
  )
    throw new Error('temporary-pm2-reconciliation-receipt-conflict');
  assertPm2TemporaryHistoricalProof({
    request: receipt.request,
    attempts,
    proof: receipt.proof,
    permanentNames: input.permanentNames,
  });
  if (
    canonicalDigest(receipt.records) !==
    canonicalDigest(
      reconciledPm2TemporaryRecords({
        request: receipt.request,
        proof: receipt.proof,
        proofDigest: receipt.proofDigest,
        reconciledAt: receipt.reconciledAt,
        attempts,
      }),
    )
  )
    throw new Error('temporary-pm2-reconciliation-receipt-conflict');
}

export function reconciledPm2TemporaryRecords(input: {
  request: Pm2TemporaryReconciliationRequest;
  proof: Pm2TemporaryHistoricalProof;
  proofDigest: string;
  reconciledAt: string;
  attempts: readonly ReleaseAttempt[];
}): Pm2TemporaryProcessHistoryRecord[] {
  return input.proof.registrations.map((item) => {
    const attempt = input.attempts.find((one) => one.attemptId === item.attemptId);
    if (!attempt) throw new Error('temporary-pm2-historical-attempt-missing');
    const registration: NonNullable<Pm2TemporaryProcessHistoryRecord['registration']> = {
      source: 'retained-evidence',
      pmId: item.pmId,
      registeredAt: item.registeredAt,
      proofDigest: item.proofDigest,
    };
    return {
      identity: input.request.identity,
      logicalProcess: item.logicalProcess,
      processName: item.processName,
      sha: attempt.sha,
      attemptId: item.attemptId,
      invocationId: attempt.invocationId ?? null,
      activationId: null,
      registrationId: canonicalDigest({
        identity: input.request.identity,
        processName: item.processName,
        registration,
      }),
      registration,
      state: 'reconciled-absent',
      observedAt: input.reconciledAt,
      originalDeletion: 'not-established',
      evidenceDigest: input.proofDigest,
    };
  });
}
