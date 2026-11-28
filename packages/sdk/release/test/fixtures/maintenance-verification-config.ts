import { z } from 'zod';
import { ReleaseProcessSchema } from '../../src/contract/release-process.ts';
import { ComponentReleasePlanSchema } from '../../src/plan/component-plan-contract.ts';
import { ReleaseProcessSnapshotMapSchema } from '../../src/process/process-binding.ts';

/** The operational fixture and its atomic writer belong to the SDK's module boundary. */
export function maintenanceVerificationEntrypoint(): string {
  return Bun.resolveSync('./maintenance-verification-cli', import.meta.dir);
}

export const MaintenanceFixtureConfigurationSchema = z.object({
  repositoryRoot: z.string(),
  publisherRoot: z.string(),
  runtimeRoot: z.string(),
  environmentFile: z.string(),
  stateFile: z.string(),
  databaseFile: z.string(),
  eventsFile: z.string(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  process: ReleaseProcessSchema,
  plan: ComponentReleasePlanSchema,
  fault: z.enum([
    'none',
    'local',
    'sha',
    'output',
    'exit',
    'public',
    'public-identity',
    'fresh-public',
    'backup',
    'recovery-backup',
    'recovery-schema',
    'recovery-drift',
    'recovery-close',
    'recovery-inventory',
    'no-recovery',
    'pending',
    'before-start',
    'pre-mutation',
    'command-refusal',
    'partial-mutation',
    'no-unchanged',
    'unchanged-drift',
    'no-operator',
    'operator-source',
    'operator-drift',
  ]),
});
export const MaintenanceFixtureStateSchema = z.object({
  surface: z.enum(['active', 'inactive']),
  processes: z.record(z.string(), z.enum(['running', 'stopped'])),
  snapshots: ReleaseProcessSnapshotMapSchema,
  migrations: z.number().int().nonnegative(),
});
