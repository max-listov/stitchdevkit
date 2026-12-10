import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeQueue } from 'stitchdevkit/release/run-observation';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { WORK_ORIGIN_ENV, type WorkOwner } from 'stitchkit/service-host/work';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_RUN_ENVELOPE_FILE } from '../src/node/run-policy.ts';
import { admitRun } from '../src/run/admission.ts';
import { enterRunQueue, runQueueFile } from '../src/run/admission-queue.ts';
import { runAdmissionsFile } from '../src/run/admission-registry.ts';
import { resolveVerifiedRunLauncher } from '../src/run/launcher-origin.ts';
import { readRunLauncherRecord, readRunWaiterMeta } from '../src/run/run-place-record.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

const tempRoot = temporaryRoots();

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

describe('every run records its boundary-verified launcher', () => {
  test('accepts STITCHKIT_WORK_ORIGIN only when checkWorkMembership proves membership', async () => {
    const origin = JSON.stringify({
      v: 1,
      work: { launcher: 'stitchmux', id: 'session-abc123' },
      boundary: {
        kind: 'transient-scope',
        manager: 'system',
        unit: 'stitchmux-session-abc123.scope',
      },
    });
    const env = {
      [WORK_ORIGIN_ENV]: origin,
      STITCHMUX_ADDRESS: 'node-a:app-worker',
    };

    const proven = await resolveVerifiedRunLauncher({
      pid: 4242,
      env,
      project: 'app-alpha',
      checkMembership: async () => ({ state: 'member', via: 'cgroup' }),
    });
    expect(proven).toEqual({
      launcher: 'stitchmux',
      id: 'session-abc123',
      label: 'node-a:app-worker',
      project: 'app-alpha',
      agent: null,
      parent: null,
    });

    /* Negative control: variable claims a boundary the process is outside of. */
    const outside = await resolveVerifiedRunLauncher({
      pid: 4242,
      env,
      project: 'app-alpha',
      checkMembership: async () => ({
        state: 'outside',
        observed: { cgroup: '/dev.slice/stitchmux.service' },
      }),
    });
    expect(outside).toBeNull();

    /* Negative control: unavailable boundary probe never turns into a proven claim. */
    const unavailable = await resolveVerifiedRunLauncher({
      pid: 4242,
      env,
      project: 'app-alpha',
      checkMembership: async () => ({
        state: 'unavailable',
        reason: 'proc-unreadable',
        cause: new Error('EACCES'),
      }),
    });
    expect(unavailable).toBeNull();
  });

  test('accepts session multiplexer variables only inside a matching session scope', async () => {
    const provenCustom = await resolveVerifiedRunLauncher({
      env: { MUX_ALT_SESSION: 'agent-1', MUX_ALT_ADDRESS: 'node-a:agent-1' },
      project: 'app-alpha',
      readCgroup: () =>
        '/workload.slice/mux-alt-session-550e8400-e29b-41d4-a716-446655440000-17958.scope',
    });
    expect(provenCustom).toEqual({
      launcher: 'mux-alt',
      id: '550e8400-e29b-41d4-a716-446655440000-17958',
      label: 'node-a:agent-1',
      project: 'app-alpha',
      agent: null,
      parent: null,
    });

    const provenStitchMux = await resolveVerifiedRunLauncher({
      env: { STITCHMUX_SESSION: 'agent-2', STITCHMUX_ADDRESS: 'node-b:agent-2' },
      project: null,
      readCgroup: () => '/workload.slice/stitchmux-session-deadbeef-1.scope',
    });
    expect(provenStitchMux).toEqual({
      launcher: 'stitchmux',
      id: 'deadbeef-1',
      label: 'node-b:agent-2',
      project: null,
      agent: null,
      parent: null,
    });

    /* Negative control: shared service unit or login scope does not prove the session variable. */
    expect(
      await resolveVerifiedRunLauncher({
        env: { STITCHMUX_SESSION: 'agent-1', STITCHMUX_ADDRESS: 'node-a:agent-1' },
        readCgroup: () => '/workload.slice/stitchmux.service',
      }),
    ).toBeNull();
    expect(
      await resolveVerifiedRunLauncher({
        env: { STITCHMUX_SESSION: 'agent-1', STITCHMUX_ADDRESS: 'node-a:agent-1' },
        readCgroup: () => '/workload.slice/fleet-login-0-1234.scope',
      }),
    ).toBeNull();
    expect(
      await resolveVerifiedRunLauncher({
        env: { STITCHMUX_SESSION: 'agent-1' },
        readCgroup: () => null,
      }),
    ).toBeNull();
    /* Negative control: scope without a matching session variable produces no launcher claim. */
    expect(
      await resolveVerifiedRunLauncher({
        env: {},
        readCgroup: () => '/workload.slice/stitchmux-session-deadbeef-1.scope',
      }),
    ).toBeNull();
  });

  test('persists launchedBy in run-places sidecars (leaving run-admissions/v2 and run-queue/v1 0.290.1-compatible), exposes it in readNodeQueue and cleans up on exit', async () => {
    const stateRoot = await tempRoot('run-launcher-queue-');
    const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
    await writeFile(
      path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: {
          budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
          concurrentRuns: 1,
        },
      }),
    );
    const alive = new Set([process.pid, 9_101]);
    const probe = {
      probeOwner: probeWhere((pid) => alive.has(pid)),
      readProcessIdentity: identity,
    };
    const holderLauncher: WorkOwner = {
      launcher: 'stitchmux',
      id: '550e8400-e29b-41d4-a716-446655440000-1',
      label: 'node-a:app-alpha-session',
      project: 'app-alpha',
      agent: null,
      parent: null,
    };
    const waiterLauncher: WorkOwner = {
      launcher: 'stitchmux',
      id: 'abcdef01-2',
      label: 'node-a:app-beta-session',
      project: 'app-beta',
      agent: null,
      parent: null,
    };

    const held = await admitRun({
      stateRoot,
      concurrentRuns: 1,
      label: 'app-alpha-gate',
      place: {
        project: 'app-alpha',
        unit: 'devkit-run-0123456789ab.scope',
        manager: 'system',
      },
      launchedBy: holderLauncher,
      ...probe,
    });
    if (held.status !== 'admitted') throw new Error('expected admission');

    const queued = await enterRunQueue({
      stateRoot,
      label: 'app-beta-gate',
      waitSeconds: 600,
      pid: 9_101,
      project: 'app-beta',
      launchedBy: waiterLauncher,
      ...probe,
    });

    /* Shared registry and queue files omit launchedBy so 0.290.1 strict parsers keep working. */
    const rawAdmissions = JSON.parse(
      await readFile(runAdmissionsFile(stateRoot), 'utf8'),
    );
    const rawQueue = JSON.parse(await readFile(runQueueFile(stateRoot), 'utf8'));
    expect('launchedBy' in rawAdmissions.admissions[0]).toBe(false);
    expect('launchedBy' in rawQueue.waiters[0]).toBe(false);

    /* Sidecar files hold the verified launchers and readNodeQueue joins them. */
    expect(
      (await readRunLauncherRecord(stateRoot, held.admissionId))?.launchedBy,
    ).toEqual(holderLauncher);
    expect((await readRunWaiterMeta(stateRoot, queued.waitId))?.launchedBy).toEqual(
      waiterLauncher,
    );

    const snapshot = await readNodeQueue({ profileFile, ...probe });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.holders[0]?.launchedBy).toEqual(holderLauncher);
      expect(snapshot.waiters[0]?.launchedBy).toEqual(waiterLauncher);
    }

    await queued.leave();
    await held.release();
    expect(await readRunLauncherRecord(stateRoot, held.admissionId)).toBeNull();
    expect(await readRunWaiterMeta(stateRoot, queued.waitId)).toBeNull();
  });
});
