import { z } from 'zod';
import { CommandBoundError } from '../../../../src/command-error.ts';
import { Pm2ReadError } from './pm2-rpc-read.ts';

const ReasonSchema = z.enum([
  'capture-failed',
  'nonzero-exit',
  'unparseable',
  'daemon-unknown',
  'rpc-failed',
  'invalid-row',
  'ambiguous',
  'metadata-missing',
  'observer-failed',
]);
const SystemCodeSchema = z.enum([
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOTDIR',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENAMETOOLONG',
  'EINVAL',
  'EADDRINUSE',
  'ENOBUFS',
  'EMFILE',
  'ENFILE',
  'EIO',
]);
const CauseCodeSchema = z.enum([
  ...SystemCodeSchema.options,
  'pm2-read-package-unavailable',
  'pm2-read-package-unverified',
  'pm2-read-scope-invalid',
  'pm2-read-scope-symlink',
  'pm2-read-scope-owner-mismatch',
  'pm2-read-socket-owner-mismatch',
  'pm2-read-socket-drift',
  'pm2-read-transport-unrecognised',
  'pm2-read-existing-daemon-unavailable',
  'pm2-read-cancelled',
  'pm2-read-timeout',
  'pm2-read-disconnected',
  'pm2-read-output-budget',
  'command-timeout',
  'command-output-budget',
  'cancelled',
  'schema-invalid',
  'json-invalid',
  'unknown-cause',
]);
const SchemaFieldSchema = z.enum([
  'name',
  'pid',
  'pm_id',
  'monit',
  'memory',
  'cpu',
  'pm2_env',
  'status',
  'restart_time',
  'pm_uptime',
  'DEVKIT_RELEASE_SHA',
  'DEVKIT_RELEASE_ROOT',
  'pm_out_log_path',
  'pm_err_log_path',
  'axm_options',
  'isModule',
  'unknown-field',
]);
const SchemaPathSchema = z.array(
  z.union([SchemaFieldSchema, z.number().int().nonnegative()]),
);
const CauseSchema = z.strictObject({
  code: CauseCodeSchema,
  schemaPaths: z.array(SchemaPathSchema.max(16)).max(8).optional(),
});
const MetadataFieldSchema = z.enum(['releaseSha', 'releaseRoot', 'pid']);

/** Public diagnostics carry stable codes and schema coordinates, never process output. */
export const Pm2ObservationFailureSchema = z.strictObject({
  reason: ReasonSchema,
  exitCode: z.number().int().optional(),
  causes: z.array(CauseSchema).max(8).optional(),
  rowIndices: z.array(z.number().int().nonnegative()).max(32).optional(),
  missingMetadata: z.array(MetadataFieldSchema).max(3).optional(),
});
export type Pm2ObservationFailure = z.infer<typeof Pm2ObservationFailureSchema>;

const internalCauses = new WeakMap<object, unknown>();

/** Internal callers retain the original exception independently of the serialized projection. */
export function pm2ObservationFailureCause(failure: unknown): unknown {
  return typeof failure === 'object' && failure !== null
    ? internalCauses.get(failure)
    : undefined;
}

function schemaPath(path: readonly PropertyKey[]) {
  return path.slice(0, 16).map((field) => {
    if (typeof field === 'number' && Number.isSafeInteger(field) && field >= 0)
      return field;
    const parsed = SchemaFieldSchema.safeParse(field);
    return parsed.success ? parsed.data : 'unknown-field';
  });
}

function safeCause(cause: unknown): z.infer<typeof CauseSchema> {
  if (cause instanceof Pm2ReadError) return { code: cause.code };
  if (cause instanceof CommandBoundError)
    return {
      code: cause.code === 'timeout' ? 'command-timeout' : 'command-output-budget',
    };
  if (cause instanceof z.ZodError)
    return {
      code: 'schema-invalid',
      schemaPaths: cause.issues.slice(0, 8).map((issue) => schemaPath(issue.path)),
    };
  if (cause instanceof SyntaxError) return { code: 'json-invalid' };
  if (cause instanceof DOMException) {
    if (cause.name === 'AbortError') return { code: 'cancelled' };
    if (cause.name === 'TimeoutError') return { code: 'command-timeout' };
  }
  const system = z.object({ code: SystemCodeSchema }).safeParse(cause);
  return { code: system.success ? system.data.code : 'unknown-cause' };
}

function safeCauses(cause: unknown): z.infer<typeof CauseSchema>[] {
  const causes: z.infer<typeof CauseSchema>[] = [];
  const seen = new Set<unknown>();
  let current = cause;
  while (current !== undefined && !seen.has(current) && causes.length < 8) {
    seen.add(current);
    causes.push(safeCause(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return causes;
}

export function pm2ObservationFailure(input: {
  reason: string;
  cause?: unknown;
  exitCode?: number;
  rowIndices?: readonly number[];
  missingMetadata?: readonly z.infer<typeof MetadataFieldSchema>[];
}): Pm2ObservationFailure {
  const reason = ReasonSchema.safeParse(input.reason);
  const failure = Pm2ObservationFailureSchema.parse({
    reason: reason.success ? reason.data : 'observer-failed',
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    ...(input.cause === undefined ? {} : { causes: safeCauses(input.cause) }),
    ...(input.rowIndices === undefined
      ? {}
      : { rowIndices: [...new Set(input.rowIndices)].slice(0, 32) }),
    ...(input.missingMetadata === undefined
      ? {}
      : { missingMetadata: [...new Set(input.missingMetadata)] }),
  });
  if (input.cause !== undefined) internalCauses.set(failure, input.cause);
  return failure;
}
