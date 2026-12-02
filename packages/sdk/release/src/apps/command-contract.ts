import { readFile } from 'node:fs/promises';
import { AppError } from 'stitchkit/contract';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { GitShaSchema } from '../../../src/index.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { type HostAppsSnapshot, HostAppsSnapshotSchema } from '../host-apps/contract.ts';
import { HostAppsEventSchema } from '../host-apps/contract-events.ts';
import type { createHostAppsOperator } from '../host-apps/operator.ts';
import {
  GitVersionCapabilitySchema,
  inspectGitVersionOutput,
  readGitVersionOutput,
} from '../system/git-version.ts';

function metricEvidenceIssues(snapshot: HostAppsSnapshot) {
  return snapshot.rows.flatMap((row) =>
    Object.entries(row.metricEvidence).flatMap(([metric, evidence]) =>
      evidence.status === 'measured'
        ? []
        : [{ selector: row.selector, metric, status: evidence.status }],
    ),
  );
}

export const HostAppsSelectionSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('not-found') }),
  z.strictObject({ status: z.literal('ambiguous-target') }),
]);
export const HostAppsSnapshotOrSelectionSchema = z.union([
  HostAppsSnapshotSchema,
  HostAppsSelectionSchema,
]);
export const HostAppsEventEvidenceSchema = z.strictObject({
  status: z.enum(['ok', 'corrupt']),
  events: z.array(HostAppsEventSchema),
});
export const HostAppsDoctorSchema = z.strictObject({
  schema: z.literal('host-apps-doctor/v1'),
  status: z.enum(['ok', 'degraded']),
  catalogRevision: z.number().int().nonnegative(),
  git: GitVersionCapabilitySchema,
  errors: HostAppsSnapshotSchema.shape.errors,
  unresolvedRestartIntents: z.array(z.string()),
  metricEvidence: z.array(
    z.strictObject({
      selector: z.string().min(1),
      metric: z.enum([
        'cpuUsageNSec',
        'cpuPercent',
        'memoryCurrentBytes',
        'memoryPeakBytes',
        'memoryHighBytes',
        'memoryLimitBytes',
        'tasksCurrent',
      ]),
      status: z.enum([
        'warming',
        'reset',
        'stale',
        'unavailable',
        'observer-failed',
        'unsupported',
      ]),
    }),
  ),
  releasesNotRollbackable: z.array(
    z.strictObject({
      deployment: ReleaseObservationIdentitySchema,
      releaseSha: GitShaSchema,
      identity: ReleaseObservationIdentitySchema,
      reason: z.literal('sealed-under-another-identity'),
    }),
  ),
});
/**
 * The doctor's answer, built once for the command and the tool alike.
 *
 * Releases sealed under another identity are named rather than failed: after
 * an identity cutover they are expected, they are refused by name if a rollback
 * asks for one, and retention removes them on its own. A status that stayed
 * red for a state the contract declares would teach ignoring the next red.
 */
export async function hostAppsDoctor(
  operator: Pick<
    ReturnType<typeof createHostAppsOperator>,
    'snapshot' | 'eventEvidence' | 'pendingRestartIntents' | 'releasesOfAnotherIdentity'
  >,
  options?: { gitVersion?: () => Promise<string | null> },
): Promise<z.infer<typeof HostAppsDoctorSchema>> {
  const snapshot = await operator.snapshot();
  const eventEvidence = await operator.eventEvidence();
  const intents = new Set(await operator.pendingRestartIntents());
  const git = inspectGitVersionOutput(
    await (options?.gitVersion ?? (() => readGitVersionOutput()))(),
  );
  return HostAppsDoctorSchema.parse({
    schema: 'host-apps-doctor/v1',
    status:
      snapshot.outcome === 'ok' &&
      eventEvidence.status === 'ok' &&
      git.status === 'supported' &&
      snapshot.rows.every((row) => row.state === 'running' || row.state === 'retired') &&
      intents.size === 0
        ? 'ok'
        : 'degraded',
    catalogRevision: snapshot.catalogRevision,
    git,
    errors: snapshot.errors,
    unresolvedRestartIntents: [...intents].sort(),
    metricEvidence: metricEvidenceIssues(snapshot),
    releasesNotRollbackable: (await operator.releasesOfAnotherIdentity()).map(
      (entry) => ({
        ...entry,
        reason: 'sealed-under-another-identity',
      }),
    ),
  });
}

export const HostAppsStreamedSchema = z.strictObject({
  schema: z.literal('host-apps-streamed/v1'),
  exitCode: z.number().int(),
});

export const AbsoluteJsonFileSchema = absolutePath(
  'request file must be an absolute path',
);

export async function readJsonRequest(target: string): Promise<unknown> {
  let contents: string;
  try {
    contents = await readFile(AbsoluteJsonFileSchema.parse(target), 'utf8');
  } catch (error) {
    const failure = z
      .object({ code: z.enum(['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR']) })
      .safeParse(error);
    if (!failure.success) throw error;
    throw new AppError('REQUEST_FILE_UNAVAILABLE', {
      message: 'The request file cannot be read.',
      status: 400,
      hint: `Check the absolute request-file path and read permissions (${failure.data.code}).`,
    });
  }
  try {
    return JSON.parse(contents);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new AppError('REQUEST_FILE_INVALID', {
      message: 'The request file does not contain valid JSON.',
      status: 400,
      hint: 'Correct the request file and run the command again.',
    });
  }
}
