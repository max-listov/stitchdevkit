import { z } from 'zod';

const StableRunIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/)
  .max(64);

const ProjectRunReadinessSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({
    kind: z.literal('tcp'),
    timeoutMs: z.number().int().min(100).max(120_000),
  }),
]);

const ProjectRunCommandSchema = z.strictObject({
  id: StableRunIdSchema,
  executable: z.string().min(1).max(4_096),
  args: z.array(z.string().max(4_096)).max(128),
  readiness: ProjectRunReadinessSchema,
  endpointPath: z
    .string()
    .startsWith('/')
    .max(2_048)
    .refine(
      (value) => !value.includes('?') && !value.includes('#') && !value.includes('..'),
      'An endpoint path cannot carry a query, fragment or traversal segment',
    )
    .optional(),
});

/**
 * Commands a node may start for one development or preview deployment.
 *
 * A caller selects one of these stable ids. It never sends an executable,
 * arguments, environment or working directory across the service boundary.
 */
export const ProjectRunDeclarationSchema = z
  .strictObject({
    primaryCommandId: StableRunIdSchema,
    commands: z.array(ProjectRunCommandSchema).min(1).max(32),
  })
  .superRefine((value, context) => {
    const ids = value.commands.map((command) => command.id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: 'custom',
        path: ['commands'],
        message: 'project run command ids must be unique',
      });
    }
    if (!ids.includes(value.primaryCommandId)) {
      context.addIssue({
        code: 'custom',
        path: ['primaryCommandId'],
        message: 'the primary command id must name one declared command',
      });
    }
  });
export type ProjectRunDeclaration = z.infer<typeof ProjectRunDeclarationSchema>;
