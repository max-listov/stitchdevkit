import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { ReleaseLayout } from '../engine/layout.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import type { RollbackStage } from '../transports/rollback-contract.ts';

export async function latestAttempt(
  layout: ReleaseLayout,
): Promise<ReleaseAttempt | null> {
  const raw = await readTextOrNull(layout.attemptReportPath);
  const parsed = ReleaseAttemptSchema.safeParse(
    raw === null ? null : parseJsonOrNull(raw),
  );
  return parsed.success ? parsed.data : null;
}

export async function readRetainedRollback(
  layout: ReleaseLayout,
  stage: RollbackStage,
  exitCode: number,
): Promise<ReleaseAttempt | null> {
  const { request, previousAttemptId, startedAt } = stage;
  const latest = await latestAttempt(layout);
  if (exitCode !== 0 && (!latest || latest.attemptId === previousAttemptId)) return null;
  if (
    !latest ||
    latest.attemptId === previousAttemptId ||
    latest.command !== 'rollback' ||
    latest.sha !== request.sha ||
    latest.previousSha !== request.previousSha ||
    latest.invocationId != null ||
    !latest.finishedAt ||
    Date.parse(latest.startedAt) < Date.parse(startedAt) ||
    latest.status !== (exitCode === 0 ? 'verified' : 'failed')
  )
    throw new Error(
      'rollback-activation-evidence-mismatch: no new correlated retained attempt',
    );

  const archive = path.join(
    layout.attemptsRoot,
    `${request.sha}-${latest.attemptId}.json`,
  );
  const retained = ReleaseAttemptSchema.parse(
    JSON.parse(await readFile(archive, 'utf8')),
  );
  if (
    retained.attemptId !== latest.attemptId ||
    retained.sha !== latest.sha ||
    retained.previousSha !== latest.previousSha ||
    retained.command !== latest.command ||
    retained.invocationId != null ||
    retained.status !== latest.status ||
    retained.finishedAt !== latest.finishedAt
  )
    throw new Error(
      'rollback-activation-evidence-mismatch: retained attempt archive differs',
    );
  return retained;
}
