import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import type { CleanupReport } from '../../engine/cleanup-schema.ts';
import { CleanupReportSchema } from '../../engine/cleanup-schema.ts';

function contentWithoutReference(report: CleanupReport): CleanupReport {
  return CleanupReportSchema.parse({ ...report, evidenceReference: null });
}

export function maintenanceEvidenceDigest(report: CleanupReport): string {
  return canonicalDigest(contentWithoutReference(report));
}

function maintenanceEvidenceReference(report: CleanupReport): string {
  return `nmr1_${Buffer.from(maintenanceEvidenceDigest(report), 'hex').toString('base64url')}`;
}

export function attachMaintenanceEvidenceReference(report: CleanupReport): CleanupReport {
  const content = contentWithoutReference(report);
  return CleanupReportSchema.parse({
    ...content,
    evidenceReference: maintenanceEvidenceReference(content),
  });
}

export function maintenanceEvidenceReferenceMatches(report: CleanupReport): boolean {
  return report.evidenceReference === maintenanceEvidenceReference(report);
}

export const MaintenanceEvidenceIndexSchema = z.strictObject({
  schema: z.literal('maintenance-evidence-index/v1'),
  reference: z.string().regex(/^nmr1_[A-Za-z0-9_-]{43}$/),
  sha: GitShaSchema,
  intentId: z.uuid(),
  evidenceDigest: Sha256HexSchema,
  publishedAt: UtcInstantSchema,
});
type MaintenanceEvidenceIndex = z.infer<typeof MaintenanceEvidenceIndexSchema>;

function maintenanceEvidenceReferencesRoot(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state/runtime/maintenance/references');
}

export function maintenanceEvidenceIndexPath(
  runtimeRoot: string,
  reference: string,
): string {
  const bounded = z
    .string()
    .regex(/^nmr1_[A-Za-z0-9_-]{43}$/)
    .parse(reference);
  return path.join(maintenanceEvidenceReferencesRoot(runtimeRoot), `${bounded}.json`);
}

export async function publishMaintenanceEvidenceReference(input: {
  runtimeRoot: string;
  sha: string;
  intentId: string;
  report: CleanupReport;
  publishedAt: string;
}): Promise<MaintenanceEvidenceIndex> {
  const reference = z
    .string()
    .regex(/^nmr1_[A-Za-z0-9_-]{43}$/)
    .parse(input.report.evidenceReference);
  const index = MaintenanceEvidenceIndexSchema.parse({
    schema: 'maintenance-evidence-index/v1',
    reference,
    sha: input.sha,
    intentId: input.intentId,
    evidenceDigest: maintenanceEvidenceDigest(input.report),
    publishedAt: input.publishedAt,
  });
  const target = maintenanceEvidenceIndexPath(input.runtimeRoot, reference);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o640 });
  return index;
}
