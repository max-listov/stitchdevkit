import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  type DatabaseMaintenanceRecoverySource,
  DatabaseMaintenanceRecoverySourceSchema,
} from '../deployment/database-maintenance-recovery-contract.ts';
import {
  DatabaseMaintenanceEvidenceSchema,
  DatabaseMaintenanceJournalSchema,
} from './database-evidence-schema.ts';
import { assertPreActivationRecoveryBoundary } from './database-maintenance-recovery-boundary.ts';
import { RehearsalReceiptSchema, ReleaseMetadataSchema } from './evidence-schema.ts';
import { createReleaseLayout, pathExists } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { ReleaseAttemptSchema } from './outcome-schema.ts';

export async function readMaintenanceRecoveryDocument(root: string, relative: string) {
  const boundary = await createManagedFileBoundary({
    root,
    maxReadBytes: 4 * 1024 * 1024,
  });
  const file = await boundary.read(relative, {
    stable: true,
    rejectSymlinks: true,
    singleLink: true,
  });
  const text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
  const value: unknown = JSON.parse(text);
  return {
    value,
    text,
    digest: sha256Hex(file.bytes),
  };
}

function readRecoveryMetadata(options: ReleaseOptions, retired: boolean) {
  if (retired) return null;
  return readMaintenanceRecoveryDocument(
    createReleaseLayout(options).releaseRoot,
    '.release.json',
  );
}

/** A record under the runtime state; only a reader holding its digest takes it, and compares bytes. */
async function readSealedRecord(stateRoot: string, relative: string) {
  return readMaintenanceRecoveryDocument(stateRoot, `runtime/${relative}`);
}

/**
 * A verified receipt binds its source documents by digest. Reading it again compares bytes,
 * not forms: the checks over those bytes ran when the receipt was sealed, and a document the
 * evidence epoch archived keeps its bytes while its form is no longer the current one.
 */
export async function readSealedMaintenanceRecoverySource(
  options: ReleaseOptions,
  source: DatabaseMaintenanceRecoverySource,
) {
  const layout = createReleaseLayout(options);
  const maintenanceFile = await readMaintenanceRecoveryDocument(
    layout.stateRoot,
    `runtime/database-maintenance/${options.sha}.json`,
  );
  const snapshot = (digest: string, name: string, sha = options.sha) =>
    readMaintenanceRecoveryDocument(
      maintenanceRecoveryMetadataSnapshot(options, digest, sha).root,
      name,
    );
  const observed: [string | undefined, string][] = [
    [source.maintenanceDigest, maintenanceFile.digest],
    [
      source.attemptDigest,
      (
        await readSealedRecord(
          layout.stateRoot,
          `attempts/${options.sha}-${source.attemptId}.json`,
        )
      ).digest,
    ],
    [
      source.rehearsalDigest,
      (source.servingSha
        ? await snapshot(
            source.rehearsalDigest,
            `${source.rehearsalDigest}.rehearsal.json`,
          )
        : await readSealedRecord(layout.stateRoot, `rehearsals/${options.sha}.json`)
      ).digest,
    ],
  ];
  if (source.metadataDigest)
    observed.push([
      source.metadataDigest,
      (!source.servingSha && (await pathExists(layout.metadataPath))
        ? await readMaintenanceRecoveryDocument(layout.releaseRoot, '.release.json')
        : await snapshot(source.metadataDigest, `${source.metadataDigest}.json`)
      ).digest,
    ]);
  if (source.servingSha && source.servingMetadataDigest)
    observed.push([
      source.servingMetadataDigest,
      (
        await snapshot(
          source.servingMetadataDigest,
          `${source.servingMetadataDigest}.json`,
          source.servingSha,
        )
      ).digest,
    ]);
  if (observed.some(([expected, actual]) => expected !== actual))
    throw new Error('Database maintenance recovery source evidence changed');
  return {
    source,
    maintenance: DatabaseMaintenanceJournalSchema.parse(maintenanceFile.value),
  };
}

/**
 * Bind recovery to immutable failure, sealed candidate and its explicit migration boundary.
 * `retiredRelease` reads no release metadata: the failed release directory is gone and the
 * boundary is proven from the retained attempt, rehearsal and serving predecessor.
 */
