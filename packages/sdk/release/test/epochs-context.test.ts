import { describe, expect, test } from 'bun:test';
import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ExtraLogDeclaration } from '../src/epochs/declaration-contract.ts';
import { runEpochProbe } from '../src/epochs/probe.ts';
import { identity } from './epochs-host-fixture.ts';
import {
  callNodeEpoch,
  inProcessTransport,
  stagedNodeEnvironment,
} from './epochs-node-fixture.ts';
import { runEpoch, stageFixtureEpoch } from './epochs-project-fixture.ts';

async function stage(options: Parameters<typeof stageFixtureEpoch>[0] = {}) {
  const staged = await stageFixtureEpoch(options);
  return staged;
}

const NOW = new Date('2026-10-05T04:28:36Z');

describe('epoch context', () => {
  test('is the window from the last slice with new signatures flagged and no raw line in it', async () => {
    const { node, project, environment } = await stage();
    await appendFile(
      node.file('api-out.log'),
      [
        '2026-09-25T10:00:00.000Z: Error: cache cold start',
        '2026-10-04T10:00:00.000Z: Error: cache cold start',
        '2026-10-04T10:00:01.000Z: Error: payment failed for order 123456',
        '2026-10-04T10:00:02.000Z: Error: payment failed for order 987654',
        '',
      ].join('\n'),
    );
    const run = await runEpoch({ project, environment, args: ['context'], now: NOW });
    expect(run.exitCode).toBe(0);
    expect(run.operations).toEqual(['baseline-read', 'subject', 'window']);
    expect(run.stdout).toContain('# Epoch context: production/2026-09-24');
    expect(run.stdout).toContain('window 2026-09-29T06:10:00.000Z');
    expect(run.stdout).toMatch(
      /\| NEW \| error \| 2 \| 2 \|.*payment failed for order <n>/,
    );
    expect(run.stdout).toMatch(/\|\s+\| error \| 1 \| 2 \|.*cache cold start/);
    expect(run.stdout).not.toContain('123456');
    expect(run.stdout).not.toContain('987654');

    const json = await runEpoch({
      project,
      environment,
      args: ['context', '--json'],
      now: NOW,
    });
    const context = JSON.parse(json.stdout);
    expect(context.schema).toBe('epoch-context/v1');
    const rows = context.sources.flatMap(
      (source: { signatures: { isNew: boolean; signature: string }[] }) =>
        source.signatures,
    );
    expect(rows.filter((row: { isNew: boolean }) => row.isNew)).toHaveLength(1);
  });

  test('names the sources and files the node could not read instead of leaving them out', async () => {
    const { node, project, environment } = await stage();
    const run = await runEpoch({
      project,
      environment,
      args: ['context'],
      now: NOW,
      epochs: {
        extraLogs: [
          ...node.extraLogs,
          { id: 'vanished', kind: 'app', path: node.file('vanished.log') },
        ],
      },
    });
    expect(run.stdout).toContain('## Not read');
    expect(run.stdout).toContain('vanished: file-absent');
    expect(run.stdout).toContain("The node's journal begins with no record");
  });

  test('a declared source with no readable file is an unavailable source, so days clean is unknown and status says why', async () => {
    const { node, project, environment } = await stage();
    const vanished: ExtraLogDeclaration = {
      id: 'vanished',
      kind: 'app',
      path: node.file('vanished.log'),
    };
    const epochs = { extraLogs: [...node.extraLogs, vanished] };
    const json = JSON.parse(
      (
        await runEpoch({
          project,
          environment,
          args: ['context', '--json'],
          now: NOW,
          epochs,
        })
      ).stdout,
    );
    expect(
      json.sources.find((source: { id: string }) => source.id === 'vanished'),
    ).toMatchObject({
      status: 'unavailable',
      daysClean: null,
    });
    expect(json.daysClean).toBeNull();
    const status = await runEpoch({
      project,
      environment,
      args: ['status'],
      now: NOW,
      epochs,
    });
    expect(status.stdout).toMatch(
      /days clean unknown \(not read in full: .*vanished unavailable/,
    );
    expect(status.stdout).toContain('not read: vanished: file-absent');
  });

  test('lists the releases of the window, and names the reason when the node journal cannot be read', async () => {
    const { node, project } = await stage();
    const listed = await runEpoch({
      project,
      environment: stagedNodeEnvironment(node, {
        runs: {
          runs: [
            {
              identity: node.subject.identity,
              sha: 'b'.repeat(40),
              invocationId: 'run-1',
              attemptId: null,
              state: 'verified',
              stage: null,
              ordinal: 3,
              plannedStages: null,
              startedAt: '2026-10-02T08:00:00.000Z',
              lastEventAt: '2026-10-02T08:05:00.000Z',
              terminal: true,
              verified: true,
              events: 4,
              lastCursor: 'c1',
            },
          ],
          coverageStartsAt: '2026-09-20T00:00:00.000Z',
          gap: false,
          stoppedBecause: null,
        },
      }),
      args: ['context'],
      now: NOW,
    });
    expect(listed.stdout).toContain('| bbbbbbb | verified | 2026-10-02T08:00:00.000Z |');
    expect(listed.stdout).not.toContain("The node's journal begins");

    const failed = await runEpoch({
      project,
      environment: stagedNodeEnvironment(node, { runsFail: 'journal unreadable' }),
      args: ['context'],
      now: NOW,
    });
    expect(failed.stdout).toContain(
      'Release runs of the window: unavailable (journal unreadable).',
    );
  });

  test('refuses to audit when the journal and the host disagree, and does not read the window', async () => {
    const { project, environment } = await stage({ baseline: { cadence: 'P7D' } });
    const run = await runEpoch({ project, environment, args: ['context'], now: NOW });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('refusing to audit');
    expect(run.stdout).toContain('mismatch cadence');
    expect(run.operations).not.toContain('window');
  });

  test('refuses to audit and skips the probe when the host baseline changes between baseline-read and window', async () => {
    const { node, project, environment } = await stage();
    const probeMarker = path.join(project.root, 'probe-ran.marker');
    await writeFile(
      path.join(project.root, 'epoch-probe.ts'),
      `await Bun.write(${JSON.stringify(probeMarker)}, 'ran'); console.log(JSON.stringify({ metrics: [{ name: 'foreign', value: 99, unit: 'count' }] }));`,
    );
    const baseTransport = inProcessTransport(environment);
    const rotatedStart = new Date('2026-10-05T01:00:00Z');
    const run = await runEpoch({
      project,
      environment,
      args: ['context'],
      now: NOW,
      epochs: { probe: 'epoch-probe.ts' },
      transport: async (request) => {
        if (request.op === 'window') {
          await callNodeEpoch(stagedNodeEnvironment(node, { now: () => rotatedStart }), {
            op: 'baseline-write',
            request: {
              epochId: 'production/2026-10-05',
              subject: identity,
              releaseSha: node.subject.releaseSha,
              cadence: 'P7D',
              scope: 'logical-boundary',
            },
          });
        }
        return baseTransport(request);
      },
    });
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('refusing to audit production/2026-09-24');
    expect(run.stdout).toContain('changed before the window was read');
    expect(run.stdout).toContain(
      'mismatch epochId: journal production/2026-09-24, host production/2026-10-05',
    );
    expect(run.stdout).toContain('mismatch startedAt');
    expect(run.stdout).not.toContain('# Epoch context');
    expect(await Bun.file(probeMarker).exists()).toBe(false);
  });
});

describe('the project probe', () => {
  async function probeScript(source: string) {
    const staged = await stage();
    const script = path.join(staged.project.root, 'epoch-probe.ts');
    await writeFile(script, source);
    return staged;
  }

  test('prints the project numbers into the context', async () => {
    const { project, environment } = await probeScript(
      `console.log(JSON.stringify({ metrics: [{ name: 'messages-sent', value: 12, unit: 'count' }] }));`,
    );
    const run = await runEpoch({
      project,
      environment,
      args: ['context'],
      now: NOW,
      epochs: { probe: 'epoch-probe.ts' },
    });
    expect(run.stdout).toContain('| messages-sent | 12 | count |');
  });

  test('the probe gets the window the logs of the same call were read over', async () => {
    const { project, environment } = await probeScript(
      `console.log(JSON.stringify({ metrics: [
        { name: 'window.from', value: Date.parse(Bun.env.EPOCH_WINDOW_FROM ?? ''), unit: 'ms' },
        { name: 'window.to', value: Date.parse(Bun.env.EPOCH_WINDOW_TO ?? ''), unit: 'ms' },
      ] }));`,
    );
    const run = await runEpoch({
      project,
      environment,
      args: ['context', '--json'],
      now: NOW,
      epochs: { probe: 'epoch-probe.ts' },
    });
    const context = JSON.parse(run.stdout);
    expect(context.probe.metrics).toEqual([
      { name: 'window.from', value: Date.parse(context.window.from), unit: 'ms' },
      { name: 'window.to', value: Date.parse(context.window.to), unit: 'ms' },
    ]);
  });

  test('a probe that returns text instead of a number is unavailable, named, and its text is not shown', async () => {
    const { project, environment } = await probeScript(
      `console.log(JSON.stringify({ metrics: [{ name: 'user', value: 'Jane Doe', unit: 'name' }] }));`,
    );
    const run = await runEpoch({
      project,
      environment,
      args: ['context'],
      now: NOW,
      epochs: { probe: 'epoch-probe.ts' },
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('Unavailable: probe-output-invalid: metrics.0.value');
    expect(run.stdout).not.toContain('Jane Doe');
  });

  test('absent, missing, failing and slow probes each say which', async () => {
    const { project } = await probeScript('await Bun.sleep(5000);');
    const probe = (script: string | undefined, timeoutMs?: number) =>
      runEpochProbe({
        script,
        projectRoot: project.root,
        ...(timeoutMs ? { timeoutMs } : {}),
      });
    expect(await probe(undefined)).toEqual({ status: 'absent' });
    expect(await probe('nowhere.ts')).toMatchObject({
      status: 'failed',
      reason: 'probe-script-missing: nowhere.ts',
    });
    expect(await probe('epoch-probe.ts', 300)).toEqual({
      status: 'failed',
      reason: 'probe-timeout',
    });
    await writeFile(path.join(project.root, 'broken.ts'), 'process.exit(3);');
    expect(await probe('broken.ts')).toEqual({
      status: 'failed',
      reason: 'probe-exit-3',
    });
  });

  test('reads systemd LogNamespace app units in epoch context without journal-source unavailable', async () => {
    const { node, project } = await stage();
    node.subject.routes = [];
    node.subject.systemdTargets = [
      {
        id: 'backend',
        unit: 'sample-backend.service',
        log: { kind: 'journal', namespace: 'devkit-0123456789abcdef01234567' },
      },
      {
        id: 'web',
        unit: 'sample-web.service',
        log: { kind: 'journal', namespace: 'devkit-111111111111111111111111' },
      },
    ];
    const environment = stagedNodeEnvironment(node, {
      now: () => NOW,
      readJournal: async ({ journal, onEvent }) => {
        if (journal.unit === 'sample-backend.service') {
          for (let i = 0; i < 48; i += 1) {
            onEvent({
              kind: 'record',
              stream: 'out',
              realtimeAtMs: Date.parse('2026-10-04T10:00:00.000Z') + i * 1000,
              record: {
                text: JSON.stringify({
                  ts: '2026-10-04T10:00:00.000Z',
                  level: 'error',
                  msg: `EACCES reading intake file ${i}`,
                  err: { name: 'Error', code: 'EACCES' },
                }),
                frame: undefined,
              },
            });
          }
        }
        return { unreadableDetail: null };
      },
    });
    const run = await runEpoch({
      project,
      environment,
      args: ['context', '--json'],
      now: NOW,
    });
    expect(run.exitCode).toBe(0);
    const context = JSON.parse(run.stdout);
    expect(
      context.logs.unavailable.filter(
        (entry: { reason: string }) => entry.reason === 'journal-source',
      ),
    ).toEqual([]);
    const backend = context.sources.find(
      (source: { id: string }) => source.id === 'sample-backend.service',
    );
    const web = context.sources.find(
      (source: { id: string }) => source.id === 'sample-web.service',
    );
    expect(backend).toMatchObject({ status: 'complete', daysClean: 0.8 });
    expect(
      backend.signatures.find((row: { signature: string }) =>
        row.signature.includes('EACCES'),
      ),
    ).toMatchObject({ countInWindow: 48, isNew: true, severity: 'error' });
    expect(web).toMatchObject({ status: 'complete', daysClean: 11 });
    expect(context.daysClean).toBe(0.8);
    expect(context.daysCleanUnknown).toBeNull();

    const markdown = await runEpoch({
      project,
      environment,
      args: ['context'],
      now: NOW,
    });
    expect(markdown.exitCode).toBe(0);
    expect(markdown.stdout).not.toContain('journal-source');
    expect(markdown.stdout).toContain('EACCES');
  });
});
