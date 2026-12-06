import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import { ProcessStartTimeSchema } from '../process/process-binding.ts';

const NameSchema = z.string().min(1).max(128);

export const ApplicationLifecycleBoundarySchema = z.strictObject({
  schema: z.literal('application-lifecycle-boundary/v1'),
  kind: z.enum(['admission-stopped', 'ready']),
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid(),
  applicationId: NameSchema,
  processName: NameSchema,
  role: NameSchema,
  releaseSha: GitShaSchema,
  declarationSha256: Sha256HexSchema,
  passportSha256: Sha256HexSchema,
  runtimeManifestSha256: Sha256HexSchema,
  epoch: z.strictObject({
    id: NameSchema,
    pid: z.number().int().positive(),
    startTime: ProcessStartTimeSchema,
  }),
  clock: z.strictObject({
    domain: z.literal('host-monotonic/v1'),
    bootId: z.uuid(),
    milliseconds: z.number().nonnegative(),
  }),
  occurredAt: UtcInstantSchema,
  source: z.strictObject({
    kind: z.literal('application-attestation'),
    producerId: NameSchema,
  }),
});
export type ApplicationLifecycleBoundary = z.infer<
  typeof ApplicationLifecycleBoundarySchema
>;

export const ApplicationLifecycleUnavailableSchema = z.strictObject({
  schema: z.literal('application-lifecycle-unavailable/v1'),
  producerId: NameSchema,
  reason: z.enum(['unavailable', 'not-exported', 'retention-gap']),
});

export const ApplicationStopReadyInputSchema = z.strictObject({
  schema: z.literal('application-stop-ready-input/v1'),
  termination: z.enum(['clean', 'forced', 'crashed', 'unknown']),
  predecessor: z.unknown(),
  successor: z.unknown(),
});

const SourceNoticeSchema = z.strictObject({
  side: z.enum(['predecessor', 'successor']),
  schema: z.string().max(128).nullable(),
  reason: z.enum([
    'missing',
    'invalid',
    'unsupported-version',
    'unavailable',
    'not-exported',
    'retention-gap',
  ]),
  producerId: NameSchema.nullable(),
});

export const ApplicationStopReadyEvidenceSchema = z
  .strictObject({
    schema: z.literal('application-stop-ready-evidence/v1'),
    status: z.enum(['measured', 'unknown', 'not-applicable']),
    reason: z.enum([
      'complete',
      'first-boot',
      'unselected-process',
      'same-process-epoch',
      'not-exported',
      'forced',
      'crashed',
      'unknown-termination',
      'incomplete',
      'incompatible-source',
      'clock-mismatch',
      'clock-order',
      'epoch-unavailable',
      'activation-unavailable',
    ]),
    durationMs: z.number().nonnegative().nullable(),
    processName: NameSchema,
    role: NameSchema,
    termination: z.enum(['clean', 'forced', 'crashed', 'unknown']),
    predecessor: ApplicationLifecycleBoundarySchema.nullable(),
    successor: ApplicationLifecycleBoundarySchema.nullable(),
    notices: z.array(SourceNoticeSchema).max(2),
  })
  .superRefine((value, context) => {
    if (value.status === 'measured') {
      if (
        value.reason !== 'complete' ||
        value.durationMs === null ||
        !value.predecessor ||
        !value.successor ||
        value.termination !== 'clean'
      )
        context.addIssue({
          code: 'custom',
          message: 'measured application interval requires both clean boundaries',
        });
    } else if (value.durationMs !== null || value.reason === 'complete') {
      context.addIssue({
        code: 'custom',
        message: 'unknown or inapplicable application evidence has no duration',
      });
    }
  });
export type ApplicationStopReadyEvidence = z.infer<
  typeof ApplicationStopReadyEvidenceSchema
>;

export const ApplicationStopReadyEventSchema = z.strictObject({
  eventId: z.string().regex(/^application-stop-ready-[0-9a-f]{64}$/),
  eventType: z.literal('application.stop-ready/v1'),
  occurredAt: UtcInstantSchema,
  observation: ReleaseObservationIdentitySchema,
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid(),
  sha: GitShaSchema,
  payload: ApplicationStopReadyEvidenceSchema,
});
export type ApplicationStopReadyEvent = z.infer<typeof ApplicationStopReadyEventSchema>;
