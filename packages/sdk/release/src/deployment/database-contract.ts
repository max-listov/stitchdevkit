import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';

const DeploymentDatabaseStateSchema = z.enum([
  'provisioning',
  'issued',
  'releasing',
  'release-failed',
]);
export type DeploymentDatabaseState = z.infer<typeof DeploymentDatabaseStateSchema>;

export const DeploymentDatabaseEnvironmentSchema = z.record(
  z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  z.string().min(1),
);

export function databaseEnvironmentDifferences(
  environment: Record<string, string>,
  names: readonly string[],
): { missing: string[]; undeclared: string[] } {
  const declared = new Set(names);
  return {
    missing: names.filter((name) => environment[name] === undefined),
    undeclared: Object.keys(environment)
      .filter((name) => !declared.has(name))
      .sort(),
  };
}

const DeploymentDatabaseHolderSchema = z.strictObject({
  pid: z.number().int().positive(),
  claim: z.uuid(),
  process: ProcessInstanceSchema.nullable().optional(),
});

export const DeploymentDatabaseEnvironmentNamesSchema = z
  .array(z.string().regex(/^[A-Z][A-Z0-9_]*$/))
  .refine((names) => new Set(names).size === names.length, {
    error: 'database-environment-names-must-be-unique',
  });

export const DeploymentDatabaseEntrySchema = z
  .strictObject({
    identity: ReleaseObservationIdentitySchema,
    environmentNames: DeploymentDatabaseEnvironmentNamesSchema,
    state: DeploymentDatabaseStateSchema,
    environment: DeploymentDatabaseEnvironmentSchema.optional(),
    holder: DeploymentDatabaseHolderSchema.nullable(),
    issuedAt: UtcInstantSchema,
    updatedAt: UtcInstantSchema,
    detail: z.string().min(1).optional(),
  })
  .superRefine((entry, context) => {
    const window = entry.state === 'provisioning' || entry.state === 'releasing';
    if (window !== (entry.holder !== null))
      context.addIssue({
        code: 'custom',
        message: window
          ? 'an unfinished intent names the process holding it'
          : 'a settled state holds nothing',
      });
    if (entry.state === 'issued' && !entry.environment)
      context.addIssue({
        code: 'custom',
        path: ['environment'],
        message: 'issued database requires its declared environment',
      });
    if (entry.environment) {
      const differences = databaseEnvironmentDifferences(
        entry.environment,
        entry.environmentNames,
      );
      if (
        differences.undeclared.length ||
        (entry.state === 'issued' && differences.missing.length)
      )
        context.addIssue({
          code: 'custom',
          path: ['environment'],
          message: 'database environment must match the declared names',
        });
    }
  });
export type DeploymentDatabaseEntry = z.infer<typeof DeploymentDatabaseEntrySchema>;

export const DeploymentDatabaseRegistrySchema = z
  .strictObject({
    schema: z.literal('deployment-databases/v2'),
    revision: z.number().int().nonnegative(),
    entries: z.array(DeploymentDatabaseEntrySchema),
  })
  .refine(
    (registry) =>
      new Set(registry.entries.map((entry) => canonicalJson(entry.identity))).size ===
      registry.entries.length,
    { error: 'deployment-database-identities-must-be-unique' },
  );
export type DeploymentDatabaseRegistry = z.infer<typeof DeploymentDatabaseRegistrySchema>;

export type DeploymentDatabaseRefusal =
  | 'database-name-undeclared'
  | 'database-environment-invalid'
  | 'database-provision-in-flight'
  | 'database-release-in-flight'
  | 'database-release-debt'
  | 'database-claim-superseded';

export type DeploymentDatabaseOutcome =
  | { status: 'issued'; environment: Record<string, string> }
  | { status: 'not-declared' }
  | { status: 'refused'; reason: DeploymentDatabaseRefusal; detail: string };

export type DeploymentDatabaseReleaseOutcome =
  | { status: 'released' }
  | { status: 'not-issued' }
  | {
      status: 'owed';
      reason:
        | 'database-release-uncapable'
        | 'database-provision-in-flight'
        | 'database-release-in-flight'
        | 'database-claim-superseded';
      detail: string;
    };
