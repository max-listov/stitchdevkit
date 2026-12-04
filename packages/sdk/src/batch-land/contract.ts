import { z } from 'zod';
import { CodedError } from '../coded-error.ts';
import { Sha256HexSchema } from '../wire-primitives.ts';
import {
  BatchLandCheckResultSchema,
  BatchLandCheckSpecSchema,
  BatchLandCommandArgvSchema,
} from './checks.ts';
import { BatchLandLockHolderSchema } from './lock.ts';

export type BatchLandErrorCode =
  | 'invalid-manifest'
  | 'invalid-path'
  | 'overlapping-roots'
  | 'root-unavailable'
  | 'source-invalid'
  | 'target-invalid'
  | 'usage';

/** Structured failure thrown by batch-land helpers; callers branch on `code`, never on `message`. */
export class BatchLandError extends CodedError<BatchLandErrorCode> {}

/** Return a refusal message when `value` is not a clean POSIX checkout-relative file path. */
export function batchRelativePathProblem(value: string): string | null {
  if (value.length === 0) return 'path must not be empty';
  if (value.includes('\0')) return 'path must not contain NUL bytes';
  if (value.includes('\\')) return 'path must use POSIX forward slashes';
  if (value.startsWith('/')) return 'path must be relative, not absolute';
  if (value.endsWith('/')) return 'path must not end with a slash';
  for (const segment of value.split('/')) {
    if (segment.length === 0) return 'path must not contain empty segments';
    if (segment === '.' || segment === '..')
      return 'path must not contain dot traversal segments';
    if (segment.toLowerCase() === '.git') return 'path must not target .git metadata';
  }
  return null;
}

/** A clean POSIX checkout-relative file path with no traversal, backslashes or `.git` segments. */
export const BatchRelativePathSchema = z.string().superRefine((value, ctx) => {
  const problem = batchRelativePathProblem(value);
  if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
});
export type BatchRelativePath = z.infer<typeof BatchRelativePathSchema>;

export const BatchLandReplaceEntrySchema = z.strictObject({
  path: BatchRelativePathSchema,
  expectedSha256: Sha256HexSchema,
  sourceSha256: Sha256HexSchema.optional(),
});
export type BatchLandReplaceEntry = z.infer<typeof BatchLandReplaceEntrySchema>;

export const BatchLandAddEntrySchema = z.strictObject({
  path: BatchRelativePathSchema,
  sourceSha256: Sha256HexSchema.optional(),
});
export type BatchLandAddEntry = z.infer<typeof BatchLandAddEntrySchema>;

export const BatchLandRemoveEntrySchema = z.strictObject({
  path: BatchRelativePathSchema,
  expectedSha256: Sha256HexSchema,
});
export type BatchLandRemoveEntry = z.infer<typeof BatchLandRemoveEntrySchema>;

export const BatchLandHttpObserverSchema = z.strictObject({
  kind: z.literal('http'),
  url: z
    .url()
    .refine((value) => value.startsWith('http://') || value.startsWith('https://'), {
      error: 'HTTP observer URL must use http:// or https://',
    }),
  expectedStatus: z.number().int().min(100).max(599).optional(),
  contentTypeIncludes: z.string().min(1).optional(),
  expect: z.array(z.string().min(1)).optional(),
  forbid: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxBodyBytes: z.number().int().positive().optional(),
});
export type BatchLandHttpObserver = z.infer<typeof BatchLandHttpObserverSchema>;

