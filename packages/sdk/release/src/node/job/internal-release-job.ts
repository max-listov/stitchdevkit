import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/index.ts';
import { DeclaredNodeJobSchema, NodeJobLimitsSchema } from './node-job-contract.ts';

/** The revision identifies a sealed owner policy, never a version chosen by a caller. */
export const InternalReleaseJobRequestSchema = z.strictObject({
  action: z.enum(['start', 'retry', 'resume']),
  'profile-revision': Sha256HexSchema,
});

const InternalReleaseJobDeclarationInputSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .max(64),
  command: z.string().startsWith('/'),
  profileRevision: InternalReleaseJobRequestSchema.shape['profile-revision'],
  limits: NodeJobLimitsSchema,
});

/** Uses the existing authenticated job transport and its durable request identity. */
export function declareInternalReleaseJob(
  input: z.input<typeof InternalReleaseJobDeclarationInputSchema>,
) {
  const declaration = InternalReleaseJobDeclarationInputSchema.parse(input);
  return DeclaredNodeJobSchema.parse({
    name: declaration.name,
    label: 'Publish the sealed internal release',
    command: declaration.command,
    args: ['{action}', '{profile-revision}'],
    parameters: [
      {
        name: 'action',
        kind: 'enum',
        values: InternalReleaseJobRequestSchema.shape.action.options,
      },
      { name: 'profile-revision', kind: 'enum', values: [declaration.profileRevision] },
    ],
    limits: declaration.limits,
    // Recovery is explicit: a fresh request names retry/resume of the same sealed profile.
    resumable: false,
  });
}
