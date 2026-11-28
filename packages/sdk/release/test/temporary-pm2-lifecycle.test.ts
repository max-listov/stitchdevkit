import { expect, test } from 'bun:test';
import {
  createPm2TargetBindingHandoff,
  type Pm2TrafficGeneration,
} from '../src/adapters/pm2-handoff.ts';
import { createPm2TemporaryProcessTracker } from '../src/adapters/pm2-handoff-temporary.ts';
import type { Pm2TemporaryProcessEvidence } from '../src/process/pm2-temporary-process-contract.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../src/process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { temporaryContext, temporaryRow } from './fixtures/temporary-pm2.ts';

function fixture() {
  const { process, activation } = temporaryContext();
  let rows: ReturnType<typeof temporaryRow>[] = [];
  let stdout: string | undefined;
  const checkpoints: Pm2TemporaryProcessEvidence[] = [];
  const tracker = createPm2TemporaryProcessTracker({
    process,
    activation,
    context: () => undefined,
    capabilities: {
      declarations: () => [{ logicalProcess: 'service', processName: 'overlap-west' }],
      readInventory: async () => stdout ?? JSON.stringify(rows),
    },
    checkpoint: async () => {
      checkpoints.push(tracker.evidence());
    },
  });
  return {
    tracker,
    checkpoints,
    setRows: (next: typeof rows) => {
      rows = next;
    },
    setStdout: (next: string) => {
      stdout = next;
    },
  };
}

test('exact registration is checkpointed before cleanup and retired only after fresh absence', async () => {
  const f = fixture();
  await f.tracker.observe('before-start');
  expect(f.checkpoints[0]?.entries[0]?.state).toBe('planned');
  f.setRows([temporaryRow()]);
  await f.tracker.observe('active');
  expect(f.checkpoints.at(-1)?.entries[0]).toMatchObject({
    processName: 'overlap-west',
    registration: { pmId: 3, createdAt: 1000 },
    state: 'active',
  });
  await f.tracker.observe('before-cleanup');
  expect(f.checkpoints.at(-1)?.entries[0]?.cleanupStartedAt).toBeString();
  f.setRows([]);
  await f.tracker.observe('retired');
  expect(f.tracker.evidence().entries[0]).toMatchObject({
    state: 'retired',
    registration: { pmId: 3, createdAt: 1000 },
    absentAt: expect.any(String),
  });
});

test('a successful cleanup callback cannot hide a registration still present', async () => {
  const f = fixture();
  await f.tracker.observe('before-start');
  f.setRows([temporaryRow()]);
  await f.tracker.observe('active');
  await f.tracker.observe('before-cleanup');
  await expect(f.tracker.observe('retired')).rejects.toThrow('cleanup-readback');
  expect(f.tracker.evidence().entries[0]?.state).toBe('unavailable');
});

test('same name and PM2 id with a different registration creation is a conflict', async () => {
  const f = fixture();
  await f.tracker.observe('before-start');
  f.setRows([temporaryRow()]);
  await f.tracker.observe('active');
  f.setRows([temporaryRow(3, 2000)]);
  await expect(f.tracker.observe('before-cleanup')).rejects.toThrow(
    'registration-conflict',
  );
  expect(f.tracker.evidence().entries[0]?.registration?.createdAt).toBe(1000);
});

test('existing registration, malformed read, wrong binding and duplicate registration fail closed', async () => {
  const present = fixture();
  present.setRows([temporaryRow()]);
  await expect(present.tracker.observe('before-start')).rejects.toThrow(
    'already-present',
  );
  const malformed = fixture();
  malformed.setStdout('[broken');
  await expect(malformed.tracker.observe('before-start')).rejects.toThrow(
    'pm2-jlist-unparseable',
  );
  expect(malformed.tracker.evidence().entries[0]?.state).toBe('unavailable');
  const wrong = fixture();
  const row = temporaryRow();
  row.pm2_env.DEVKIT_RELEASE_SHA = 'a'.repeat(40);
  wrong.setRows([row]);
  await expect(wrong.tracker.observe('active')).rejects.toThrow('registration-conflict');
  const duplicate = fixture();
  duplicate.setRows([temporaryRow(), temporaryRow(4)]);
  await expect(duplicate.tracker.observe('active')).rejects.toThrow(
    'registration-conflict',
  );
});

test('partial start keeps the unobserved declaration unknown during recovery', async () => {
  const f = fixture();
  await f.tracker.observe('before-start');
  await expect(f.tracker.observe('active')).rejects.toThrow('registration-unavailable');
  await f.tracker.observe('before-cleanup');
  await f.tracker.observe('retired');
  expect(f.tracker.evidence().entries[0]).toMatchObject({
    state: 'unavailable',
    registration: null,
    absentAt: null,
  });
});

