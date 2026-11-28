import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../src/index.ts';
import { ProcessStartTimeSchema } from '../process/process-binding.ts';
import {
  type ReleaseActivationAttempt,
  ReleaseActivationAttemptSchema,
} from './application-activation-attempt.ts';

export const ApplicationActivationContextSchema = z
  .strictObject({
    schema: z.literal('application-activation-context/v1'),
    activation: ReleaseActivationAttemptSchema,
    kind: z.enum(['admission-stopped', 'ready']),
    applicationId: z.string().min(1).max(128),
    processName: z.string().min(1).max(128),
    role: z.string().min(1).max(128),
    releaseSha: GitShaSchema,
    declarationSha256: Sha256HexSchema,
    passportSha256: Sha256HexSchema,
    runtimeManifestSha256: Sha256HexSchema,
    expectedEpoch: z
      .strictObject({
        pid: z.number().int().positive(),
        startTime: ProcessStartTimeSchema.readonly(),
      })
      .readonly()
      .nullable(),
  })
  .readonly();
export type ApplicationActivationContext = z.infer<
  typeof ApplicationActivationContextSchema
>;
export const APPLICATION_ACTIVATION_CONTEXT_ENV = 'DEVKIT_APPLICATION_ACTIVATION_CONTEXT';
export const MAX_ACTIVATION_CONTEXT_BYTES = 65536;

export interface ApplicationActivationCoordinator {
  timeoutMs: number;
  /** Arm a live producer before mutation, without manufacturing a stop attestation. */
  prepare(input: {
    activation: ReleaseActivationAttempt;
    processName: string;
    predecessor: ApplicationActivationContext | null;
    successor: ApplicationActivationContext | null;
    signal: AbortSignal;
  }): Promise<void>;
}