export const BatchLandCommandObserverSchema = z.strictObject({
  kind: z.literal('command'),
  argv: BatchLandCommandArgvSchema,
  expect: z.array(z.string().min(1)).optional(),
  forbid: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type BatchLandCommandObserver = z.infer<typeof BatchLandCommandObserverSchema>;

export const BatchLandObserverSchema = z.discriminatedUnion('kind', [
  BatchLandHttpObserverSchema,
  BatchLandCommandObserverSchema,
]);
export type BatchLandObserver = z.infer<typeof BatchLandObserverSchema>;

interface ManifestPathEntry {
  readonly section: 'replace' | 'add' | 'remove';
  readonly index: number;
  readonly path: string;
}

function collectManifestPathEntries(manifest: {
  readonly replace: readonly BatchLandReplaceEntry[];
  readonly add: readonly BatchLandAddEntry[];
  readonly remove: readonly BatchLandRemoveEntry[];
}): ManifestPathEntry[] {
  const entries: ManifestPathEntry[] = [];
  for (const [index, entry] of manifest.replace.entries())
    entries.push({ section: 'replace', index, path: entry.path });
  for (const [index, entry] of manifest.add.entries())
    entries.push({ section: 'add', index, path: entry.path });
  for (const [index, entry] of manifest.remove.entries())
    entries.push({ section: 'remove', index, path: entry.path });
  return entries;
}

function validateManifestPathCollisions(
  entries: readonly ManifestPathEntry[],
  ctx: z.RefinementCtx,
): void {
  const seen = new Map<string, ManifestPathEntry>();
  const allPaths = new Set<string>();
  const writeLower = new Map<string, ManifestPathEntry>();

  for (const entry of entries) {
    const previous = seen.get(entry.path);
    if (previous !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [entry.section, entry.index, 'path'],
        message: `duplicate path "${entry.path}" already declared in ${previous.section}`,
      });
    } else {
      seen.set(entry.path, entry);
      allPaths.add(entry.path);
    }
    if (entry.section !== 'remove') {
      const lower = entry.path.toLowerCase();
      if (!writeLower.has(lower)) writeLower.set(lower, entry);
    }
  }

  for (const entry of entries) {
    const segments = entry.path.split('/');
    for (let length = 1; length < segments.length; length += 1) {
      const prefix = segments.slice(0, length).join('/');
      if (allPaths.has(prefix)) {
        ctx.addIssue({
          code: 'custom',
          path: [entry.section, entry.index, 'path'],
          message: `file-vs-directory prefix collision between "${prefix}" and "${entry.path}"`,
        });
      }
    }
    if (entry.section === 'remove') {
      const colliding = writeLower.get(entry.path.toLowerCase());
      if (colliding !== undefined && colliding.path !== entry.path) {
        ctx.addIssue({
          code: 'custom',
          path: [entry.section, entry.index, 'path'],
          message: `case-insensitive collision between remove "${entry.path}" and ${colliding.section} "${colliding.path}"`,
        });
      }
    }
  }
}

export const BatchLandManifestSchema = z
  .strictObject({
    schema: z.literal('batch-land-manifest/v1'),
    replace: z.array(BatchLandReplaceEntrySchema),
    add: z.array(BatchLandAddEntrySchema),
    remove: z.array(BatchLandRemoveEntrySchema),
    observers: z.array(BatchLandObserverSchema).optional(),
    beforeWriteChecks: z.array(BatchLandCheckSpecSchema).optional(),
    postLandChecks: z.array(BatchLandCheckSpecSchema).optional(),
    warnPathPrefixes: z.array(z.string().min(1)).optional(),
  })
  .superRefine((manifest, ctx) => {
    validateManifestPathCollisions(collectManifestPathEntries(manifest), ctx);
  });
export type BatchLandManifest = z.infer<typeof BatchLandManifestSchema>;

export const BatchLandStatusSchema = z.enum([
  'ok',
  'checked',
  'refused',
  'locked',
  'format-refused',
  'check-failed-rolled-back',
  'observer-failed',
  'failed',
]);
export type BatchLandStatus = z.infer<typeof BatchLandStatusSchema>;

export const BatchLandModeSchema = z.enum(['check', 'apply']);
export type BatchLandMode = z.infer<typeof BatchLandModeSchema>;

export const BatchLandObserverStatusSchema = z.enum([
  'not-configured',
  'confirmed',
  'failed',
]);
export type BatchLandObserverStatus = z.infer<typeof BatchLandObserverStatusSchema>;

export const BatchLandRemainingSchema = z.strictObject({
  replace: z.array(BatchRelativePathSchema),
  add: z.array(BatchRelativePathSchema),
  remove: z.array(BatchRelativePathSchema),
});
export type BatchLandRemaining = z.infer<typeof BatchLandRemainingSchema>;

export const BatchLandLandedSchema = z.strictObject({
  replaced: z.array(BatchRelativePathSchema),
  added: z.array(BatchRelativePathSchema),
  removed: z.array(BatchRelativePathSchema),
  writeOrder: z.array(BatchRelativePathSchema),
  remaining: BatchLandRemainingSchema.optional(),
});
export type BatchLandLanded = z.infer<typeof BatchLandLandedSchema>;

