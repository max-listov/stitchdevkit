import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import type { HostAppsCatalog } from '../host-apps/contract.ts';
import {
  type Pm2TemporaryProcessHistoryRecord,
  Pm2TemporaryProcessHistoryRecordSchema,
  type Pm2TemporaryProcessPage,
  Pm2TemporaryProcessPageSchema,
  type Pm2TemporaryProcessReadInput,
} from '../node/read/pm2-temporary-contract.ts';
import { Pm2TemporaryReconciliationReceiptSchema } from './pm2-temporary-reconciliation-contract.ts';
import { assertPm2TemporaryReconciliationReceipt } from './pm2-temporary-reconciliation-proof.ts';
import { ProcessActivationEvidenceSchema } from './process-activation.ts';

type Reason = Extract<Pm2TemporaryProcessPage, { status: 'unavailable' }>['reason'];
export class Pm2TemporaryHistoryFailure extends Error {
  constructor(
    readonly reason: Reason,
    options?: ErrorOptions & { file?: string },
  ) {
    super(`temporary-pm2-${reason}${options?.file ? `: ${options.file}` : ''}`, options);
  }
}

/**
 * One history file read with its schema. A file that does not parse is refused by its path, because
 * a schema error alone names fields, not the record: a node log once held thousands of `ZodError`
 * paths into one archived attempt and nothing said which of three hundred files it was.
 */
function parseHistoryFile<T>(file: string, raw: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(raw));
  } catch (cause) {
    throw new Pm2TemporaryHistoryFailure('history-corrupt', { cause, file });
  }
}

export async function readTemporaryHistoryFile(file: string): Promise<string> {
  const stat = await lstat(file);
  if (!stat.isFile()) throw new Pm2TemporaryHistoryFailure('history-corrupt');
  if (stat.size > 2_097_152) throw new Pm2TemporaryHistoryFailure('limit-exceeded');
  const raw = await readFile(file, 'utf8');
  if (Buffer.byteLength(raw) > 2_097_152)
    throw new Pm2TemporaryHistoryFailure('limit-exceeded');
  return raw;
}

async function filesAt(directory: string, optional = false): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (optional && isMissing(error)) return [];
      throw error;
    },
  );
  if (entries.length > 2048) throw new Pm2TemporaryHistoryFailure('limit-exceeded');
  return entries
    .filter((entry) => entry.name.endsWith('.json'))
    .map((entry) => path.join(directory, entry.name))
    .sort();
}

