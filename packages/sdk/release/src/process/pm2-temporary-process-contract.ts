import { z } from 'zod';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseActivationAttemptSchema } from '../managed-application/application-activation-attempt.ts';
import { ProcessNameSchema } from './process-binding.ts';

const Pm2TemporaryProcessDeclarationShape = {
  logicalProcess: ProcessNameSchema,
  processName: ProcessNameSchema,
};

/** Names come from the adapter that creates them; the controller never derives a suffix. */
export const Pm2TemporaryProcessDeclarationSchema = z.strictObject(
  Pm2TemporaryProcessDeclarationShape,
);
export type Pm2TemporaryProcessDeclaration = z.infer<
  typeof Pm2TemporaryProcessDeclarationSchema
>;

export const Pm2TemporaryProcessRegistrationSchema = z.object({
  pmId: z.number().int().nonnegative(),
  createdAt: z.number().int().positive(),
  pid: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative(),
  releaseSha: GitShaSchema,
  releaseRoot: z.string().startsWith('/'),
});
export type Pm2TemporaryProcessRegistration = z.infer<
  typeof Pm2TemporaryProcessRegistrationSchema
>;

export const Pm2TemporaryProcessEntrySchema = z
  .object({
    ...Pm2TemporaryProcessDeclarationShape,
    state: z.enum(['planned', 'active', 'retired', 'unavailable']),
    registration: Pm2TemporaryProcessRegistrationSchema.nullable(),
    observedAt: UtcInstantSchema,
    cleanupStartedAt: UtcInstantSchema.nullable(),
    absentAt: UtcInstantSchema.nullable(),
  })
  .superRefine((entry, context) => {
    if (
      (entry.state === 'active' && entry.registration === null) ||
      (entry.state === 'retired' &&
        (!entry.registration || !entry.cleanupStartedAt || !entry.absentAt))
    )
      context.addIssue({
        code: 'custom',
        message:
          'temporary PM2 completion requires its registration and cleanup readback',
      });
    if (
      entry.absentAt &&
      (!entry.cleanupStartedAt ||
        Date.parse(entry.absentAt) < Date.parse(entry.cleanupStartedAt))
    )
      context.addIssue({ code: 'custom', message: 'temporary PM2 cleanup time differs' });
  });

export const Pm2TemporaryProcessEvidenceSchema = z
  .object({
    schema: z.literal('pm2-temporary-process-lifecycle/v1'),
    activation: ReleaseActivationAttemptSchema,
    declaredAt: UtcInstantSchema,
    entries: z.array(Pm2TemporaryProcessEntrySchema).max(128),
  })
  .superRefine((evidence, context) => {
    if (
      new Set(evidence.entries.map((entry) => entry.processName)).size !==
        evidence.entries.length ||
      new Set(evidence.entries.map((entry) => entry.logicalProcess)).size !==
        evidence.entries.length
    )
      context.addIssue({
        code: 'custom',
        message: 'temporary PM2 declarations must be unique',
      });
  });
export type Pm2TemporaryProcessEvidence = z.infer<
  typeof Pm2TemporaryProcessEvidenceSchema
>;

/** One read of the same supervisor used by the project-owned start/delete capabilities. */
export interface Pm2TemporaryProcessCapabilities<Context> {
  declarations(context: Context): readonly Pm2TemporaryProcessDeclaration[];
  /** Unmodified bounded `pm2 jlist` stdout; DevKit owns its parser. */
  readInventory(context: Context): Promise<string>;
}
