import { describe, expect, test } from 'bun:test';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { appendPauseHistory } from '../src/node/memory/pause-history.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';
import { emptyNodeRuntimes } from './fixtures/empty-node-runtimes.ts';
import { undeclaredTrafficSwitch } from './fixtures/undeclared-traffic-switch.ts';
import { createIsolatedManagedNode } from './stand-pauses-cli-harness.ts';

describe('stand pause doctor signals', () => {
  test('devkit stand-pauses and apps doctor signal unrecovered left-down and orphaned stands, and clear once returned', async () => {
    const node = await createIsolatedManagedNode();
    const nowMs = Date.now();
    const minuteMs = 60_000;
    const nowIso = new Date(nowMs).toISOString();
    const pausedAt = new Date(nowMs - 10 * minuteMs).toISOString();
    const leftDownEndedAt = new Date(nowMs - 5 * minuteMs).toISOString();
    const removedAppEndedAt = new Date(nowMs - 4 * minuteMs).toISOString();
    const returnedEndedAt = new Date(nowMs - 2 * minuteMs).toISOString();
    const activePausedAt = new Date(nowMs - minuteMs).toISOString();
    await appendPauseHistory(
      node.recordsDirectory,
      [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 50_001,
          admissionId: null,
          label: 'broken-restore',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
          pausedAt,
          endedAt: leftDownEndedAt,
          interrupted: true,
          outcome: 'left-down',
          detail: 'restore-start-failed: systemctl unavailable',
        },
        {
          schema: 'release-memory-pause-history/v1',
          pid: 50_002,
          admissionId: null,
          label: 'removed-app',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-backend.service', reason: 'dev API holds 1 GiB' }],
          pausedAt,
          endedAt: removedAppEndedAt,
          interrupted: false,
          outcome: 'left-down',
          detail: 'left-systemd',
        },
      ],
      { nowMs },
    );

    const outUnrecovered: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => outUnrecovered.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    const renderedUnrecovered = outUnrecovered.join('');
    expect(renderedUnrecovered).toContain('Unrecovered stands');
    expect(renderedUnrecovered).toContain('dev-frontend.service');
    expect(renderedUnrecovered).toContain('restore-start-failed: systemctl unavailable');

    const fakeOperator: Parameters<typeof hostAppsDoctor>[0] = {
      snapshot: async () =>
        HostAppsSnapshotSchema.parse({
          schema: 'host-apps-snapshot/v4',
          outcome: 'ok',
          capturedAt: nowIso,
          catalogRevision: 1,
          revisionSha256: 'a'.repeat(64),
          rows: [],
          errors: [],
        }),
      eventEvidence: async () => ({ status: 'ok', events: [] }),
      pendingRestartIntents: async () => [],
      releasesOfAnotherIdentity: async () => [],
    };
    const doctorOptions = {
      gitVersion: async () => 'git version 2.43.0',
      resolveOutsideQueue: async () => ({ status: 'no-queue' as const }),
      inspectTrafficSwitch: undeclaredTrafficSwitch,
      inspectNodeRuntimes: emptyNodeRuntimes,
    };

    const degradedByLeftDown = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: () =>
        readNodeMemoryPauses({
          recordsDirectory: node.recordsDirectory,
          policyDirectory: node.policyDirectory,
          now: () => new Date(nowMs),
        }),
    });
    expect(degradedByLeftDown.status).toBe('degraded');
    expect(degradedByLeftDown.standPauses).toMatchObject({
      status: 'ok',
      orphanedStands: [],
      unrecoveredStands: [
        {
          name: 'dev-frontend.service',
          endedAt: leftDownEndedAt,
          detail: 'restore-start-failed: systemctl unavailable',
        },
      ],
    });

    /* Negative control: once a later returned event arrives for dev-frontend.service, doctor returns to ok. */
    await appendPauseHistory(
      node.recordsDirectory,
      [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 50_001,
          admissionId: null,
          label: 'broken-restore',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
          pausedAt,
          endedAt: returnedEndedAt,
          interrupted: true,
          outcome: 'returned',
          detail: 'recovered-after-owner-exit',
        },
      ],
      { nowMs },
    );
    const recoveredDoctor = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: () =>
        readNodeMemoryPauses({
          recordsDirectory: node.recordsDirectory,
          policyDirectory: node.policyDirectory,
          now: () => new Date(nowMs),
        }),
    });
    expect(recoveredDoctor.status).toBe('ok');
    expect(recoveredDoctor.standPauses).toMatchObject({
      status: 'ok',
      orphanedStands: [],
      unrecoveredStands: [],
    });

    /* Orphaned hold degrades doctor, whereas active hold stays ok. */
    const degradedByOrphan = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: async () => ({
        status: 'ok',
        observedAt: nowIso,
        configuredStands: [],
        history: [],
        pauses: [
          {
            pid: 99_999,
            stands: ['dev-frontend.service'],
            pausedAt,
            returnedAt: null,
            state: 'orphaned',
            admissionId: null,
            label: 'dead-run',
            project: 'demo-app',
            kind: 'gate',
            reasons: {},
            expectedDurationMs: null,
            expectedReturnAt: null,
          },
        ],
      }),
    });
    expect(degradedByOrphan.status).toBe('degraded');
    expect(degradedByOrphan.standPauses).toMatchObject({
      status: 'ok',
      orphanedStands: ['dev-frontend.service'],
    });

    const healthyWithActive = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: async () => ({
        status: 'ok',
        observedAt: nowIso,
        configuredStands: [],
        history: [],
        pauses: [
          {
            pid: process.pid,
            stands: ['dev-frontend.service'],
            pausedAt: activePausedAt,
            returnedAt: null,
            state: 'active',
            admissionId: null,
            label: 'live-run',
            project: 'demo-app',
            kind: 'gate',
            reasons: {},
            expectedDurationMs: null,
            expectedReturnAt: null,
          },
        ],
      }),
    });
    expect(healthyWithActive.status).toBe('ok');
    expect(healthyWithActive.standPauses).toMatchObject({
      status: 'ok',
      activeStands: ['dev-frontend.service'],
      orphanedStands: [],
    });
  });
});
