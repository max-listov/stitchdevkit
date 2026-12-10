import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeQueue } from 'stitchdevkit/release/run-observation';
import {
  observeProcessInstance,
  type ProcessInstance,
  ProcessInstanceSchema,
} from 'stitchkit/process';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { takeNodeRunPlace } from '../src/node/run-place-acquire.ts';
import {
  enterNodeRunQueue,
  NODE_RUN_ENVELOPE_FILE,
  nodeRunAdmission,
} from '../src/node/run-policy.ts';
import { admitRun, readRunAdmissions } from '../src/run/admission.ts';
import { enterRunQueue, runQueueFile } from '../src/run/admission-queue.ts';
import { runAdmissionsFile } from '../src/run/admission-registry.ts';
import { RunBudgetSchema, resolveRunEnvelope } from '../src/run/envelope.ts';
import { readRunPlaceRecord, readRunWaiterMeta } from '../src/run/run-place-record.ts';
import { RunScopeUnitSchema, RunWorkloadScopeSchema } from '../src/run/workload/scope.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

/** Exact 0.290.1 strict schema for `run-admissions/v2` (no `launchedBy`, only `devkit-workload-*` in `workload.unit`). */
const Prior0290AdmissionsSchema = z.strictObject({
  schema: z.literal('run-admissions/v2'),
  admissions: z.array(
    z.strictObject({
      admissionId: z.uuid(),
      pid: z.number().int().positive(),
      label: z.string().min(1),
      admittedAt: z.string().min(1),
      process: ProcessInstanceSchema,
      workload: z
        .strictObject({
          unit: z.string().regex(/^devkit-workload-[0-9a-f-]{36}\.scope$/),
          manager: z.enum(['user', 'system']),
          phase: z.enum(['pending', 'running', 'closing']),
          cgroup: z.string().optional(),
        })
        .optional(),
      budget: RunBudgetSchema.optional(),
    }),
  ),
});

/** Exact 0.290.1 strict schema for `run-queue/v1` (no `workload`, no `launchedBy`). */
const Prior0290QueueSchema = z.strictObject({
  schema: z.literal('run-queue/v1'),
  waiters: z.array(
    z.strictObject({
      waitId: z.uuid(),
      pid: z.number().int().positive(),
      label: z.string().min(1),
      waitingSince: z.string().min(1),
      waitSeconds: z.number().int().positive(),
      process: ProcessInstanceSchema,
      budget: RunBudgetSchema.optional(),
      project: z.string().min(1).nullable(),
      priority: z.number().int().min(0),
    }),
  ),
});

const tempRoot = temporaryRoots();

async function managedNode(): Promise<{ profileFile: string; stateRoot: string }> {
  const stateRoot = await tempRoot('declare-scope-state-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeFile(
    path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 512, cpuPercent: 100, scratchMb: 64 },
        concurrentRuns: 1,
      },
    }),
  );
  return { profileFile, stateRoot };
}

/** Check whether every PID's cgroup string belongs to the declared scope unit. */
function findProcessesOutsideScope(
  cgroupsByPid: ReadonlyMap<number, string>,
  expectedUnit: string,
): Array<{ pid: number; cgroup: string }> {
  const outside: Array<{ pid: number; cgroup: string }> = [];
  for (const [pid, cgroup] of cgroupsByPid) {
    if (!cgroup.split('/').includes(expectedUnit)) {
      outside.push({ pid, cgroup });
    }
  }
  return outside;
}

