import { z } from 'zod';

const KNOWN_FIELDS = new Set([
  'deployments',
  'targets',
  'releases',
  'resourceBudget',
  'cpuPercent',
  'memoryMb',
  'schema',
  'revision',
  'identity',
  'projectId',
  'deploymentId',
  'environment',
  'runtimeRoot',
  'releaseSha',
  'declarationSha256',
  'result',
  'rows',
  'state',
]);
export const ResidentReadDiagnosticSchema = z.strictObject({
  code: z.enum([
    'schema-invalid',
    'permission-denied',
    'not-found',
    'io-failed',
    'operation-failed',
  ]),
  issues: z
    .array(
      z.strictObject({
        code: z.string().max(40),
        path: z.array(z.union([z.string().max(40), z.number().int()])).max(12),
      }),
    )
    .max(8),
});
export type ResidentReadDiagnostic = z.infer<typeof ResidentReadDiagnosticSchema>;

/** Values, arbitrary property names, messages and stacks never cross this projection. */
export function residentReadDiagnostic(error: unknown): ResidentReadDiagnostic {
  if (error instanceof z.ZodError) {
    return {
      code: 'schema-invalid',
      issues: error.issues.slice(0, 8).map((issue) => ({
        code: issue.code,
        path: issue.path
          .slice(0, 12)
          .map((part) =>
            typeof part === 'number' && Number.isSafeInteger(part)
              ? part
              : typeof part === 'string' && KNOWN_FIELDS.has(part)
                ? part
                : '[field]',
          ),
      })),
    };
  }
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
  return {
    code:
      code === 'EACCES' || code === 'EPERM'
        ? 'permission-denied'
        : code === 'ENOENT'
          ? 'not-found'
          : code === 'EIO' || code === 'ENOSPC'
            ? 'io-failed'
            : 'operation-failed',
    issues: [],
  };
}