export async function readMaintenanceRecoverySource(
  options: ReleaseOptions,
  attemptId: string,
  servingSha?: string,
  retired = false,
  boundary?: 'command-refusal',
) {
  const layout = createReleaseLayout(options);
  const maintenanceFile = await readMaintenanceRecoveryDocument(
    layout.stateRoot,
    `runtime/database-maintenance/${options.sha}.json`,
  );
  const attemptFile = await readMaintenanceRecoveryDocument(
    layout.stateRoot,
    `runtime/attempts/${options.sha}-${attemptId}.json`,
  );
  const metadataFile = await readRecoveryMetadata(options, retired);
  const rehearsalFile = await readMaintenanceRecoveryDocument(
    layout.stateRoot,
    `runtime/rehearsals/${options.sha}.json`,
  );
  const maintenance = DatabaseMaintenanceEvidenceSchema.parse(maintenanceFile.value);
  const attempt = ReleaseAttemptSchema.parse(attemptFile.value);
  const metadata = metadataFile ? ReleaseMetadataSchema.parse(metadataFile.value) : null;
  const rehearsal = RehearsalReceiptSchema.parse(rehearsalFile.value);
  const predecessorSha = servingSha;
  if (boundary && (!predecessorSha || retired))
    throw new Error(
      'Database command refusal recovery requires the retained candidate and a distinct serving predecessor',
    );
  if (retired && !predecessorSha)
    throw new Error(
      'Database maintenance recovery of a retired release requires the serving SHA',
    );
  const servingMetadataFile =
    predecessorSha && predecessorSha !== options.sha
      ? await readMaintenanceRecoveryDocument(
          createReleaseLayout({ ...options, sha: predecessorSha }).releaseRoot,
          '.release.json',
        )
      : null;
  const servingMetadata = servingMetadataFile
    ? ReleaseMetadataSchema.parse(servingMetadataFile.value)
    : null;
  const { candidateDigest, ...rehearsalContent } = rehearsal;
  if (canonicalDigest(rehearsalContent) !== candidateDigest)
    throw new Error('Database recovery candidate receipt checksum differs');
  if (attempt.candidateDigest !== candidateDigest)
    throw new Error(
      'Database recovery failed attempt identifies another sealed candidate',
    );
  const transition = rehearsal.databaseTransition;
  if (
    maintenance.status !== 'manual-required' ||
    !maintenance.mutationStartedAt ||
    !maintenance.backup
  )
    throw new Error(
      'Database recovery requires a failed post-mutation maintenance generation with backup',
    );
  if (
    attempt.sha !== options.sha ||
    attempt.attemptId !== attemptId ||
    attempt.status !== 'failed' ||
    attempt.database.strategy !== 'maintenance' ||
    attempt.database.maintenance?.mutationStartedAt !== maintenance.mutationStartedAt ||
    canonicalJson(attempt.database.maintenance?.backup) !==
      canonicalJson(maintenance.backup)
  )
    throw new Error(
      'Database recovery original failed attempt does not identify this maintenance generation',
    );
  if (
    (metadata &&
      (metadata.sha !== options.sha ||
        (!predecessorSha &&
          (!metadata.activatedAt ||
            !metadata.processActivation ||
            metadata.processActivationIntent !== null)))) ||
    rehearsal.targetSha !== options.sha ||
    transition?.strategy !== 'maintenance' ||
    transition.maintenanceCapabilityId !== maintenance.capabilityId ||
    canonicalJson(transition.pendingMigrations) !==
      canonicalJson(maintenance.pendingMigrations) ||
    canonicalJson(transition.safety) !== canonicalJson(maintenance.compatibility) ||
    canonicalJson(transition.processes) !== canonicalJson(maintenance.processes)
  )
    throw new Error(
      'Database recovery sealed candidate differs from the maintenance generation',
    );
  if (predecessorSha && servingMetadata)
    assertPreActivationRecoveryBoundary({
      sha: options.sha,
      servingSha: predecessorSha,
      attempt,
      metadata,
      servingMetadata,
      rehearsal,
      ...(boundary ? { boundary } : {}),
    });
  const capability = options.project.database?.maintenance;
  if (
    capability?.id !== maintenance.capabilityId ||
    canonicalJson([...capability.processes].sort()) !==
      canonicalJson(maintenance.processes)
  )
    throw new Error(
      'Database recovery capability differs from the maintenance generation',
    );
  return {
    source: DatabaseMaintenanceRecoverySourceSchema.parse({
      sha: options.sha,
      attemptId,
      ...(boundary ? { boundary } : {}),
      maintenanceDigest: maintenanceFile.digest,
      attemptDigest: attemptFile.digest,
      ...(metadataFile
        ? { metadataDigest: metadataFile.digest }
        : { retiredRelease: true }),
      rehearsalDigest: rehearsalFile.digest,
      ...(predecessorSha && servingMetadataFile
        ? {
            servingSha: predecessorSha,
            servingMetadataDigest: servingMetadataFile.digest,
          }
        : {}),
    }),
    maintenance,
    metadata,
    metadataText: metadataFile?.text ?? null,
    servingMetadata,
    servingMetadataText: servingMetadataFile?.text,
    rehearsal,
    rehearsalText: rehearsalFile.text,
  };
}

export function maintenanceRecoveryMetadataSnapshot(
  options: ReleaseOptions,
  digest: string,
  sha = options.sha,
) {
  const root = path.join(maintenanceRecoveryPaths(options).root, 'sources', sha);
  return { root, name: `${digest}.json`, target: path.join(root, `${digest}.json`) };
}

export function maintenanceRecoveryPaths(options: ReleaseOptions) {
  const root = path.join(
    createReleaseLayout(options).stateRoot,
    'runtime/database-maintenance-recovery',
  );
  return {
    root,
    pointer: path.join(root, `${options.sha}.json`),
    receipts: path.join(root, 'receipts'),
  };
}
