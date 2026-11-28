import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing, mkdirExactMode } from '../../../src/index.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { getReleaseProcesses, type ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { deployLockFile, getActiveReleaseSha } from '../engine/layout.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { pm2DaemonProbe } from '../host-apps/pm2/inventory.ts';
import { readTemporaryHistoryFile } from '../process/pm2-temporary-history.ts';
import {
  type Pm2TemporaryHistoricalVerification,
  Pm2TemporaryHistoricalVerificationSchema,
  type Pm2TemporaryReconciliationReceipt,
  Pm2TemporaryReconciliationReceiptSchema,
  type Pm2TemporaryReconciliationRequest,
  Pm2TemporaryReconciliationRequestSchema,
} from '../process/pm2-temporary-reconciliation-contract.ts';
import {
  assertPm2TemporaryHistoricalProof,
  assertPm2TemporaryReconciliationReceipt,
  reconciledPm2TemporaryRecords,
} from '../process/pm2-temporary-reconciliation-proof.ts';
import { pm2Home } from '../supervisor/pm2-home.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';

/** Read-only RPC and saved boot definition: no CLI call that could spawn a daemon. */
async function observeAbsence(processNames: readonly string[]) {
  const home = pm2Home();
  const daemon = await pm2DaemonProbe('pm2')({ timeoutMs: 10_000 });
  if (daemon.status !== 'running') {
    console.error('temporary-pm2-reconciliation-supervisor-unavailable:', daemon);
    throw new Error('temporary-pm2-reconciliation-supervisor-unavailable');
  }
  const names = z
    .array(z.looseObject({ name: z.string() }))
    .parse(daemon.rows)
    .map((row) => row.name);
  const dump = z
    .array(z.looseObject({ name: z.string() }))
    .parse(JSON.parse(await readFile(path.join(home, 'dump.pm2'), 'utf8')));
  if (
    processNames.some(
      (name) => names.includes(name) || dump.some((row) => row.name === name),
    )
  )
    throw new Error('temporary-pm2-reconciliation-registration-present');
  return {
    managerDigest: canonicalDigest(daemon.scope),
    socketInode: String((await lstat(path.join(home, 'rpc.sock'))).ino),
    processNames: [...processNames].sort(),
  };
}

/** An explicit new disposition, never a fabricated original delete receipt. */
export async function reconcilePm2TemporaryProcesses(input: {
  project: ReleaseProject;
  request: Pm2TemporaryReconciliationRequest;
  verifyHistorical(context: {
    request: Pm2TemporaryReconciliationRequest;
    attempts: readonly ReleaseAttempt[];
  }): Promise<Pm2TemporaryHistoricalVerification>;
  dryRun: boolean;
  expectedProofDigest?: string;
}): Promise<
  | { status: 'would-reconcile'; proofDigest: string; registrations: number }
  | Pm2TemporaryReconciliationReceipt
> {
  const request = Pm2TemporaryReconciliationRequestSchema.parse(input.request);
  if (
    canonicalDigest(resolveReleaseObservationIdentity(input.project)) !==
      canonicalDigest(request.identity) ||
    new Set(request.processNames).size !== request.processNames.length ||
    new Set(request.attempts.map((one) => one.attemptId)).size !== request.attempts.length
  )
    throw new Error('temporary-pm2-reconciliation-request-conflict');
  const permanentNames = getReleaseProcesses(input.project).map((one) => one.name);
  if (request.processNames.some((name) => permanentNames.includes(name)))
    throw new Error('temporary-pm2-reconciliation-permanent-target');
  const runtimeRoot = releaseRuntimeRoot(input.project);
  const runtime = path.join(runtimeRoot, 'state/runtime');
  const current = () =>
    getActiveReleaseSha({
      currentLink: path.join(runtimeRoot, 'current'),
      releasesRoot: path.join(runtimeRoot, 'releases'),
    });
  return withKernelFileLock(deployLockFile(runtimeRoot), async () => {
    if ((await current()) !== request.servingSha)
      throw new Error('temporary-pm2-reconciliation-serving-changed');
    const attempts: ReleaseAttempt[] = [];
    const verifyArchives = async () => {
      const found: ReleaseAttempt[] = [];
      for (const ref of request.attempts) {
        const raw = await readTemporaryHistoryFile(
          path.join(runtime, 'attempts', `${ref.sha}-${ref.attemptId}.json`),
        );
        const attempt = ReleaseAttemptSchema.parse(JSON.parse(raw));
        if (
          sha256Hex(raw) !== ref.sha256 ||
          attempt.sha !== ref.sha ||
          attempt.attemptId !== ref.attemptId ||
          attempt.status === 'running' ||
          !attempt.finishedAt
        )
          throw new Error('temporary-pm2-reconciliation-attempt-differs');
        found.push(attempt);
      }
      return found;
    };
    attempts.push(...(await verifyArchives()));
    const before = await observeAbsence(request.processNames);
    const proof = Pm2TemporaryHistoricalVerificationSchema.parse(
      await input.verifyHistorical({ request, attempts }),
    );
    if (proof.status !== 'verified')
      throw new Error(`temporary-pm2-reconciliation-${proof.reason}`);
    assertPm2TemporaryHistoricalProof({ request, attempts, proof, permanentNames });
    const repeated = Pm2TemporaryHistoricalVerificationSchema.parse(
      await input.verifyHistorical({ request, attempts }),
    );
    if (
      canonicalDigest(proof) !== canonicalDigest(repeated) ||
      canonicalDigest(before) !==
        canonicalDigest(await observeAbsence(request.processNames)) ||
      canonicalDigest(attempts) !== canonicalDigest(await verifyArchives()) ||
      (await current()) !== request.servingSha
    )
      throw new Error('temporary-pm2-reconciliation-proof-changed');
    const proofDigest = canonicalDigest({ request, proof, absence: before });
    if (input.dryRun)
      return {
        status: 'would-reconcile',
        proofDigest,
        registrations: proof.registrations.length,
      };
    if (input.expectedProofDigest !== proofDigest)
      throw new Error('temporary-pm2-reconciliation-preview-differs');
    const directory = path.join(runtime, 'pm2-temporary-reconciliations');
    const file = path.join(directory, `${request.requestId}.json`);
    const prior = await readTemporaryHistoryFile(file).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (prior !== null) {
      const receipt = Pm2TemporaryReconciliationReceiptSchema.parse(JSON.parse(prior));
      assertPm2TemporaryReconciliationReceipt({ receipt, attempts, permanentNames });
      if (
        receipt.proofDigest !== proofDigest ||
        canonicalDigest(receipt.request) !== canonicalDigest(request)
      )
        throw new Error('temporary-pm2-reconciliation-request-reused');
      return receipt;
    }
    const reconciledAt = new Date().toISOString();
    const receipt = Pm2TemporaryReconciliationReceiptSchema.parse({
      schema: 'pm2-temporary-process-reconciliation/v1',
      requestId: request.requestId,
      identity: request.identity,
      request,
      attempts: request.attempts,
      proof,
      absence: before,
      proofDigest,
      reconciledAt,
      records: reconciledPm2TemporaryRecords({
        request,
        proof,
        proofDigest,
        reconciledAt,
        attempts,
      }),
    });
    await mkdirExactMode(directory, { mode: 0o750, recursive: true });
    await writeFileAtomic(file, `${JSON.stringify(receipt)}\n`, { mode: 0o640 });
    return receipt;
  });
}
