import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  passportDigest,
  passportMatchesItsSeal,
} from '../contract/managed-application-runtime.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import { type ReleaseAttempt, ReleaseAttemptSchema } from '../engine/outcome-schema.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import {
  appendObservationEvent,
  readObservationEventById,
} from '../node/observation/observation-journal.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  type ApplicationLifecycleBoundary,
  ApplicationLifecycleBoundarySchema,
  ApplicationLifecycleUnavailableSchema,
  ApplicationStopReadyEventSchema,
  type ApplicationStopReadyEvidence,
  ApplicationStopReadyEvidenceSchema,
  ApplicationStopReadyInputSchema,
} from './application-stop-ready-contract.ts';

const MAX_APPLICATION_STOP_READY_BYTES = 16_384;
const SourceVersionSchema = z.looseObject({ schema: z.string().max(128) });

/** The pair is an application attestation; engine timestamps are never a substitute. */
export function correlateApplicationStopReady(input: {
  attempt: ReleaseAttempt;
  processName: string;
  role: string;
  evidence: unknown;
}): ApplicationStopReadyEvidence {
  if (
    Buffer.byteLength(JSON.stringify(input.evidence) ?? '') >
    MAX_APPLICATION_STOP_READY_BYTES
  )
    throw new Error('application-stop-ready-oversized');
  const raw = ApplicationStopReadyInputSchema.parse(input.evidence);
  const notices: ApplicationStopReadyEvidence['notices'] = [];
  const parse = (value: unknown, side: 'predecessor' | 'successor') => {
    if (value === null || value === undefined) {
      notices.push({ side, schema: null, reason: 'missing', producerId: null });
      return null;
    }
    const unavailable = ApplicationLifecycleUnavailableSchema.safeParse(value);
    if (unavailable.success) {
      notices.push({
        side,
        schema: unavailable.data.schema,
        reason: unavailable.data.reason,
        producerId: unavailable.data.producerId,
      });
      return null;
    }
    const version = SourceVersionSchema.safeParse(value);
    const boundary = ApplicationLifecycleBoundarySchema.safeParse(value);
    if (!boundary.success) {
      notices.push({
        side,
        schema: version.success ? version.data.schema : null,
        producerId: null,
        reason:
          version.success && version.data.schema !== 'application-lifecycle-boundary/v1'
            ? 'unsupported-version'
            : 'invalid',
      });
      return null;
    }
    const record = boundary.data;
    if (
      record.invocationId !== input.attempt.invocationId ||
      record.attemptId !== input.attempt.attemptId ||
      record.processName !== input.processName ||
      record.role !== input.role ||
      record.kind !== (side === 'predecessor' ? 'admission-stopped' : 'ready')
    )
      throw new Error('application-stop-ready-correlation-mismatch');
    const at = Date.parse(record.occurredAt);
    if (
      at < Date.parse(input.attempt.startedAt) ||
      (input.attempt.finishedAt !== null && at > Date.parse(input.attempt.finishedAt))
    )
      throw new Error('application-stop-ready-outside-attempt');
    const snapshot =
      input.attempt.processActivation?.[side === 'predecessor' ? 'before' : 'after'][
        input.processName
      ];
    if (
      !snapshot ||
      snapshot.releaseSha !== record.releaseSha ||
      snapshot.pid !== record.epoch.pid ||
      canonicalJson(snapshot.startTime ?? null) !== canonicalJson(record.epoch.startTime)
    )
      throw new Error('application-stop-ready-process-epoch-mismatch');
    return record;
  };
  const predecessor = parse(raw.predecessor, 'predecessor');
  const successor = parse(raw.successor, 'successor');
  const base = {
    schema: 'application-stop-ready-evidence/v1',
    processName: input.processName,
    role: input.role,
    termination: raw.termination,
    predecessor,
    successor,
    notices,
    durationMs: null,
  };
  const result = (
    status: ApplicationStopReadyEvidence['status'],
    reason: ApplicationStopReadyEvidence['reason'],
    durationMs: number | null = null,
  ) => ApplicationStopReadyEvidenceSchema.parse({ ...base, status, reason, durationMs });
  const activation = input.attempt.processActivation;
  if (!activation) return result('unknown', 'activation-unavailable');
  if (!activation.selectedProcesses.includes(input.processName)) {
    if (predecessor || successor)
      throw new Error('application-stop-ready-unselected-evidence');
    return result('not-applicable', 'unselected-process');
  }
  if (!activation.before[input.processName]) return result('unknown', 'first-boot');
  if (raw.termination !== 'clean')
    return result(
      'unknown',
      raw.termination === 'unknown' ? 'unknown-termination' : raw.termination,
    );
  if (
    notices.some(
      (notice) => notice.reason === 'invalid' || notice.reason === 'unsupported-version',
    )
  )
    return result('unknown', 'incompatible-source');
  if (!predecessor && !successor) return result('unknown', 'not-exported');
  if (!predecessor || !successor) return result('unknown', 'incomplete');
  if (
    predecessor.epoch.startTime.status !== 'known' ||
    successor.epoch.startTime.status !== 'known'
  )
    return result('unknown', 'epoch-unavailable');
  if (
    predecessor.epoch.id === successor.epoch.id ||
    (predecessor.epoch.pid === successor.epoch.pid &&
      canonicalJson(predecessor.epoch.startTime) ===
        canonicalJson(successor.epoch.startTime))
  )
    return result('not-applicable', 'same-process-epoch');
  if (predecessor.clock.bootId !== successor.clock.bootId)
    return result('unknown', 'clock-mismatch');
  for (const boundary of [predecessor, successor]) {
    if (
      boundary.epoch.startTime.status === 'known' &&
      boundary.epoch.startTime.domain === 'monotonic' &&
      boundary.epoch.startTime.bootId !== boundary.clock.bootId
    )
      return result('unknown', 'clock-mismatch');
  }
  const duration = successor.clock.milliseconds - predecessor.clock.milliseconds;
  if (duration < 0) return result('unknown', 'clock-order');
  return result('measured', 'complete', duration);
}

