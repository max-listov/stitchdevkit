import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type {
  DatabaseMaintenanceInspection,
  ReleaseDatabaseMaintenanceContext,
} from '../contract/database-adapters.ts';
import type { PrivateRuntimeEnvironment } from '../contract/environment.ts';
import {
  type DatabaseMaintenanceEvidence,
  DatabaseMaintenanceEvidenceSchema,
  DatabaseMaintenanceJournalSchema,
} from './database-evidence-schema.ts';
import {
  readRecoveredMaintenanceEvidence,
  readRecoveredMaintenanceJournal,
  updateRecoveredMaintenanceVerification,
} from './database-maintenance-recovery-store.ts';
import { createReleaseLayout, pathExists } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { runtimeEnvironmentFor } from './release-binding.ts';
import { measureProductStep } from './stage-operations.ts';

const MaintenanceInspectionSchema = z.object({
  surface: z.enum(['active', 'inactive']),
  processes: z.record(z.string().min(1), z.enum(['running', 'stopped'])),
  details: z.string(),
});

export function maintenanceRank(status: DatabaseMaintenanceEvidence['status']): number {
  switch (status) {
    case 'planned':
    case 'recovered':
      return 0;
    case 'entered':
      return 1;
    case 'quiesced':
      return 2;
    case 'backup-created':
      return 3;
    case 'backup-verified':
      return 4;
    case 'migration-started':
      return 5;
    case 'migrated':
      return 6;
    case 'activated':
      return 7;
    case 'verified':
      return 8;
    case 'exited':
      return 9;
    case 'manual-required':
      throw new Error(
        'Database maintenance requires explicit recovery; failure does not prove a completed stage',
      );
  }
}

export function databaseMaintenanceHasMigrated(
  evidence: DatabaseMaintenanceEvidence,
): boolean {
  if (evidence.status === 'manual-required') return false;
  return maintenanceRank(evidence.status) >= maintenanceRank('migrated');
}

export function maintenancePath(options: ReleaseOptions): string {
  return path.join(
    createReleaseLayout(options).stateRoot,
    'runtime/database-maintenance',
    `${options.sha}.json`,
  );
}

