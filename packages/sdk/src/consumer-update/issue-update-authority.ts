import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from '../canonical-json.ts';
import { durableFiles } from '../durable-file.ts';
import { readReleaseOriginPrivateKeySecure } from '../release-origin-identity.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../wire-primitives.ts';
import {
  AUTHORITY_VALIDITY_MAX_MS,
  CUTOVER_EVIDENCE_FRESHNESS_MS,
  OWNER_METADATA_MAX_BYTES,
} from './budgets.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_SCHEMA,
  signConsumerUpdateAuthority,
} from './update-authority.ts';
import { consumerUpdaterRuntimeDigest } from './updater-runtime-digest.ts';

/** Launcher-owned evidence, produced after draining legacy jobs and fencing all supported entrypoints. */
const CutoverEvidence = z.strictObject({
  schema: z.literal('consumer-updater-cutover/v1'),
  consumerRoot: z.string().startsWith('/'),
  updaterDigest: Sha256HexSchema,
  soleMutatorRevision: Sha256HexSchema,
  capturedAt: UtcInstantSchema,
});

/** Existing approved origin signing key issues admission; this never creates a key or asserts quiescence. */
export async function issueConsumerUpdateAuthority(input: {
  consumerRoot: string;
  updaterRoot: string;
  evidencePath: string;
  privateKeyPath: string;
  expiresAt: string;
  outputPath: string;
}) {
  const boundary = await createManagedFileBoundary({
    root: path.dirname(path.resolve(input.evidencePath)),
    maxReadBytes: OWNER_METADATA_MAX_BYTES,
  });
  const evidenceSource = await boundary.read(path.basename(input.evidencePath), {
    rejectSymlinks: true,
    singleLink: true,
    stable: true,
  });
  const evidence = CutoverEvidence.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(evidenceSource.bytes)),
  );
  const updaterDigest = await consumerUpdaterRuntimeDigest(
    path.resolve(input.updaterRoot),
  );
  const now = Date.now();
  if (
    evidence.consumerRoot !== path.resolve(input.consumerRoot) ||
    evidence.updaterDigest !== updaterDigest ||
    evidence.soleMutatorRevision !== updaterDigest
  )
    throw new Error(
      'Updater cutover evidence does not bind the selected root and runtime',
    );
  if (
    Date.parse(evidence.capturedAt) > now ||
    now - Date.parse(evidence.capturedAt) > CUTOVER_EVIDENCE_FRESHNESS_MS
  )
    throw new Error('Updater cutover evidence is not fresh');
  const expiresAt = UtcInstantSchema.parse(input.expiresAt);
  if (
    Date.parse(expiresAt) <= now ||
    Date.parse(expiresAt) - now > AUTHORITY_VALIDITY_MAX_MS
  )
    throw new Error('Updater admission expiry exceeds its finite validity');
  const expectedUid = process.geteuid?.();
  if (expectedUid === undefined) throw new Error('Origin signing owner is unavailable');
  const privateKeyPem = await readReleaseOriginPrivateKeySecure({
    file: input.privateKeyPath,
    expectedUid,
  });
  const receipt = signConsumerUpdateAuthority(
    {
      schema: CONSUMER_UPDATE_AUTHORITY_SCHEMA,
      consumerRoot: path.resolve(input.consumerRoot),
      updaterDigest,
      protocol: 'owner-file/v1',
      issuedAt: new Date(now).toISOString(),
      expiresAt,
      quiescenceEvidenceRef: `sha256:${canonicalDigest(evidence)}`,
    },
    privateKeyPem,
  );
  await durableFiles.replace(
    `${JSON.stringify(receipt, null, 2)}\n`,
    path.resolve(input.outputPath),
  );
  // Verify delivery of these exact receipt bytes rather than reporting only writer completion.
  if (
    (await readFile(path.resolve(input.outputPath), 'utf8')) !==
    `${JSON.stringify(receipt, null, 2)}\n`
  )
    throw new Error('Updater admission delivery changed after publication');
  return {
    status: 'issued',
    updaterDigest,
    receiptPath: path.resolve(input.outputPath),
    expiresAt,
  };
}