async function readBoundedJson(file: string, maximum: number): Promise<unknown> {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > maximum)
      throw new Error('application-stop-ready-source-unavailable');
    const buffer = Buffer.alloc(maximum + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maximum) throw new Error('application-stop-ready-source-oversized');
    return JSON.parse(buffer.subarray(0, offset).toString('utf8'));
  } finally {
    await handle.close();
  }
}

async function assertSourceManifest(
  runtimeRoot: string,
  snapshot: ReleaseProcessSnapshot,
  boundary: ApplicationLifecycleBoundary,
  attempt: ReleaseAttempt,
): Promise<void> {
  const releaseRoot = path.join(runtimeRoot, 'releases', boundary.releaseSha);
  if (snapshot.releaseRoot !== releaseRoot)
    throw new Error('application-stop-ready-release-root-mismatch');
  const raw = await readBoundedJson(
    path.join(releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
    1024 * 1024,
  );
  const manifest = ProductionRuntimeManifestSchema.parse(raw);
  const passport = manifest.managedApplicationRuntime;
  if (canonicalJson(manifest.identity) !== canonicalJson(attempt.observation))
    throw new Error('application-stop-ready-deployment-mismatch');
  if (
    !passport ||
    manifest.releaseSha !== boundary.releaseSha ||
    (!passport.declaration.roles.some(
      (role) => role.id === boundary.role && role.processName === boundary.processName,
    ) &&
      !(
        passport.declaration.roles.length === 0 &&
        passport.declaration.processName === boundary.processName &&
        passport.declaration.componentId === boundary.role
      ))
  )
    throw new Error('application-stop-ready-passport-role-mismatch');
  if (
    passport.declaration.applicationId !== boundary.applicationId ||
    passport.declarationSha256 !== boundary.declarationSha256 ||
    passport.releaseSha !== boundary.releaseSha ||
    canonicalJson(passport.identity) !== canonicalJson(manifest.identity) ||
    !passportMatchesItsSeal(passport) ||
    passportDigest(passport) !== boundary.passportSha256 ||
    canonicalDigest(raw) !== boundary.runtimeManifestSha256
  )
    throw new Error('application-stop-ready-manifest-mismatch');
}

/** Append evidence for an existing exact attempt, never mutate its production verdict. */
export async function publishApplicationStopReadyEvidence(input: {
  runtimeRoot: string;
  sha: string;
  invocationId: string;
  attemptId: string;
  processName: string;
  role: string;
  evidence: unknown;
}) {
  const root = AbsolutePathSchema.parse(input.runtimeRoot);
  const sha = GitShaSchema.parse(input.sha);
  const attemptId = z.uuid().parse(input.attemptId);
  const invocationId = ReleaseInvocationIdSchema.parse(input.invocationId);
  const attempt = ReleaseAttemptSchema.parse(
    await readBoundedJson(
      path.join(root, 'state/runtime/attempts', `${sha}-${attemptId}.json`),
      4 * 1024 * 1024,
    ),
  );
  if (
    attempt.sha !== sha ||
    attempt.attemptId !== attemptId ||
    attempt.invocationId !== invocationId ||
    !attempt.observation
  )
    throw new Error('application-stop-ready-attempt-mismatch');
  if (attempt.finishedAt === null)
    throw new Error('application-stop-ready-attempt-not-terminal');
  const evidence = correlateApplicationStopReady({ ...input, attempt });
  for (const side of ['predecessor', 'successor']) {
    const boundary = side === 'predecessor' ? evidence.predecessor : evidence.successor;
    const snapshot =
      attempt.processActivation?.[side === 'predecessor' ? 'before' : 'after'][
        input.processName
      ];
    if (boundary && snapshot)
      await assertSourceManifest(root, snapshot, boundary, attempt);
  }
  const eventId = `application-stop-ready-${canonicalDigest({
    invocationId,
    attemptId,
    processName: input.processName,
    role: input.role,
  })}`;
  const event = ApplicationStopReadyEventSchema.parse({
    eventId,
    eventType: 'application.stop-ready/v1',
    occurredAt: new Date().toISOString(),
    observation: attempt.observation,
    invocationId,
    attemptId,
    sha,
    payload: evidence,
  });
  // A second report must be the same claim, never an overwrite of the first.
  return withKernelFileLock(
    path.join(root, 'state/runtime/application-stop-ready.lock'),
    async () => {
      const existing = await readObservationEventById(root, eventId);
      if (existing) {
        if (canonicalJson(existing.payload) !== canonicalJson(event.payload))
          throw new Error('application-stop-ready-conflicting-report');
        return existing;
      }
      const appended = await appendObservationEvent(root, event);
      const journal = path.join(root, 'state/runtime/observation');
      const idKey = sha256Hex(eventId);
      for (const file of [
        path.join(journal, 'entries', `${appended.cursor}.json`),
        path.join(journal, 'ids', `${idKey}.json`),
        path.join(journal, 'entries'),
        path.join(journal, 'ids'),
        journal,
      ]) {
        const handle = await open(file, 'r');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      return appended;
    },
  );
}
