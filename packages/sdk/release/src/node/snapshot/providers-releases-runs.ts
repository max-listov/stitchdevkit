import os from 'node:os';
import path from 'node:path';
import { actorAddress } from '../../../../src/actor.ts';
import { readNodeMemoryPauses } from '../../run/node-memory-pauses.ts';
import { readNodeQueue } from '../../run/node-queue.ts';
import type { RunRaise } from '../../run/run-raises.ts';
import { readReleaseMemory } from '../memory/stand-pause.ts';
import { declaredPausableStands } from '../policy/release-memory-contract.ts';
import { readNodeDatabases } from '../read/databases-read.ts';
import { readNodeTargets } from '../read/targets-read.ts';
import { readNodeRunPolicy } from '../run-policy.ts';
import type { SnapshotContext } from './providers-core.ts';
import { readRecentPublications } from './recent-publications.ts';
import { readDeploymentRetainedGenerations } from './retained-generations.ts';
import { readScopeCgroupUsage } from './scope-usage.ts';
import type {
  MemorySectionDataWriter,
  ReleasesSectionDataWriter,
  RunsSectionDataWriter,
} from './section-contracts.ts';

function mapRunKind(
  raw: string | null | undefined,
): RunsSectionDataWriter['active'][number]['kind'] {
  switch (raw) {
    case 'test':
    case 'build':
    case 'gate':
    case 'release':
      return raw;
    default:
      return 'other';
  }
}

export async function buildReleasesSection(
  context: SnapshotContext,
): Promise<ReleasesSectionDataWriter> {
  const [targets, publicationsRaw, databasesRaw] = await Promise.all([
    readNodeTargets(
      context.catalogFile,
      {},
      context.readObservationState
        ? { readObservationState: context.readObservationState }
        : {},
    ),
    // tolerates: a machine that never published has no journal; an unreadable one lists no publications and hides no deployment.
    readRecentPublications(context.publicationRoot).catch(() => null),
    // tolerates: optional database registry degrades to empty list without hiding desired deployments.
    readNodeDatabases(context.stateRoot).catch(() => null),
  ]);

  const deployments = await Promise.all(
    targets.deployments.map(async (deployment) => {
      const activeReleaseSha = deployment.releaseSha ?? null;
      const retained = await readDeploymentRetainedGenerations({
        runtimeRoot: deployment.runtimeRoot,
        activeReleaseSha,
      });
      return {
        identity: {
          schemaVersion: 1,
          projectId: deployment.identity.projectId,
          deploymentId: deployment.identity.deploymentId,
          environment: deployment.identity.environment,
        },
        repositoryId: deployment.repositoryId ?? null,
        runtimeRoot: deployment.runtimeRoot,
        activeReleaseSha,
        productRelease: null,
        registeredAt: deployment.registeredAt,
        targets: deployment.targets.map((target) => {
          const kind: ReleasesSectionDataWriter['deployments'][number]['targets'][number]['kind'] =
            target.kind === 'systemd' || target.kind === 'static' ? target.kind : 'other';
          const lifecycle: ReleasesSectionDataWriter['deployments'][number]['targets'][number]['lifecycle'] =
            target.kind === 'static'
              ? 'static'
              : target.lifecycle === 'scheduled'
                ? 'scheduled'
                : 'continuous';
          return {
            id: target.id,
            kind,
            unit: target.kind === 'systemd' ? target.unit : null,
            lifecycle,
          };
        }),
        retained,
      };
    }),
  );

  /*
   * The publications this machine made, from the journal `publication-observe` writes. They once
   * came from a registry nothing has written since 0.298.0, so a node showed what it held then. A
   * publication has no deployment: `deploymentId` and `environment` carry its package and its
   * registry, which `packageName` and `registry` name as what they are.
   */
  const publications: ReleasesSectionDataWriter['publications'] = (
    publicationsRaw ?? []
  ).map((run) => ({
    id: run.invocationId,
    status: run.state === 'verified' ? 'succeeded' : run.state,
    projectId: run.identity.projectId,
    deploymentId: run.identity.packageName,
    environment: run.identity.registry,
    releaseSha: run.sha,
    updatedAt: run.updatedAt,
    registry: run.identity.registry,
    packageName: run.identity.packageName,
    version: run.version,
    stage: run.stage,
  }));

  const databases: ReleasesSectionDataWriter['databases'] = databasesRaw
    ? databasesRaw.databases.map((db) => ({
        id: `${db.identity.projectId}/${db.identity.deploymentId}/${db.identity.environment}`,
        engine: 'postgres',
        status:
          db.state === 'issued'
            ? 'ok'
            : db.state === 'release-failed'
              ? 'degraded'
              : 'unknown',
        detail: db.detail ?? null,
      }))
    : [];

  return {
    deployments,
    observation: targets.observation
      ? {
          status: 'unavailable',
          reason: targets.observation.reason,
          detail: targets.observation.detail,
        }
      : { status: 'ok' },
    publications,
    databases,
  };
}

const raiseSummary = (raise: RunRaise | null) =>
  raise === null
    ? null
    : {
        reason: raise.reason,
        source: raise.source,
        by: actorAddress(raise.actor),
        until: raise.until,
      };

export async function buildRunsSection(
  context: SnapshotContext,
): Promise<
  | { status: 'ok'; data: RunsSectionDataWriter }
  | { status: 'not-applicable'; reason: 'not-declared' }
  | { status: 'unavailable'; reason: 'corrupt-state' | 'read-failed'; detail: string }
