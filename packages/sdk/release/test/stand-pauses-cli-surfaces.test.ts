import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  computeRunPlanDigest,
  RUN_PROGRESS_HISTORY_SCHEMA,
} from '../../src/run-progress-contract.ts';
import { writeRunProgressHistory } from '../../src/run-progress-files.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { runNodeMulticall } from '../src/node/commands/multicall-cli.ts';
import {
  appendPauseHistory,
  readPauseHistory,
} from '../src/node/memory/pause-history.ts';
import { PAUSE_CONTEXT_DIRECTORY } from '../src/node/memory/pause-records.ts';
import {
  pauseStandsForRun,
  recoverReleaseMemoryPause,
} from '../src/node/memory/stand-pause.ts';
import { runNodeStandPausesRead } from '../src/node/memory/stand-pauses-read-cli.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';
import {
  createIsolatedManagedNode,
  createUnmanagedNodeRoot,
  memorySystemd,
  POLICY,
} from './stand-pauses-cli-harness.ts';

describe('SIGKILL crash lifecycle and CLI surfaces', () => {
  test('reports orphaned holds distinctly from active holds after SIGKILL and records interrupted recovery in history', async () => {
    const node = await createIsolatedManagedNode();
    const readyFile = path.join(node.targetRoot, 'paused.ready');
    const standPauseUrl = new URL('../src/node/memory/stand-pause.ts', import.meta.url)
      .href;
    const childScript = `
      import { writeFile } from 'node:fs/promises';
      import { pauseStandsForRun } from ${JSON.stringify(standPauseUrl)};
      const running = new Set(['dev-frontend.service']);
      const held = ['dev-frontend.service', 'dev-backend.service'];
      await pauseStandsForRun({
        memory: ${JSON.stringify(POLICY)},
        systemd: {
          online: async (units) => units.filter((u) => running.has(u)),
          fallen: async () => [],
          held: async (units) => (units === undefined ? held : units.filter((u) => held.includes(u))),
          stop: async (units) => { for (const u of units) running.delete(u); },
          start: async (units) => { for (const u of units) running.add(u); },
          sliceServices: async () => [],
        },
        report: () => {},
        records: ${JSON.stringify(node.recordsDirectory)},
        runContext: {
          admissionId: '55555555-5555-4555-8555-555555555555',
          label: 'killed-gate',
          project: 'crash-demo',
          kind: 'gate',
        },
      });
      await writeFile(${JSON.stringify(readyFile)}, 'ready');
      setInterval(() => {}, 60_000);
    `;

    const child = spawnUnderTest([process.execPath, '-e', childScript], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const childPid = child.pid;
    try {
      await until(() => Bun.file(readyFile).exists(), 15_000, 'child wrote pause record');
      child.kill('SIGKILL');
      await child.exited;
    } finally {
      await stopProcessGroup(child);
    }

    /* Populate matching project/kind history so orphaned ETA === null is a true negative control. */
    await writeRunProgressHistory(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project: 'crash-demo',
        planDigest: computeRunPlanDigest('gate', [{ name: 'gate', wave: 1 }]),
        kind: 'gate',
        completedAt: '2026-12-03T04:00:00.000Z',
        totalDurationMs: 180_000,
        steps: [{ name: 'gate', wave: 1, durationMs: 180_000 }],
      },
      'private',
    );

    /* Before recovery: readNodeMemoryPauses and devkit stand-pauses report orphaned distinctly from active. */
    const orphanedSnapshot = await readNodeMemoryPauses({
      profileFile: node.profileFile,
    });
    expect(orphanedSnapshot.status).toBe('ok');
    if (orphanedSnapshot.status === 'ok') {
      expect(orphanedSnapshot.pauses).toMatchObject([
        {
          pid: childPid,
          stands: ['dev-frontend.service'],
          state: 'orphaned',
          admissionId: '55555555-5555-4555-8555-555555555555',
          label: 'killed-gate',
          project: 'crash-demo',
          kind: 'gate',
          reasons: { 'dev-frontend.service': 'dev server holds 3 GiB' },
          expectedDurationMs: null,
          expectedReturnAt: null,
        },
      ]);
    }

    const cliOut: string[] = [];
    const cliCode = await runDevkitCli({
      args: ['stand-pauses', 'dev-frontend.service'],
      stdout: (text) => cliOut.push(text),
      stderr: () => {},
      location: { targetRoot: node.targetRoot },
    });
    expect(cliCode).toBe(0);
    const rendered = cliOut.join('');
    expect(rendered).toContain('Orphaned holds (pausing process already exited');
    expect(rendered).not.toContain('Active holds:');
    expect(rendered).toContain('killed-gate');
    expect(rendered).toContain('crash-demo');
    expect(rendered).toContain('Recovery pending');
    expect(rendered).toContain('wait for the next admitted run to settle these stands');
    expect(rendered).not.toContain('bun run status');

    /* After recovery: stand is restarted, record + context removed, and history carries interrupted: true. */
    const recoverSystemd = memorySystemd([]);
    const recovered = await recoverReleaseMemoryPause({
      records: node.recordsDirectory,
      systemd: recoverSystemd.systemd,
      report: () => {},
    });
    expect(recovered).toEqual(['dev-frontend.service']);
    expect(recoverSystemd.calls).toEqual(['start:dev-frontend.service']);
    expect(
      (await readdir(node.recordsDirectory)).filter((entry) => entry.endsWith('.json')),
    ).toEqual([]);
    expect(
      await readdir(path.join(node.recordsDirectory, PAUSE_CONTEXT_DIRECTORY)),
    ).toEqual([]);
    expect(await readPauseHistory(node.recordsDirectory)).toMatchObject([
      {
        pid: childPid,
        admissionId: '55555555-5555-4555-8555-555555555555',
        label: 'killed-gate',
        project: 'crash-demo',
        kind: 'gate',
        interrupted: true,
        outcome: 'returned',
        detail: 'recovered-after-owner-exit',
        stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
      },
    ]);

    /* CLI shows history with [interrupted] tag after recovery. */
    const afterOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--hours', '12'],
        stdout: (text) => afterOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(afterOut.join('')).toContain('History (last 12h):');
    expect(afterOut.join('')).toContain('[interrupted]');
    expect(afterOut.join('')).toContain('killed-gate');
  });

  test('devkit stand-pauses supports stand filter, --hours, --json, and empty/unmanaged states', async () => {
    const node = await createIsolatedManagedNode();
    const fake = memorySystemd(['dev-frontend.service', 'dev-backend.service']);
    const session = await pauseStandsForRun({
      memory: POLICY,
      systemd: fake.systemd,
      report: () => {},
      records: node.recordsDirectory,
      runContext: {
        admissionId: '66666666-6666-4666-8666-666666666666',
        label: 'verify-run',
        project: 'shop-app',
        kind: 'verify',
      },
    });

    const jsonOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', 'dev-frontend.service', '--hours', '6', '--json'],
        stdout: (text) => jsonOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    const parsed = JSON.parse(jsonOut.join(''));
    expect(parsed.status).toBe('ok');
    expect(parsed.pauses).toHaveLength(1);
    expect(parsed.configuredStands).toEqual([
      { name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' },
    ]);

    const humanOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => humanOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(humanOut.join('')).toContain('Active holds:');
    expect(humanOut.join('')).toContain('Do not start manually while held');
    expect(humanOut.join('')).toContain('verify-run');

    await session.restore();

    /* Unmanaged isolated node answers cleanly with exit 0. */
    const unmanagedRoot = await createUnmanagedNodeRoot();
    const unmanagedOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => unmanagedOut.push(text),
        stderr: () => {},
        location: { targetRoot: unmanagedRoot },
      }),
    ).toBe(0);
    expect(unmanagedOut.join('')).toContain('unmanaged');
  });

  test('node-stand-pauses-read answers --help, rejects path/unknown flags, and fails closed on corrupt files', async () => {
    const out: string[] = [];
    const errors: string[] = [];
    expect(
      await runNodeMulticall({
        command: 'node-stand-pauses-read',
        args: ['--help'],
        write: (text) => out.push(text),
        writeError: (text) => errors.push(text),
      }),
    ).toBe(0);
    expect(out.join('')).toStartWith('usage: node-stand-pauses-read');

    for (const badArgs of [
      ['--records-directory', '/tmp'],
      ['--profile', '/etc/stitchdevkit/apps-profile.json'],
      ['--hours', '0'],
    ]) {
      errors.length = 0;
      expect(
        await runNodeMulticall({
          command: 'node-stand-pauses-read',
          args: badArgs,
          write: () => {},
          writeError: (text) => errors.push(text),
        }),
      ).toBe(2);
      expect(errors.join('')).toContain('node-stand-pauses-read:');
    }

    /* Corrupt history.jsonl fails closed with status: unavailable and exit 1. */
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    await writeFile(path.join(node.recordsDirectory, 'history.jsonl'), '{not-json\n');
    const badHistoryOut: string[] = [];
    expect(
      await runNodeStandPausesRead({
        args: ['--json'],
        profileFile: node.profileFile,
        write: (text) => badHistoryOut.push(text),
      }),
    ).toBe(1);
    expect(JSON.parse(badHistoryOut.join(''))).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });

    /* Corrupt release-memory.json fails closed with policy-unreadable and exit 1. */
    const badPolicyNode = await createIsolatedManagedNode();
    await writeFile(
      path.join(badPolicyNode.policyDirectory, 'release-memory.json'),
      JSON.stringify({ schema: 'release-memory/v1', pauseSystemd: [] }),
    );
    const badPolicyOut: string[] = [];
    expect(
      await runNodeStandPausesRead({
        args: ['--json'],
        profileFile: badPolicyNode.profileFile,
        write: (text) => badPolicyOut.push(text),
      }),
    ).toBe(1);
    expect(JSON.parse(badPolicyOut.join(''))).toMatchObject({
      status: 'unavailable',
      reason: 'policy-unreadable',
    });
  });

  test('devkit stand-pauses exits 2 on invalid flags and exits 1 on unavailable snapshots', async () => {
    const node = await createIsolatedManagedNode();
    for (const badArgs of [
      ['stand-pauses', '--hours', '0'],
      ['stand-pauses', '--hours', 'abc'],
      ['stand-pauses', '--unknown-flag'],
    ]) {
      const errOut: string[] = [];
      const code = await runDevkitCli({
        args: badArgs,
        stdout: () => {},
        stderr: (text) => errOut.push(text),
        location: { targetRoot: node.targetRoot },
      });
      expect(code).toBe(2);
      expect(errOut.join('').length).toBeGreaterThan(0);
    }

    await mkdir(node.recordsDirectory, { recursive: true });
    await writeFile(path.join(node.recordsDirectory, 'history.jsonl'), '{corrupt\n');

    const humanOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => humanOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(1);
    expect(humanOut.join('')).toContain('Stand pauses unavailable (record-invalid)');

    const jsonOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--json'],
        stdout: (text) => jsonOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(1);
    expect(JSON.parse(jsonOut.join(''))).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });
  });

  test('filters pause history by historyWindowMs and --hours', async () => {
    const node = await createIsolatedManagedNode();
    const nowMs = Date.now();
    const hourMs = 60 * 60 * 1_000;
    await appendPauseHistory(
      node.recordsDirectory,
      [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 40_001,
          admissionId: null,
          label: 'old-run',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
          pausedAt: new Date(nowMs - 10 * hourMs - 10_000).toISOString(),
          endedAt: new Date(nowMs - 10 * hourMs).toISOString(),
          interrupted: false,
          outcome: 'returned',
          detail: null,
        },
        {
          schema: 'release-memory-pause-history/v1',
          pid: 40_002,
          admissionId: null,
          label: 'recent-run',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
          pausedAt: new Date(nowMs - 2 * hourMs - 10_000).toISOString(),
          endedAt: new Date(nowMs - 2 * hourMs).toISOString(),
          interrupted: false,
          outcome: 'returned',
          detail: null,
        },
      ],
      { nowMs },
    );

    const shortWindow = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      historyWindowMs: 4 * hourMs,
      now: () => new Date(nowMs),
    });
    expect(shortWindow.status).toBe('ok');
    if (shortWindow.status === 'ok') {
      expect(shortWindow.history.map((entry) => entry.label)).toEqual(['recent-run']);
    }

    const cliShortOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--hours', '4', '--json'],
        stdout: (text) => cliShortOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(
      JSON.parse(cliShortOut.join('')).history.map(
        (entry: { label: string | null }) => entry.label,
      ),
    ).toEqual(['recent-run']);

    const cliLongOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--hours', '12', '--json'],
        stdout: (text) => cliLongOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(
      JSON.parse(cliLongOut.join('')).history.map(
        (entry: { label: string | null }) => entry.label,
      ),
    ).toEqual(['recent-run', 'old-run']);
  });
});