test('permanent and skipped process declarations are refused before mutation', () => {
  const f = temporaryContext();
  expect(() =>
    createPm2TemporaryProcessTracker({
      ...f,
      context: () => undefined,
      checkpoint: async () => {},
      capabilities: {
        declarations: () => [{ logicalProcess: 'service', processName: 'service' }],
        readInventory: async () => '[]',
      },
    }),
  ).toThrow('declarations-differ');
  f.activation.actions.service = 'skip';
  expect(() =>
    createPm2TemporaryProcessTracker({
      ...f,
      context: () => undefined,
      checkpoint: async () => {},
      capabilities: {
        declarations: () => [{ logicalProcess: 'service', processName: 'overlap-west' }],
        readInventory: async () => '[]',
      },
    }),
  ).toThrow('declarations-differ');
});

test('the handoff carries durable registrations through success and partial-start recovery', async () => {
  for (const mode of ['success', 'partial', 'unread']) {
    const partial = mode === 'partial';
    const unread = mode === 'unread';
    const f = temporaryContext();
    const previous: ReleaseProcessSnapshot = {
      pid: 1,
      restartCount: 0,
      startedAt: 1,
      status: 'online',
      cwd: '/srv/previous',
      executable: '/srv/previous/service.js',
      releaseSha: 'a'.repeat(40),
      releaseRoot: '/srv/previous',
      definitionCanonical: true,
    };
    f.activation.before = { service: previous };
    const target: ReleaseProcessSnapshot = {
      ...previous,
      pid: 2,
      cwd: f.process.releaseRoot,
      executable: `${f.process.releaseRoot}/service.js`,
      releaseSha: f.process.sha,
      releaseRoot: f.process.releaseRoot,
    };
    let rows: ReturnType<typeof temporaryRow>[] = [];
    let route: Pm2TrafficGeneration = 'previous';
    const checkpoints: ProcessActivationResult[] = [];
    f.activation.checkpoint = async (result) => {
      checkpoints.push(result);
    };
    const handoff = createPm2TargetBindingHandoff({
      temporaryProcesses: {
        declarations: () => [{ logicalProcess: 'service', processName: 'overlap-west' }],
        readInventory: async () => {
          if (unread && route === 'final') throw new Error('inventory-read-timed-out');
          return JSON.stringify(rows);
        },
      },
      startCandidate: async () => {
        expect(checkpoints.at(-1)?.temporaryProcesses?.entries[0]?.state).toBe('planned');
        rows = [temporaryRow()];
        if (partial) throw new Error('partial-start-canary');
      },
      inspectCandidate: async () => ({ service: target }),
      assertCandidateReady: async () => {},
      switchTrafficToCandidate: async () => {
        route = 'candidate';
      },
      observeTraffic: async () => route,
      assertServing: async () => {},
      stopPrevious: async () => {},
      restorePrevious: async () => {},
      inspectPrevious: async () => f.activation.before,
      assertPreviousReady: async () => {},
      startFinal: async () => {},
      inspectFinal: async () => ({ service: target }),
      assertFinalReady: async () => {},
      switchTrafficToFinal: async () => {
        route = 'final';
      },
      restoreTraffic: async () => {
        route = 'previous';
      },
      cleanupCandidate: async () => {
        if (!unread)
          expect(
            checkpoints.at(-1)?.temporaryProcesses?.entries[0]?.cleanupStartedAt,
          ).toBeString();
        rows = [];
      },
      cleanupFinal: async () => {},
    });
    if (unread) {
      /* A verified final stays; the failed reading is evidence, and the cleanup still ran. */
      const result = await handoff(f.process, f.activation);
      expect(result.servingGeneration).toBe('target');
      expect(String(route)).toBe('final');
      expect(rows).toEqual([]);
      expect(result.temporaryProcesses?.entries[0]?.state).toBe('unavailable');
      continue;
    }
    if (!partial) {
      const result = await handoff(f.process, f.activation);
      expect(result.temporaryProcesses?.entries[0]?.state).toBe('retired');
    } else {
      let failure: unknown;
      try {
        await handoff(f.process, f.activation);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(ProcessActivationFailure);
      if (!(failure instanceof ProcessActivationFailure))
        throw new Error('expected partial-start failure');
      expect(failure.result.servingGeneration).toBe('previous');
      expect(failure.result.temporaryProcesses?.entries[0]).toMatchObject({
        state: 'retired',
        registration: { pmId: 3 },
      });
    }
    expect(checkpoints.at(-1)?.temporaryProcesses?.entries[0]?.state).toBe('retired');
  }
});