/** Only the engine's existing attempt archives and its separate reconciliation receipts. */
export async function readPm2TemporaryProcessHistory(input: {
  deployment: HostAppsCatalog['deployments'][number];
  processNames: readonly string[];
}): Promise<Pm2TemporaryProcessHistoryRecord[]> {
  const { deployment } = input;
  const permanent = deployment.targets.flatMap((target) =>
    target.kind === 'pm2' ? [target.processName] : [],
  );
  if (input.processNames.some((name) => permanent.includes(name)))
    throw new Pm2TemporaryHistoryFailure('permanent-target');
  const runtime = path.join(deployment.runtimeRoot, 'state/runtime');
  const records: Pm2TemporaryProcessHistoryRecord[] = [];
  const archives = await filesAt(path.join(runtime, 'attempts'));
  let totalBytes = 0;
  const readBounded = async (file: string) => {
    const raw = await readTemporaryHistoryFile(file);
    totalBytes += Buffer.byteLength(raw);
    if (totalBytes > 67_108_864) throw new Pm2TemporaryHistoryFailure('limit-exceeded');
    return raw;
  };
  for (const file of archives) {
    const raw = await readBounded(file);
    const attempt = parseHistoryFile(file, raw, ReleaseAttemptSchema);
    if (path.basename(file) !== `${attempt.sha}-${attempt.attemptId}.json`)
      throw new Pm2TemporaryHistoryFailure('history-conflicting', { file });
    let activation = attempt.processActivation;
    // The running attempt's latest durable activation checkpoint lives in its candidate metadata.
    if (attempt.status === 'running') {
      const metadataFile = path.join(
        deployment.runtimeRoot,
        'releases',
        attempt.sha,
        '.release.json',
      );
      const metadata = await readBounded(metadataFile).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (metadata) {
        const parsed = z
          .object({ processActivation: z.unknown().optional() })
          .parse(JSON.parse(metadata));
        const checkpoint = ProcessActivationEvidenceSchema.safeParse(
          parsed.processActivation,
        );
        if (
          checkpoint.success &&
          checkpoint.data.temporaryProcesses?.activation.attemptId === attempt.attemptId
        )
          activation = checkpoint.data;
      }
    }
    const temporary = activation?.temporaryProcesses;
    if (!temporary) continue;
    // Ordinary verification carries the retained serving contract; it did not create that registration.
    if (
      attempt.command === 'verify' &&
      temporary.activation.attemptId !== attempt.attemptId
    )
      continue;
    if (
      canonicalDigest(attempt.observation) !== canonicalDigest(deployment.identity) ||
      temporary.activation.attemptId !== attempt.attemptId ||
      temporary.activation.sha !== attempt.sha ||
      temporary.activation.invocationId !== (attempt.invocationId ?? null)
    )
      throw new Pm2TemporaryHistoryFailure('history-conflicting');
    for (const entry of temporary.entries) {
      if (!input.processNames.includes(entry.processName)) continue;
      if (permanent.includes(entry.processName))
        throw new Pm2TemporaryHistoryFailure('history-conflicting');
      const registration: Pm2TemporaryProcessHistoryRecord['registration'] =
        entry.registration
          ? {
              source: 'native-registration',
              pmId: entry.registration.pmId,
              createdAt: entry.registration.createdAt,
            }
          : null;
      records.push(
        Pm2TemporaryProcessHistoryRecordSchema.parse({
          identity: deployment.identity,
          logicalProcess: entry.logicalProcess,
          processName: entry.processName,
          sha: attempt.sha,
          attemptId: attempt.attemptId,
          invocationId: attempt.invocationId ?? null,
          activationId: temporary.activation.activationId,
          registrationId: registration
            ? canonicalDigest({
                identity: deployment.identity,
                processName: entry.processName,
                registration,
              })
            : null,
          registration,
          state: entry.state,
          observedAt: entry.observedAt,
          originalDeletion:
            entry.state === 'retired' ? 'observed-after-cleanup' : 'not-established',
          evidenceDigest: canonicalDigest(temporary),
        }),
      );
    }
  }
  for (const file of await filesAt(
    path.join(runtime, 'pm2-temporary-reconciliations'),
    true,
  )) {
    const receipt = parseHistoryFile(
      file,
      await readBounded(file),
      Pm2TemporaryReconciliationReceiptSchema,
    );
    if (
      path.basename(file) !== `${receipt.requestId}.json` ||
      canonicalDigest(receipt.identity) !== canonicalDigest(deployment.identity)
    )
      throw new Pm2TemporaryHistoryFailure('history-conflicting');
    const attempts = [];
    for (const reference of receipt.attempts) {
      const attemptFile = path.join(
        runtime,
        'attempts',
        `${reference.sha}-${reference.attemptId}.json`,
      );
      const raw = await readBounded(attemptFile);
      if (sha256Hex(raw) !== reference.sha256)
        throw new Pm2TemporaryHistoryFailure('history-conflicting', {
          file: attemptFile,
        });
      attempts.push(parseHistoryFile(attemptFile, raw, ReleaseAttemptSchema));
    }
    try {
      assertPm2TemporaryReconciliationReceipt({
        receipt,
        attempts,
        permanentNames: permanent,
      });
    } catch (cause) {
      throw new Pm2TemporaryHistoryFailure('history-conflicting', { cause });
    }
    for (const record of receipt.records)
      if (input.processNames.includes(record.processName)) {
        if (permanent.includes(record.processName))
          throw new Pm2TemporaryHistoryFailure('history-conflicting');
        records.push(record);
      }
  }
  return records.sort(
    (a, b) =>
      a.observedAt.localeCompare(b.observedAt) ||
      a.processName.localeCompare(b.processName) ||
      a.attemptId.localeCompare(b.attemptId),
  );
}

export async function readPm2TemporaryProcessPage(input: {
  catalog: HostAppsCatalog;
  request: Pm2TemporaryProcessReadInput;
}): Promise<Pm2TemporaryProcessPage> {
  const schema = 'pm2-temporary-process-page/v1';
  try {
    const deployment = input.catalog.deployments.find(
      (one) => canonicalDigest(one.identity) === canonicalDigest(input.request.identity),
    );
    if (!deployment)
      return { schema, status: 'unavailable', reason: 'unknown-deployment' };
    const records = await readPm2TemporaryProcessHistory({
      deployment,
      processNames: input.request.processNames,
    });
    for (const name of input.request.processNames) {
      const selected = records.filter((record) => record.processName === name);
      if (
        selected.length === 0 ||
        selected.some(
          (record) => record.state === 'planned' || record.state === 'unavailable',
        )
      )
        return { schema, status: 'unavailable', reason: 'history-incomplete' };
    }
    const revision = canonicalDigest({
      catalogRevision: input.catalog.revision,
      names: [...input.request.processNames].sort(),
      records,
    });
    const offset = input.request.after ? Number(input.request.after.split('_')[2]) : 0;
    if (
      input.request.after &&
      (input.request.after.split('_')[1] !== revision || offset > records.length)
    )
      return { schema, status: 'stale-cursor' };
    const page = records.slice(offset, offset + input.request.limit);
    const complete = offset + page.length === records.length;
    const result = Pm2TemporaryProcessPageSchema.parse({
      schema,
      status: 'ok',
      revision,
      records: page,
      complete,
      nextCursor: complete ? null : `ptp1_${revision}_${offset + page.length}`,
    });
    if (Buffer.byteLength(JSON.stringify(result)) > 262_144)
      return { schema, status: 'unavailable', reason: 'limit-exceeded' };
    return result;
  } catch (error) {
    console.error('temporary-pm2-history-unavailable:', error);
    return {
      schema,
      status: 'unavailable',
      reason:
        error instanceof Pm2TemporaryHistoryFailure
          ? error.reason
          : isMissing(error)
            ? 'history-unavailable'
            : 'history-corrupt',
    };
  }
}