describe('every admitted run declares its exact scope unit while keeping 0.290.1 shared files readable', () => {
  test('RunScopeUnitSchema accepts both scope families while RunWorkloadScopeSchema keeps devkit-workload-* strict for 0.290.1 compatibility', () => {
    expect(RunScopeUnitSchema.safeParse('devkit-run-0123456789ab.scope').success).toBe(
      true,
    );
    expect(
      RunScopeUnitSchema.safeParse(
        'devkit-workload-00000000-0000-4000-8000-000000000001.scope',
      ).success,
    ).toBe(true);
    expect(RunScopeUnitSchema.safeParse('arbitrary.scope').success).toBe(false);

    expect(
      RunWorkloadScopeSchema.safeParse({
        unit: 'devkit-workload-00000000-0000-4000-8000-000000000001.scope',
        manager: 'system',
        phase: 'pending',
      }).success,
    ).toBe(true);
    expect(
      RunWorkloadScopeSchema.safeParse({
        unit: 'devkit-run-0123456789ab.scope',
        manager: 'system',
        phase: 'pending',
      }).success,
    ).toBe(false);
  });

  test('nodeRunAdmission keeps run-admissions/v2 0.290.1-compatible and records the exact scope unit in run-places/v1 and readNodeQueue', async () => {
    const { profileFile, stateRoot } = await managedNode();
    const resolved = await resolveRunEnvelope({
      policy: {
        budget: { memoryMb: 512, cpuPercent: 100, scratchMb: 64 },
        concurrentRuns: 1,
      },
      probe: { scopeLimits: async () => true },
      machineCpuCount: 8,
      unit: 'devkit-run-abcdef012345.scope',
    });
    expect(resolved.status).toBe('bounded');
    if (resolved.status !== 'bounded') return;

    const admitted = await nodeRunAdmission({
      label: 'project-gate',
      project: 'sample-app',
      profileFile,
      envelope: resolved,
    });
    expect(admitted?.status).toBe('admitted');
    if (admitted?.status !== 'admitted') return;

    try {
      /* Raw run-admissions/v2 JSON stays strictly valid under 0.290.1 readers sharing the node. */
      const rawAdmissions = JSON.parse(
        await readFile(runAdmissionsFile(stateRoot), 'utf8'),
      );
      expect(Prior0290AdmissionsSchema.safeParse(rawAdmissions).success).toBe(true);
      expect(rawAdmissions.admissions).toHaveLength(1);
      expect('workload' in rawAdmissions.admissions[0]).toBe(false);

      /* Sidecar run-places/<id>.json and readNodeQueue() agree on that exact resolved scope unit. */
      const place = await readRunPlaceRecord(stateRoot, admitted.admissionId);
      expect(place?.unit).toBe('devkit-run-abcdef012345.scope');
      expect(place?.project).toBe('sample-app');

      const queue = await readNodeQueue({ profileFile });
      expect(queue.status).toBe('ok');
      if (queue.status !== 'ok') return;
      expect(queue.holders[0]?.scope).toEqual({
        unit: 'devkit-run-abcdef012345.scope',
        manager: resolved.manager,
      });

      /* Disk/cache leases still require a managed devkit-workload-* scope. */
      await expect(
        admitRun({
          stateRoot,
          concurrentRuns: 2,
          label: 'bad-disk-lease',
          disk: { scratchRoot: stateRoot, bytes: 1024, reserveBytes: 0 },
        }),
      ).rejects.toThrow('run-admission-resource-scope-required');
    } finally {
      await admitted.release();
    }

    expect((await readRunAdmissions(stateRoot)).admissions).toEqual([]);
  });

  test('waiters declare their planned scope once known and omit the field before it is known', async () => {
    const { profileFile, stateRoot } = await managedNode();
    const plannedUnit = 'devkit-run-123456abcdef.scope';
    const seenAskUnits: Array<string | undefined> = [];
    const seenQueueScopes: Array<
      { unit: string; manager: 'user' | 'system' } | undefined
    > = [];

    let attempt = 0;
    const place = await takeNodeRunPlace({
      label: 'queued-gate',
      project: 'sample-app',
      wait: {
        seconds: 60,
        now: () => attempt * 5_000,
        pause: async () => {},
      },
      report: () => {},
      ask: async (askInput) => {
        seenAskUnits.push(askInput.unit);
        attempt += 1;
        if (attempt === 1) {
          askInput.onScope?.({ unit: plannedUnit, manager: 'system' });
          return { status: 'busy', message: 'busy' };
        }
        return {
          status: 'granted',
          held: {
            unit: askInput.unit ?? 'devkit-run-000000000000.scope',
            manager: 'system',
            scratchBytes: 64 * 1024 * 1024,
            cpuPercent: 100,
          },
          wrapper: ['systemd-run', '--scope', `--unit=${askInput.unit}`],
          memoryMb: 512,
          release: async () => {},
        };
      },
      queue: async (queueInput) => {
        seenQueueScopes.push(queueInput.workload);
        return enterNodeRunQueue({ ...queueInput, profileFile });
      },
    });
    expect(place.status).toBe('granted');
    if (place.status === 'granted') {
      expect(place.held?.unit).toBe(plannedUnit);
      await place.release();
    }
    expect(seenAskUnits).toEqual([undefined, plannedUnit]);
    expect(seenQueueScopes).toEqual([{ unit: plannedUnit, manager: 'system' }]);

    /* Direct queue entries: run-queue/v1 stays 0.290.1-strict while sidecars carry planned scopes. */
    const unknownWaiter = await enterRunQueue({
      stateRoot,
      label: 'unknown-scope-waiter',
      waitSeconds: 60,
      project: 'sample-app',
    });
    const knownWaiter = await enterRunQueue({
      stateRoot,
      label: 'known-scope-waiter',
      waitSeconds: 60,
      project: 'sample-app',
      workload: { unit: plannedUnit, manager: 'system' },
    });
    try {
      const rawQueue = JSON.parse(await readFile(runQueueFile(stateRoot), 'utf8'));
      expect(Prior0290QueueSchema.safeParse(rawQueue).success).toBe(true);
      expect(await readRunWaiterMeta(stateRoot, unknownWaiter.waitId)).toBeNull();
      expect(await readRunWaiterMeta(stateRoot, knownWaiter.waitId)).toEqual({
        schema: 'run-waiter-meta/v1',
        waitId: knownWaiter.waitId,
        scope: { unit: plannedUnit, manager: 'system' },
      });

      const snapshot = await readNodeQueue({ profileFile });
      expect(snapshot.status).toBe('ok');
      if (snapshot.status !== 'ok') return;
      expect(
        snapshot.waiters.find((w) => w.label === 'unknown-scope-waiter')?.scope,
      ).toBeNull();
      expect(
        snapshot.waiters.find((w) => w.label === 'known-scope-waiter')?.scope,
      ).toEqual({ unit: plannedUnit, manager: 'system' });
    } finally {
      await unknownWaiter.leave();
      await knownWaiter.leave();
    }
    expect(await readRunWaiterMeta(stateRoot, knownWaiter.waitId)).toBeNull();
  });

  test('scope containment check passes when every process is in the declared scope and catches an escaped process', () => {
    const unit = 'devkit-run-0123456789ab.scope';
    const contained = new Map<number, string>([
      [1001, `0::/dev.slice/dev-workload.slice/${unit}`],
      [1002, `0::/dev.slice/dev-workload.slice/${unit}`],
    ]);
    expect(findProcessesOutsideScope(contained, unit)).toEqual([]);

    /* Negative control: a child process spawned outside the declared scope is caught. */
    const escaped = new Map<number, string>([
      [1001, `0::/dev.slice/dev-workload.slice/${unit}`],
      [1003, '0::/dev.slice/dev-workload.slice/session.service'],
    ]);
    expect(findProcessesOutsideScope(escaped, unit)).toEqual([
      { pid: 1003, cgroup: '0::/dev.slice/dev-workload.slice/session.service' },
    ]);
  });

  test('admitRun stops an orphaned run-places scope when its owner PID died and stays fail-closed if stopping fails', async () => {
    const stateRoot = await tempRoot('orphan-scope-reclaim-');
    const orphanUnit = 'devkit-run-725948ee5147.scope';
    const own = await observeProcessInstance(process.pid);
    if (own.state !== 'observed') throw new Error('process identity unavailable');
    const identity = async (pid: number): Promise<ProcessInstance> => ({
      ...own.instance,
      startId: String(pid),
    });

    /* Positive control: dead owner PID + live orphan scope is stopped and reclaimed. */
    const alive = new Set([process.pid, 9_101]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    const dead = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'killed-gates',
      pid: 9_101,
      place: { project: 'sample-app', unit: orphanUnit, manager: 'system' },
      ...probe,
    });
    expect(dead.status).toBe('admitted');
    if (dead.status !== 'admitted') return;
    alive.delete(9_101);

    const stoppedScopes: Array<{ unit: string; manager: 'user' | 'system' }> = [];
    const next = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'next-consumer-run',
      liveScopes: [orphanUnit],
      stopRunPlaceScope: async (scope) => {
        stoppedScopes.push(scope);
        return { status: 'stopped', unit: scope.unit };
      },
      ...probe,
    });
    expect(stoppedScopes).toEqual([{ unit: orphanUnit, manager: 'system' }]);
    expect(next.status).toBe('admitted');
    expect(await readRunPlaceRecord(stateRoot, dead.admissionId)).toBeNull();
    if (next.status === 'admitted') await next.release();

    /* Negative control: if stopping the orphan scope fails (`unstoppable`), admission refuses fail-closed. */
    const orphanUnit2 = 'devkit-run-abcdef654321.scope';
    alive.add(9_102);
    const dead2 = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'killed-gates-2',
      pid: 9_102,
      place: { project: 'sample-app', unit: orphanUnit2, manager: 'system' },
      ...probe,
    });
    expect(dead2.status).toBe('admitted');
    alive.delete(9_102);

    const refused = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'blocked-consumer-run',
      liveScopes: [orphanUnit2],
      stopRunPlaceScope: async (scope) => ({
        status: 'unstoppable',
        unit: scope.unit,
        detail: 'Access denied',
      }),
      ...probe,
    });
    expect(refused.status).toBe('refused');
    if (refused.status === 'refused') {
      expect(refused.reason).toBe('run-admission-full');
      expect(refused.detail).toContain(orphanUnit2);
    }
  });
});