export async function writeEvidence(
  target: string,
  input: DatabaseMaintenanceEvidence,
): Promise<DatabaseMaintenanceEvidence> {
  const evidence = DatabaseMaintenanceEvidenceSchema.parse(input);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(evidence, null, 2)}\n`, {
    mode: 0o640,
  });
  return evidence;
}

async function readEvidenceFile(target: string): Promise<DatabaseMaintenanceEvidence> {
  return DatabaseMaintenanceEvidenceSchema.parse(
    JSON.parse(await readFile(target, 'utf8')),
  );
}

export async function readDatabaseMaintenanceEvidence(
  options: ReleaseOptions,
): Promise<DatabaseMaintenanceEvidence | null> {
  const target = maintenancePath(options);
  if (!(await pathExists(target))) return null;
  const original = await readEvidenceFile(target);
  return original.status === 'manual-required'
    ? ((await readRecoveredMaintenanceEvidence(options)) ?? original)
    : original;
}

/** Observe another SHA's terminal journal without turning historical process payloads into authority. */
async function readMaintenanceConflictStatus(options: ReleaseOptions) {
  const target = maintenancePath(options);
  const journal = DatabaseMaintenanceJournalSchema.parse(
    JSON.parse(await readFile(target, 'utf8')),
  );
  if (journal.status === 'exited' || journal.status === 'recovered')
    return journal.status;
  if (journal.status === 'manual-required') {
    // A verified immutable recovery receipt can close the original failure, with every source digest checked.
    const recovered = await readRecoveredMaintenanceJournal(options);
    if (recovered) return recovered.status;
  }
  // An unclosed record still owes the current execution contract; no old proof is upgraded.
  return (await readDatabaseMaintenanceEvidence(options))?.status;
}

export async function assertNoConflictingMaintenance(
  options: ReleaseOptions,
): Promise<void> {
  const root = path.dirname(maintenancePath(options));
  if (!(await pathExists(root))) return;
  if ((await readDatabaseMaintenanceEvidence(options))?.recovery === 'operator-restored')
    throw new Error(
      'An operator-restored failure is immutable; release a new SHA with its own backup',
    );
  for (const entry of await readdir(root)) {
    if (!entry.endsWith('.json') || entry === `${options.sha}.json`) continue;
    const sha = GitShaSchema.parse(entry.slice(0, -5));
    const status = await readMaintenanceConflictStatus({ ...options, sha });
    if (!status)
      throw new Error('Database maintenance evidence disappeared during admission');
    if (status !== 'exited' && status !== 'recovered') {
      throw new Error(
        `Database maintenance is already active for another release: ${entry.slice(0, -5)} (${status})`,
      );
    }
  }
}

/** The maintenance capability of a project that declares one. */
export type MaintenanceCapability = NonNullable<
  NonNullable<ReleaseOptions['project']['database']>['maintenance']
>;

/**
 * What the maintenance capability is told for one operation: the release it serves and the
 * private snapshot that operation read, under the binding of `releaseRoot`.
 */
export function contextFor(
  options: ReleaseOptions,
  pendingMigrations: string[],
  privateEnvironment: PrivateRuntimeEnvironment,
  releaseRoot?: string,
): ReleaseDatabaseMaintenanceContext {
  const layout = createReleaseLayout(options);
  const maintenance = options.project.database?.maintenance;
  if (!maintenance) throw new Error('Database maintenance capability is not configured');
  const context: ReleaseDatabaseMaintenanceContext = {
    project: options.project,
    sha: options.sha,
    releaseRoot: releaseRoot ?? layout.releaseRoot,
    stateRoot: layout.stateRoot,
    environment: runtimeEnvironmentFor(options, privateEnvironment, releaseRoot),
    pendingMigrations: [...pendingMigrations],
    processes: [...maintenance.processes].sort(),
    step: (id, action) => measureProductStep(id, action),
  };
  return Object.freeze(context);
}

export function assertInspection(
  context: ReleaseDatabaseMaintenanceContext,
  inspection: DatabaseMaintenanceInspection,
  expectedSurface: 'active' | 'inactive',
  expectedProcesses: 'running' | 'stopped' | 'any',
): void {
  if (inspection.surface !== expectedSurface) {
    throw new Error(
      `Database maintenance surface is ${inspection.surface}; expected ${expectedSurface}: ${inspection.details}`,
    );
  }
  const actual = Object.keys(inspection.processes).sort();
  if (
    actual.length !== context.processes.length ||
    actual.some((name, index) => name !== context.processes[index])
  ) {
    throw new Error(
      `Database maintenance process inventory differs: ${actual.join(', ')}`,
    );
  }
  if (expectedProcesses !== 'any') {
    const mismatched = Object.entries(inspection.processes)
      .filter(([, status]) => status !== expectedProcesses)
      .map(([name]) => name);
    if (mismatched.length > 0) {
      throw new Error(
        `Database-dependent processes are not ${expectedProcesses}: ${mismatched.join(', ')}`,
      );
    }
  }
}

export function normalizedInspection(
  inspection: DatabaseMaintenanceInspection,
): DatabaseMaintenanceInspection {
  return MaintenanceInspectionSchema.parse({
    ...inspection,
    processes: Object.fromEntries(
      Object.entries(inspection.processes).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
  });
}

export function operation(
  evidence: DatabaseMaintenanceEvidence,
  id: DatabaseMaintenanceEvidence['operations'][number]['id'],
  startedAt?: string,
): DatabaseMaintenanceEvidence['operations'] {
  return [
    ...evidence.operations,
    { id, observedAt: new Date().toISOString(), ...(startedAt ? { startedAt } : {}) },
  ];
}

export function updateEvidence(
  evidence: DatabaseMaintenanceEvidence,
  input: Partial<DatabaseMaintenanceEvidence>,
): DatabaseMaintenanceEvidence {
  return DatabaseMaintenanceEvidenceSchema.parse({
    ...evidence,
    ...input,
    updatedAt: new Date().toISOString(),
  });
}

export async function updateDatabaseMaintenanceEvidence(
  options: ReleaseOptions,
  evidence: DatabaseMaintenanceEvidence,
): Promise<DatabaseMaintenanceEvidence> {
  if (evidence.recovery === 'verified-after-mutation')
    return await updateRecoveredMaintenanceVerification(options, evidence);
  return await writeEvidence(maintenancePath(options), updateEvidence(evidence, {}));
}