> {
  const runPolicy = await readNodeRunPolicy(context.profileFile);
  const queue = await readNodeQueue({
    ...(context.profileFile ? { profileFile: context.profileFile } : {}),
    now: context.now,
  });
  if (queue.status === 'unmanaged' && runPolicy === null) {
    return { status: 'not-applicable', reason: 'not-declared' };
  }
  if (queue.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: 'corrupt-state',
      detail: `${queue.reason}: ${queue.detail ?? 'run queue unavailable'}`,
    };
  }
  const active = await Promise.all(
    (queue.status === 'ok' ? queue.holders : []).map(async (holder) => ({
      id: holder.id,
      label: holder.label,
      kind: mapRunKind(holder.kind),
      requestedMemoryMb: holder.memoryMb ?? 0,
      pid: holder.pid,
      scopeUnit: holder.scope?.unit ?? null,
      startedAt: holder.admittedAt,
      usage: await readScopeCgroupUsage(holder.scope?.unit ?? null, {
        capture: context.capture,
      }),
      raised: raiseSummary(holder.raised),
      outOfTurn: holder.outOfTurn,
      shortPlace: holder.shortPlace,
      resourcePlace: holder.resourcePlace ?? false,
      usualMs: holder.usualMs,
    })),
  );
  const queued = (queue.status === 'ok' ? queue.waiters : []).map((waiter) => ({
    id: `${waiter.pid}:${waiter.waitingSince}`,
    label: waiter.label,
    kind: mapRunKind(waiter.kind),
    requestedMemoryMb: 0,
    enqueuedAt: waiter.waitingSince,
    waitId: waiter.waitId,
    runId: waiter.id,
    project: waiter.project,
    raised: raiseSummary(waiter.raised),
    short: waiter.short,
    resourcePlace: waiter.resourcePlace ?? false,
    whyLong: waiter.whyLong,
    usualMs: waiter.usualMs,
    expectedWaitMs: waiter.expectedWaitMs,
    earlierDevkit: waiter.earlierDevkit,
  }));
  return {
    status: 'ok',
    data: {
      limits: {
        maxConcurrentRuns:
          queue.status === 'ok'
            ? queue.concurrentRuns
            : (runPolicy?.policy.concurrentRuns ?? 1),
        maxMemoryMb: runPolicy?.policy.budget.memoryMb ?? 0,
      },
      active,
      queued,
    },
  };
}

export async function buildMemorySection(
  context: SnapshotContext,
): Promise<
  | { status: 'ok'; data: MemorySectionDataWriter }
  | { status: 'not-applicable'; reason: 'not-declared' }
  | { status: 'unavailable'; reason: 'corrupt-state' | 'read-failed'; detail: string }
> {
  const runPolicy = await readNodeRunPolicy(context.profileFile);
  const pauseSnapshot = await readNodeMemoryPauses({
    ...(context.profileFile ? { profileFile: context.profileFile } : {}),
    now: context.now,
  });
  if (runPolicy === null && pauseSnapshot.status === 'unmanaged') {
    return { status: 'not-applicable', reason: 'not-declared' };
  }
  if (pauseSnapshot.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: 'corrupt-state',
      detail: `${pauseSnapshot.reason}: ${pauseSnapshot.detail}`,
    };
  }
  const policyDir =
    runPolicy?.policyDirectory ??
    (context.profileFile ? path.dirname(context.profileFile) : undefined);
  const releaseMem = policyDir ? readReleaseMemory(policyDir) : null;
  const configuredPause = releaseMem
    ? declaredPausableStands(releaseMem).map((entry) => entry.name)
    : pauseSnapshot.status === 'ok'
      ? pauseSnapshot.configuredStands.map((entry) => entry.name)
      : [];
  const hostTotalMb = Math.round(os.totalmem() / 1_048_576);
  const memoryMb = runPolicy?.policy.budget.memoryMb ?? 0;
  const reservedMb =
    runPolicy !== null ? memoryMb * runPolicy.policy.concurrentRuns : null;
  const headroomMb = reservedMb !== null ? Math.max(0, hostTotalMb - reservedMb) : null;

  const pauses: MemorySectionDataWriter['pauses'] = [];
  const history: MemorySectionDataWriter['history'] = [];
  const drift: MemorySectionDataWriter['drift'] = [];

  if (pauseSnapshot.status === 'ok') {
    for (const entry of pauseSnapshot.pauses) {
      for (const unit of entry.stands) {
        pauses.push({
          unit,
          /* A pause names units; which stand a unit belongs to is the stands section's to say. */
          standId: null,
          roleId: null,
          reason: 'run-headroom',
          pausedAt: entry.pausedAt,
          resumedAt: entry.returnedAt,
          active: entry.state === 'active',
          runId: entry.admissionId,
          pid: entry.pid,
          label: entry.label,
          project: entry.project,
          kind: entry.kind,
          expectedReturnAt: entry.expectedReturnAt,
        });
        if (entry.state === 'orphaned') {
          drift.push({
            unit,
            expected: 'running',
            actual: 'orphaned-pause',
            detail: `pause owner pid ${entry.pid} is gone`,
          });
        }
      }
    }
    for (const item of pauseSnapshot.history) {
      for (const stand of item.stands) {
        history.push({
          unit: stand.name,
          action:
            item.outcome === 'returned' ||
            item.outcome === 'started-again' ||
            item.outcome === 'started-externally'
              ? 'resumed'
              : 'failed',
          at: item.endedAt,
          runId: item.admissionId ?? null,
          detail: item.detail,
        });
      }
    }
  }

  return {
    status: 'ok',
    data: {
      envelope: {
        concurrentRuns: runPolicy?.policy.concurrentRuns ?? 1,
        memoryMb,
        hostTotalMb,
        reservedMb,
        headroomMb,
      },
      pauses,
      history,
      configured: {
        pause: configuredPause,
        keep: [],
      },
      drift,
      pauseRuns: pauseSnapshot.status === 'ok' ? pauseSnapshot.history : [],
    },
  };
}