export const BatchLandBrokenCycleSchema = z.strictObject({
  from: BatchRelativePathSchema,
  to: BatchRelativePathSchema,
  specifier: z.string().min(1),
  edgeKind: z.enum(['type-only', 'runtime']),
  cycle: z.array(BatchRelativePathSchema).min(2),
});
export type BatchLandBrokenCycle = z.infer<typeof BatchLandBrokenCycleSchema>;

export const BatchLandWarningSchema = z.strictObject({
  code: z.enum([
    'parse-failed',
    'workspace-manifest-unreadable',
    'sensitive-path-prefix',
  ]),
  path: BatchRelativePathSchema,
  detail: z.string().min(1),
});
export type BatchLandWarning = z.infer<typeof BatchLandWarningSchema>;

export const BatchLandRefusalCodeSchema = z.enum([
  'invalid-manifest',
  'invalid-path',
  'overlapping-roots',
  'root-unavailable',
  'locked',
  'lock-unavailable',
  'format-check-failed',
  'post-land-check-failed',
  'path-escapes-root',
  'symlink-refused',
  'non-regular-file',
  'target-missing',
  'target-already-exists',
  'target-hash-mismatch',
  'target-changed-before-commit',
  'source-missing',
  'source-hash-mismatch',
  'parent-not-directory',
  'staging-failed',
  'commit-failed',
]);
export type BatchLandRefusalCode = z.infer<typeof BatchLandRefusalCodeSchema>;

export const BatchLandRefusalSchema = z.strictObject({
  code: BatchLandRefusalCodeSchema,
  path: z.string().min(1),
  detail: z.string().min(1),
  expectedSha256: Sha256HexSchema.optional(),
  actualSha256: Sha256HexSchema.optional(),
});
export type BatchLandRefusal = z.infer<typeof BatchLandRefusalSchema>;

export const BatchLandRollbackSkipSchema = z.strictObject({
  path: BatchRelativePathSchema,
  reason: z.string().min(1),
});
export type BatchLandRollbackSkip = z.infer<typeof BatchLandRollbackSkipSchema>;

export const BatchLandRollbackFailureSchema = z.strictObject({
  path: z.string().min(1),
  detail: z.string().min(1),
});
export type BatchLandRollbackFailure = z.infer<typeof BatchLandRollbackFailureSchema>;

export const BatchLandRollbackSchema = z.strictObject({
  restored: z.array(BatchRelativePathSchema),
  removedAdded: z.array(BatchRelativePathSchema),
  skippedThirdParty: z.array(BatchLandRollbackSkipSchema),
  failed: z.array(BatchLandRollbackFailureSchema),
  complete: z.boolean(),
});
export type BatchLandRollback = z.infer<typeof BatchLandRollbackSchema>;

export const BatchLandTouchRecordSchema = z.strictObject({
  path: BatchRelativePathSchema,
  pass: z.number().int().positive(),
  mtimeMs: z.number().nonnegative(),
});
export type BatchLandTouchRecord = z.infer<typeof BatchLandTouchRecordSchema>;

export const BatchLandObservationSchema = z.strictObject({
  kind: z.enum(['http', 'command']),
  target: z.string().min(1),
  confirmed: z.boolean(),
  attempts: z.number().int().positive(),
  retouchedAfterMiss: z.boolean(),
  statusCode: z.number().int().optional(),
  exitCode: z.number().int().nullable().optional(),
  detail: z.string().min(1),
});
export type BatchLandObservation = z.infer<typeof BatchLandObservationSchema>;

export const BatchLandReportSchema = z.strictObject({
  schema: z.literal('batch-land-report/v1'),
  status: BatchLandStatusSchema,
  mode: BatchLandModeSchema,
  observerStatus: BatchLandObserverStatusSchema,
  retouchedAfterMiss: z.boolean(),
  landed: BatchLandLandedSchema,
  brokenCycles: z.array(BatchLandBrokenCycleSchema),
  warnings: z.array(BatchLandWarningSchema),
  refusals: z.array(BatchLandRefusalSchema),
  touched: z.array(BatchLandTouchRecordSchema),
  observations: z.array(BatchLandObservationSchema),
  checks: z.array(BatchLandCheckResultSchema).optional(),
  rollback: BatchLandRollbackSchema.optional(),
  lockHolder: BatchLandLockHolderSchema.nullable().optional(),
});
export type BatchLandReport = z.infer<typeof BatchLandReportSchema>;

/** Format Zod issues into a concise single-line operator diagnostic. */
export function formatBatchLandZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const location = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${location}${issue.message}`;
    })
    .join('; ');
}
