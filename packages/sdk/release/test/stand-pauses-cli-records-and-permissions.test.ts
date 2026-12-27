import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import {
  PAUSE_CONTEXT_DIRECTORY,
  type ReleaseMemoryPause,
  readPauseContext,
  writePause,
  writePauseContext,
} from '../src/node/memory/pause-records.ts';
import { admitRun } from '../src/run/admission.ts';
import {
  NodeMemoryPauseSnapshotSchema,
  readNodeMemoryPauses,
} from '../src/run/node-memory-pauses.ts';
import { createIsolatedManagedNode, POLICY } from './stand-pauses-cli-harness.ts';

describe('stand pause records, permissions and compatibility', () => {
  test('non-root reader reads pause files and fails closed on unreadable history or pause record', async () => {
    const readerPath = path.resolve(
      import.meta.dir,
      '../src/node/memory/stand-pauses-read-cli.ts',
    );
    const standPausePath = path.resolve(
      import.meta.dir,
      '../src/node/memory/stand-pause.ts',
    );
    const probeSource = `
      import { chmod, mkdir, writeFile } from 'node:fs/promises';
      import os from 'node:os';
      import path from 'node:path';
      import { pauseStandsForRun, RELEASE_MEMORY_PAUSES } from ${JSON.stringify(standPausePath)};
      import { runNodeStandPausesRead } from ${JSON.stringify(readerPath)};

      const root = path.join(os.tmpdir(), 'stand-pauses-unpriv-case');
      const recordsDirectory = path.join(root, RELEASE_MEMORY_PAUSES);
      const policyDirectory = path.join(root, 'policy');
      await mkdir(policyDirectory, { recursive: true });
      await writeFile(
        path.join(policyDirectory, 'settings.json'),
        ${JSON.stringify(JSON.stringify({ 'pause-stands': Object.fromEntries(POLICY.pauseSystemd.map(({ unit, reason }) => [unit, reason])) }))},
      );
      const online = new Set(['dev-frontend.service']);
      const session = await pauseStandsForRun({
        memory: ${JSON.stringify(POLICY)},
        systemd: {
          online: async (names) => names.filter((n) => online.has(n)),
          fallen: async () => [],
          held: async () => ['dev-frontend.service', 'dev-backend.service'],
          stop: async (names) => { for (const n of names) online.delete(n); },
          start: async (names) => { for (const n of names) online.add(n); },
        },
        report: () => {},
        records: recordsDirectory,
        runContext: {
          admissionId: '77777777-7777-4777-8777-777777777777',
          label: 'unpriv-check',
          project: 'demo-app',
          kind: 'test',
        },
      });
      await session.restore();

      const runRead = async () => {
        let out = '';
        const code = await runNodeStandPausesRead({
          args: ['--json'],
          recordsDirectory,
          policyDirectory,
          write: (text) => { out += text; },
        });
        return { code, snapshot: JSON.parse(out) };
      };

      const readable = await runRead();
      const historyFile = path.join(recordsDirectory, 'history.jsonl');
      const pauseFile = path.join(recordsDirectory, \`\${process.pid}.json\`);
      let unreadableHistory;
      await chmod(historyFile, 0o000);
      try {
        unreadableHistory = await runRead();
      } finally {
        await chmod(historyFile, 0o640);
      }
      let unreadablePause;
      await chmod(pauseFile, 0o000);
      try {
        unreadablePause = await runRead();
      } finally {
        await chmod(pauseFile, 0o640);
      }
      console.log(JSON.stringify({ readable, unreadableHistory, unreadablePause }));
    `;

    const ProbeOutcomeSchema = z.strictObject({
      code: z.int(),
      snapshot: NodeMemoryPauseSnapshotSchema,
    });
    const ProbeResultSchema = z.strictObject({
      readable: ProbeOutcomeSchema,
      unreadableHistory: ProbeOutcomeSchema,
      unreadablePause: ProbeOutcomeSchema,
    });
    const result = ProbeResultSchema.parse(await runUnprivileged(probeSource));
    expect(result.readable.code).toBe(0);
    expect(result.readable.snapshot.status).toBe('ok');
    if (result.readable.snapshot.status === 'ok') {
      expect(result.readable.snapshot.pauses).toHaveLength(1);
      expect(result.readable.snapshot.history).toHaveLength(1);
    }
    expect(result.unreadableHistory.code).toBe(1);
    expect(result.unreadableHistory.snapshot).toMatchObject({
      status: 'unavailable',
      reason: 'records-unreadable',
    });
    expect(result.unreadablePause.code).toBe(1);
    expect(result.unreadablePause.snapshot).toMatchObject({
      status: 'unavailable',
      reason: 'records-unreadable',
    });
  });

  test('readNodeMemoryPauses skips a pause record that vanishes concurrently between readdir and read', async () => {
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const pausedAt = '2026-12-03T05:00:00.000Z';
    await writePause(path.join(node.recordsDirectory, '10001.json'), {
      schema: 'release-memory-pause/v1',
      pid: 10_001,
      process: own.instance,
      stands: ['dev-frontend.service'],
      standKinds: { 'dev-frontend.service': 'systemd' },
      pausedAt,
    });
    await writePause(path.join(node.recordsDirectory, '10002.json'), {
      schema: 'release-memory-pause/v1',
      pid: 10_002,
      process: own.instance,
      stands: ['dev-backend.service'],
      standKinds: { 'dev-backend.service': 'systemd' },
      pausedAt,
    });

    const snapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async (pid) => {
        if (pid === 10_001) {
          await rm(path.join(node.recordsDirectory, '10002.json'), { force: true });
        }
        return 'running';
      },
    });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.pauses).toHaveLength(1);
      expect(snapshot.pauses[0]?.pid).toBe(10_001);
      expect(snapshot.pauses[0]?.stands).toEqual(['dev-frontend.service']);
    }
  });

  test('0.298.x compatibility: reads pause without context sidecar using readNodeQueue holder and release-memory.json reasons', async () => {
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const admitted = await admitRun({
      stateRoot: node.stateRoot,
      concurrentRuns: 1,
      label: 'legacy-gate',
      project: 'legacy-app',
      kind: 'gate',
    });
    expect(admitted.status).toBe('admitted');
    if (admitted.status !== 'admitted') return;

    try {
      await writePause(path.join(node.recordsDirectory, `${process.pid}.json`), {
        schema: 'release-memory-pause/v1',
        pid: process.pid,
        process: own.instance,
        stands: ['dev-frontend.service'],
        standKinds: { 'dev-frontend.service': 'systemd' },
        pausedAt: '2026-12-03T05:00:00.000Z',
      });

      const snapshot = await readNodeMemoryPauses({
        profileFile: node.profileFile,
      });
      expect(snapshot.status).toBe('ok');
      if (snapshot.status === 'ok') {
        expect(snapshot.pauses).toHaveLength(1);
        expect(snapshot.pauses[0]).toMatchObject({
          pid: process.pid,
          state: 'active',
          admissionId: admitted.admissionId,
          label: 'legacy-gate',
          project: 'legacy-app',
          kind: 'gate',
          reasons: { 'dev-frontend.service': 'dev server holds 3 GiB' },
        });
      }
    } finally {
      await admitted.release();
    }
  });

  test('rejects stale recycled-PID context sidecars on pausedAt or startId mismatch and fails closed on corrupt context', async () => {
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const pauseA: ReleaseMemoryPause = {
      schema: 'release-memory-pause/v1',
      pid: process.pid,
      process: own.instance,
      stands: ['dev-frontend.service'],
      standKinds: { 'dev-frontend.service': 'systemd' },
      pausedAt: '2026-12-03T05:10:00.000Z',
    };
    await writePause(path.join(node.recordsDirectory, `${process.pid}.json`), pauseA);

    /* Case 1: pausedAt mismatch (stale sidecar from an earlier pause by same PID). */
    await writePauseContext(node.recordsDirectory, {
      schema: 'release-memory-pause-context/v1',
      pid: process.pid,
      process: own.instance,
      pausedAt: '2026-12-03T04:00:00.000Z',
      admissionId: '99999999-9999-4999-8999-999999999999',
      label: 'stale-paused-at-run',
      project: 'stale-project',
      kind: 'release',
      reasons: { 'dev-frontend.service': 'stale reason' },
    });
    expect(await readPauseContext(node.recordsDirectory, pauseA)).toBeNull();
    const mismatchPausedAt = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async () => 'running',
    });
    expect(mismatchPausedAt.status).toBe('ok');
    if (mismatchPausedAt.status === 'ok') {
      expect(mismatchPausedAt.pauses[0]?.label).toBeNull();
      expect(mismatchPausedAt.pauses[0]?.reasons).toEqual({
        'dev-frontend.service': 'dev server holds 3 GiB',
      });
    }

    /* Case 2: process.startId mismatch (stale sidecar from a recycled PID). */
    await writePauseContext(node.recordsDirectory, {
      schema: 'release-memory-pause-context/v1',
      pid: process.pid,
      process: {
        ...own.instance,
        startId: own.instance.startId === '1' ? '2' : '1',
      },
      pausedAt: pauseA.pausedAt,
      admissionId: '99999999-9999-4999-8999-999999999999',
      label: 'stale-recycled-pid-run',
      project: 'stale-project',
      kind: 'release',
      reasons: { 'dev-frontend.service': 'stale recycled reason' },
    });
    expect(await readPauseContext(node.recordsDirectory, pauseA)).toBeNull();
    const mismatchStartId = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async () => 'running',
    });
    expect(mismatchStartId.status).toBe('ok');
    if (mismatchStartId.status === 'ok') {
      expect(mismatchStartId.pauses[0]?.label).toBeNull();
      expect(mismatchStartId.pauses[0]?.reasons).toEqual({
        'dev-frontend.service': 'dev server holds 3 GiB',
      });
    }

    /* Case 3: corrupt context/<pid>.json fails closed with record-invalid. */
    await writeFile(
      path.join(node.recordsDirectory, PAUSE_CONTEXT_DIRECTORY, `${process.pid}.json`),
      '{corrupt-context',
    );
    const corruptContext = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async () => 'running',
    });
    expect(corruptContext).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });
  });
});
