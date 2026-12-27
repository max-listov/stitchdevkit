import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import type { PrivateRuntimeEnvironment } from '../../contract/environment.ts';
import {
  type ContentMutationEvidence,
  ContentMutationEvidenceSchema,
  type ContentMutationProgressEvidence,
} from '../database-evidence-schema.ts';
import { createReleaseLayout, pathExists } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { runtimeEnvironmentFor } from '../release-binding.ts';

const ContentPlanMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  sha: GitShaSchema,
  desiredFingerprint: Sha256HexSchema,
  previousFingerprint: Sha256HexSchema,
  changes: z.array(z.string().min(1)),
  overwriteScopes: z.array(z.string().min(1)),
  startedAt: UtcInstantSchema,
});
const ContentMarkerSchema = z.discriminatedUnion('status', [
  ContentPlanMarkerSchema.extend({
    status: z.literal('planned'),
  }),
  ContentPlanMarkerSchema.extend({
    status: z.literal('backup-complete'),
    backup: z.object({ id: z.string().min(1), digest: Sha256HexSchema }),
  }),
  ContentPlanMarkerSchema.extend({
    status: z.literal('applying'),
    backup: z.object({ id: z.string().min(1), digest: Sha256HexSchema }),
    applyingAt: UtcInstantSchema,
  }),
  z.object({
    schemaVersion: z.literal(1),
    status: z.literal('verified'),
    sha: GitShaSchema,
    evidence: ContentMutationEvidenceSchema,
    completedAt: UtcInstantSchema,
  }),
]);

function canonical(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function contentMarkerPath(options: ReleaseOptions): string {
  return path.join(
    createReleaseLayout(options).stateRoot,
    'content-mutations',
    `${options.sha}.json`,
  );
}

export async function readContentMutationProgress(
  options: ReleaseOptions,
): Promise<ContentMutationProgressEvidence | null> {
  const capability = options.project.content;
  const markerPath = contentMarkerPath(options);
  if (!capability || !(await pathExists(markerPath))) return null;
  const marker = ContentMarkerSchema.parse(await Bun.file(markerPath).json());
  if (marker.status === 'verified') {
    return {
      status: 'verified',
      capabilityId: marker.evidence.capabilityId,
      desiredFingerprint: marker.evidence.desiredFingerprint,
      previousFingerprint: marker.evidence.previousFingerprint,
      changes: marker.evidence.changes,
      overwriteScopes: marker.evidence.overwriteScopes,
      backup: marker.evidence.backup,
    };
  }
  return {
    status: marker.status,
    capabilityId: capability.id,
    desiredFingerprint: marker.desiredFingerprint,
    previousFingerprint: marker.previousFingerprint,
    changes: marker.changes,
    overwriteScopes: marker.overwriteScopes,
    backup: marker.status === 'planned' ? null : marker.backup,
  };
}

async function writeMarker(
  markerPath: string,
  marker: z.input<typeof ContentMarkerSchema>,
): Promise<void> {
  const parsed = ContentMarkerSchema.parse(marker);
  await mkdirExactMode(path.dirname(markerPath), { mode: 0o750, recursive: true });
  await writeFileAtomic(markerPath, `${JSON.stringify(parsed, null, 2)}\n`, {
    mode: 0o640,
  });
}

export async function mutateReleaseContent(
  options: ReleaseOptions,
  privateEnvironment: PrivateRuntimeEnvironment,
): Promise<ContentMutationEvidence | null> {
  const capability = options.project.content;
  if (!capability || !options.plan?.contentActions?.includes(capability.id)) return null;
  const layout = createReleaseLayout(options);
  const environment = runtimeEnvironmentFor(options, privateEnvironment);
  const context = Object.freeze({
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    environment,
  });
  const markerPath = contentMarkerPath(options);
  let marker: z.infer<typeof ContentMarkerSchema> | null = null;
  if (await pathExists(markerPath)) {
    marker = ContentMarkerSchema.parse(await Bun.file(markerPath).json());
    if (marker.status === 'applying') {
      throw new Error(
        `Content mutation for ${options.sha} has an unknown apply outcome after backup ${marker.backup.id}; inspect and recover explicitly`,
      );
    }
    if (marker.status === 'verified') {
      const current = await capability.inspect(context);
      if (
        Sha256HexSchema.parse(current.currentFingerprint) !==
        marker.evidence.finalFingerprint
      ) {
        throw new Error(
          'Completed content mutation evidence no longer matches current content',
        );
      }
      return marker.evidence;
    }
  }
  const inspection = await capability.inspect(context);
  const desiredFingerprint = Sha256HexSchema.parse(inspection.desiredFingerprint);
  const previousFingerprint = Sha256HexSchema.parse(inspection.currentFingerprint);
  const changes = canonical(inspection.changes);
  const requiredScopes = canonical(inspection.requiredOverwriteScopes);
  const requestedScopes = canonical(options.plan.contentOverwriteScopes ?? []);
  const declaredScopes = new Set(capability.overwriteScopes);
  for (const scope of requiredScopes) {
    if (!declaredScopes.has(scope)) {
      throw new Error(
        `Content capability requested undeclared overwrite scope: ${scope}`,
      );
    }
    if (!requestedScopes.includes(scope)) {
      throw new Error(`Content mutation requires explicit --content-overwrite ${scope}`);
    }
  }
  if (marker) {
    if (
      marker.desiredFingerprint !== desiredFingerprint ||
      marker.previousFingerprint !== previousFingerprint ||
      JSON.stringify(marker.changes) !== JSON.stringify(changes) ||
      JSON.stringify(marker.overwriteScopes) !== JSON.stringify(requiredScopes)
    ) {
      throw new Error('Content mutation state drifted since its durable plan');
    }
  }
  if (changes.length === 0) {
    if (desiredFingerprint !== previousFingerprint) {
      throw new Error(
        'Content inspection reports fingerprint drift without declared changes',
      );
    }
    return ContentMutationEvidenceSchema.parse({
      capabilityId: capability.id,
      desiredFingerprint,
      previousFingerprint,
      finalFingerprint: previousFingerprint,
      changes: [],
      overwriteScopes: [],
      backup: null,
      mutationApplied: false,
    });
  }
  const planMarker: z.input<typeof ContentPlanMarkerSchema> = {
    schemaVersion: 1,
    sha: options.sha,
    desiredFingerprint,
    previousFingerprint,
    changes,
    overwriteScopes: requiredScopes,
    startedAt: marker?.startedAt ?? new Date().toISOString(),
  };
  if (!marker) {
    await writeMarker(markerPath, { ...planMarker, status: 'planned' });
  }
  const checkedBackup =
    marker?.status === 'backup-complete'
      ? marker.backup
      : await capability.backup(context).then((backup) => ({
          id: z.string().min(1).parse(backup.id),
          digest: Sha256HexSchema.parse(backup.digest),
        }));
  if (marker?.status !== 'backup-complete') {
    await writeMarker(markerPath, {
      ...planMarker,
      status: 'backup-complete',
      backup: checkedBackup,
    });
  }
  await writeMarker(markerPath, {
    ...planMarker,
    status: 'applying',
    backup: checkedBackup,
    applyingAt: new Date().toISOString(),
  });
  await capability.apply(context, { changes, overwriteScopes: requiredScopes });
  const finalInspection = await capability.inspect(context);
  const finalFingerprint = Sha256HexSchema.parse(finalInspection.currentFingerprint);
  if (
    finalFingerprint !== desiredFingerprint ||
    finalInspection.changes.length !== 0 ||
    finalInspection.requiredOverwriteScopes.length !== 0
  ) {
    throw new Error('Content mutation did not converge to the declared desired state');
  }
  const evidence = ContentMutationEvidenceSchema.parse({
    capabilityId: capability.id,
    desiredFingerprint,
    previousFingerprint,
    finalFingerprint,
    changes,
    overwriteScopes: requiredScopes,
    backup: checkedBackup,
    mutationApplied: true,
  });
  await writeMarker(markerPath, {
    schemaVersion: 1,
    status: 'verified',
    sha: options.sha,
    evidence,
    completedAt: new Date().toISOString(),
  });
  return evidence;
}
