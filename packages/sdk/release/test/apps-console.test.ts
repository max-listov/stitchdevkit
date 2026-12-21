import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import { runAppsConsole } from '../src/apps/console.ts';
import {
  appendAppsFeed,
  appsContentHeight,
  createAppsConsoleModel,
  reconcileAppsCollection,
  reconcileAppsEvidence,
  resizeAppsConsole,
} from '../src/apps/console-model.ts';
import { navigateAppsConsole } from '../src/apps/console-navigation.ts';
import {
  isCompletedOneshot,
  readAppsHostMetrics,
  readAppsNodeActivity,
} from '../src/apps/console-telemetry.ts';
import {
  buildVisibleAppsItems,
  describeAppsGroupState,
} from '../src/apps/console-tree.ts';
import { createDefaultAppsUnitController } from '../src/apps/console-unit-controller.ts';
import {
  formatRelativeAge,
  formatTerminalNanoseconds,
  renderAppsSnapshot,
} from '../src/apps/presenters.ts';
import { withResidentReadAuthority } from '../src/apps/resident-authority.ts';
import {
  createTerminalKeyDecoder,
  ESCAPE_TIMEOUT_MS,
} from '../src/apps/terminal-keys.ts';
import { renderAppsTui } from '../src/apps/tui.ts';
import {
  HostAppRowSchema,
  HostAppsSnapshotSchema,
  type HostMetricEvidence,
} from '../src/host-apps/contract.ts';
import { HostAppsRestartResultSchema } from '../src/host-apps/contract-events.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { ResidentNodeReadUnavailableError } from '../src/node/resident/socket-frame.ts';
import { NODE_SNAPSHOT_READ } from '../src/node/snapshot/contract.ts';
import { manualEscapeClock } from './fixtures/manual-escape-clock.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const ZHE = String.fromCodePoint(0x0416);
const HAN = String.fromCodePoint(0x754c);

const tempRoot = temporaryRoots();

function measuredEvidence(sampleWindowMs: number | null = null): HostMetricEvidence {
  return {
    status: 'measured',
    source: 'systemd-cgroup',
    capturedAt: '2026-10-02T13:00:00.000Z',
    sampleWindowMs,
  };
}

function row(index: number) {
  return HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'terminal',
      environment: 'development',
      targetId: `p${index}`,
    },
    management: 'release',
    selector: `fixture/terminal/development/p${index}`,
    alias: `app-${index}`,
    process: 'main',
    state: 'running',
    incident: null,
    releaseSha: 'a'.repeat(40),
    unit: `app-${index}.service`,
    instance: {
      kind: 'systemd',
      invocationId: String(index).padStart(32, '0'),
      pid: index + 1000,
    },
    pid: index + 1000,
    uptimeMs: 1000,
    restarts: 0,
    cpuUsageNSec: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    contract: 'operator-v1',
  });
}
function snapshot(rows = [row(0), row(1)]) {
  return HostAppsSnapshotSchema.parse({
    schema: 'host-apps-snapshot/v4',
    catalogRevision: 1,
    revisionSha256: 'b'.repeat(64),
    capturedAt: '2026-10-02T13:00:00.000Z',
    outcome: 'ok',
    rows,
    errors: [],
  });
}

describe('apps console state and input boundaries', () => {
  test('both cutover commands validate request files before resolving the absent owner in human and JSON modes', async () => {
    const directory = await tempRoot('apps-request-fixture-');
    const requestFile = path.join(directory, 'request.json');
    await writeFile(requestFile, '{invalid');
    for (const command of ['identity-cutover-preview', 'identity-cutover-execute']) {
      for (const json of [false, true]) {
        for (const [file, code] of [
          [requestFile, 'REQUEST_FILE_INVALID'],
          [path.join(directory, 'absent.json'), 'REQUEST_FILE_UNAVAILABLE'],
        ]) {
          if (!file || !code) throw new Error('Expected request fixture');
          const result = runProcessSync(
            [
              process.execPath,
              path.resolve(import.meta.dir, '../src/apps/cli.ts'),
              command,
              file,
              ...(json ? ['--json'] : []),
            ],
            directory,
            {
              environmentWith: { DEVKIT_NODE_ROOT: directory },
              timeoutMs: 30_000,
              exact: true,
            },
          );
          const stderr = result.stderr;
          expect(result.exitCode).toBe(1);
          expect(result.stdout).toBe('');
          expect(stderr).not.toContain('NODE_NOT_CONFIGURED');
          expect(stderr).not.toContain('at readJsonRequest');
          if (json) {
            expect(JSON.parse(stderr)).toMatchObject({ error: code });
          } else {
            expect(stderr).toContain('request file');
            expect(stderr).not.toContain('"error"');
          }
        }
      }
    }
  });
  test('reorder/removal never retargets an accepted restart and cancel clears it', () => {
    const model = createAppsConsoleModel(80, 24);
    model.snapshot = snapshot();
    reconcileAppsCollection(model);
    navigateAppsConsole(model, { type: 'text', text: 'r' });
    expect(model.frozen?.selector).toBe('fixture/terminal/development/p0');
    expect(model.frozenLabel).toBe('app-0/main');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('Restart: app-0/main');
    model.snapshot = snapshot([row(1), row(0)]);
    reconcileAppsCollection(model);
    expect(model.collection.selectedKey).toBe('fixture/terminal/development/p0');
    model.snapshot = snapshot([row(1)]);
    reconcileAppsCollection(model);
    expect(model.collection.selectedKey).toBe('fixture/terminal/development/p1');
    expect(navigateAppsConsole(model, { type: 'text', text: 'y' })).toBe('confirm');
    expect(model.frozen?.selector).toBe('fixture/terminal/development/p0');
    expect(model.frozenLabel).toBe('app-0/main');
    navigateAppsConsole(model, { type: 'text', text: 'n' });
    expect(model.frozen).toBeUndefined();
    expect(model.operation.status).toBe('idle');
  });
  test('search treats action letters and pasted payload as text, not mutation or quit', () => {
    const model = createAppsConsoleModel(80, 24);
    model.snapshot = snapshot();
    reconcileAppsCollection(model);
    navigateAppsConsole(model, { type: 'text', text: '/' });
    expect(navigateAppsConsole(model, { type: 'paste', text: 'qryn' })).toBe('render');
    expect(model.query).toBe('qryn');
    expect(model.operation.status).toBe('idle');
    navigateAppsConsole(model, { type: 'key', name: 'escape' });
    expect(model.query).toBe('');
    expect(model.collection.keys).toHaveLength(2);
    expect(navigateAppsConsole(model, { type: 'paste', text: 'q' })).toBe('render');
  });
  test('native decoder handles split UTF8, SS3, lone Escape and paste without actions', () => {
    const events: unknown[] = [];
    const clock = manualEscapeClock();
    const decoder = createTerminalKeyDecoder((event) => events.push(event), clock);
    decoder.feed(new TextEncoder().encode('\u001bO'));
    decoder.feed(new TextEncoder().encode('A'));
    const cyrillic = new TextEncoder().encode(ZHE);
    decoder.feed(cyrillic.subarray(0, 1));
    decoder.feed(cyrillic.subarray(1));
    decoder.feed(new TextEncoder().encode('\u001b[200~qryn\u001b[201~'));
    decoder.feed(new TextEncoder().encode('\u001b[200~'));
    clock.advance(ESCAPE_TIMEOUT_MS);
    decoder.feed(new TextEncoder().encode('qn'));
    decoder.feed(new TextEncoder().encode('\u001b[201~'));
    clock.advance(ESCAPE_TIMEOUT_MS);
    decoder.feed(new TextEncoder().encode('\u001b'));
    clock.advance(ESCAPE_TIMEOUT_MS - 1);
    expect(events).toHaveLength(4);
    clock.advance(1);
    expect(events).toHaveLength(5);
    decoder.close();
    expect(events).toEqual([
      { type: 'key', name: 'up' },
      { type: 'text', text: ZHE },
      { type: 'paste', text: 'qryn' },
      { type: 'paste', text: 'qn' },
      { type: 'key', name: 'escape' },
    ]);
  });
  test('fragmented unknown CSI stays atomic beyond the Escape timer and overlong input stays bounded', () => {
    const events: unknown[] = [];
    const clock = manualEscapeClock();
    const decoder = createTerminalKeyDecoder((event) => events.push(event), clock);
    const feed = (text: string) => decoder.feed(new TextEncoder().encode(text));
    feed('\u001b[1;');
    clock.advance(ESCAPE_TIMEOUT_MS);
    feed('2D');
    feed('\u001b[1;');
    clock.advance(ESCAPE_TIMEOUT_MS);
    feed('q');
    feed(`\u001b[${'1;'.repeat(1000)}`);
    clock.advance(ESCAPE_TIMEOUT_MS);
    feed('2q');
    expect(events).toEqual([]);
    feed('\u001b[Aq');
    expect(events).toEqual([
      { type: 'key', name: 'up' },
      { type: 'text', text: 'q' },
    ]);
    decoder.close();
  });
  test('shrinking a focused split pane keeps navigation on the visible inventory', () => {
    const model = createAppsConsoleModel(120, 24);
    reconcileAppsCollection(model, snapshot());
    navigateAppsConsole(model, { type: 'key', name: 'right' });
    expect(model.pane.focus).toBe('secondary');
    for (const width of [99, 90, 88, 40]) {
      resizeAppsConsole(model, width, 24);
      expect(model.pane.mode).toBe('single');
      expect(model.pane.focus).toBe('primary');
      navigateAppsConsole(model, { type: 'key', name: 'home' });
      navigateAppsConsole(model, { type: 'key', name: 'down' });
      expect(model.collection.selectedKey).toBe(row(1).selector);
      expect(Bun.stripANSI(renderAppsTui(model))).toContain('›');
    }
    resizeAppsConsole(model, 120, 24);
    expect(model.pane.mode).toBe('split');
  });
  test('duplicate owner selectors are rejected without losing the last valid inventory or terminal cleanup', async () => {
    const model = createAppsConsoleModel(80, 24);
    const accepted = snapshot();
    reconcileAppsCollection(model, accepted);
    expect(() => reconcileAppsCollection(model, snapshot([row(0), row(0)]))).toThrow();
    expect(model.snapshot).toBe(accepted);
    let reads = 0;
    let output = '';
    const base = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-console-absent-'), 'catalog.json'),
    });
    const result = await runAppsConsole({
      operator: {
        ...base,
        async snapshot() {
          reads++;
          return reads === 1 ? accepted : snapshot([row(0), row(0)]);
        },
      },
      write: (value) => {
        output += value;
      },
      readKey: () => (output.includes('Node read failed') ? 'q' : null),
      refreshMs: 15,
      maxRefreshes: 5,
    });
    expect(result).toBe(0);
    expect(output).toContain('previous inventory retained');
    expect(output.endsWith('\u001b[?1049l')).toBe(true);
  });
  test('bounded feed retains manual scroll and cannot accumulate unlimited evidence', () => {
    const model = createAppsConsoleModel(80, 24);
    appendAppsFeed(
      model.feed,
      Array.from({ length: 2_000 }, (_, index) => `${index}: ${ZHE.repeat(1000)}`),
    );
    expect(model.feed.lines.length).toBeLessThanOrEqual(1_000);
    expect(model.feed.bytes).toBeLessThanOrEqual(1_048_576);
    expect(model.feed.lines.at(-1)?.startsWith('1999:')).toBe(true);
    expect(model.feed.viewport.total).toBe(model.feed.lines.length);
    navigateAppsConsole(model, { type: 'text', text: 'l' });
    navigateAppsConsole(model, { type: 'key', name: 'home' });
    const start = model.feed.viewport.start;
    appendAppsFeed(model.feed, ['new evidence']);
    expect(model.feed.viewport.followTail).toBe(false);
    expect(model.feed.viewport.start).toBe(start);
    expect(model.feed.viewport.unseen).toBe(1);
    navigateAppsConsole(model, { type: 'key', name: 'end' });
    expect(model.feed.viewport.followTail).toBe(true);
    expect(model.feed.viewport.unseen).toBe(0);
  });
  test('release transitions retain captured evidence as an explicit refusal until reload', () => {
    const model = createAppsConsoleModel(80, 24);
    model.snapshot = snapshot();
    reconcileAppsCollection(model);
    model.view = 'logs';
    expect(reconcileAppsEvidence(model)).toBe(true);
    appendAppsFeed(model.feed, ['captured under release A']);
    model.feed.cursor = 'accepted-cursor';
    model.feed.status = 'ready';
    model.snapshot = snapshot([{ ...row(0), releaseSha: 'b'.repeat(40) }, row(1)]);
    reconcileAppsCollection(model);
    expect(reconcileAppsEvidence(model)).toBe(true);
    expect<string>(model.feed.status).toBe('refused');
    expect(model.feed.message).toContain('Source changed');
    expect(model.feed.lines).toEqual(['captured under release A']);
    expect(reconcileAppsEvidence(model)).toBe(false);
    expect(navigateAppsConsole(model, { type: 'text', text: 'R' })).toBe('reload');
    expect(reconcileAppsEvidence(model)).toBe(true);
    expect<string>(model.feed.status).toBe('idle');
    expect(model.feed.cursor).toBeUndefined();
    expect(model.feed.lines).toHaveLength(0);
  });
  test('all dimensions fit physical cells and hostile data cannot emit terminal controls', () => {
    const hostile = {
      ...row(0),
      alias: `\u001b]0;FORGED\u0007\u001b[2J${ZHE}${HAN}🙂\r\n\u202eFORGED`,
    };
    for (const [width, height] of [
      [80, 24],
      [20, 8],
      [10, 4],
    ]) {
      if (width === undefined || height === undefined)
        throw new Error('Dimensions absent');
      const model = createAppsConsoleModel(width, height);
      model.snapshot = snapshot([
        hostile,
        ...Array.from({ length: 100 }, (_, index) => row(index + 1)),
      ]);
      reconcileAppsCollection(model);
      const rendered = renderAppsTui(model);
      const visible = Bun.stripANSI(rendered);
      expect(visible.split('\n').length).toBeLessThanOrEqual(height);
      expect(visible.split('\n').every((line) => Bun.stringWidth(line) <= width)).toBe(
        true,
      );
      expect(rendered).not.toContain('\u001b]');
      expect(rendered).not.toContain('\r');
      expect(rendered).not.toContain('\u202e');
    }
    const hostileSnapshot = renderAppsSnapshot(
      snapshot([{ ...hostile, process: 'main\tinjected\nline' }]),
    );
    expect(hostileSnapshot).not.toContain('\u001b');
    expect(hostileSnapshot).not.toContain('\u202e');
    expect(hostileSnapshot).not.toMatch(/[\u2500-\u257f]/);
    const hostileLines = hostileSnapshot.trimEnd().split('\n');
    const hostileHeader = hostileLines.indexOf(
      'APP\tSTATE\tPID\tCPU\tMEM\tRESTARTS\tUPTIME\tRELEASE',
    );
    expect(hostileHeader).toBeGreaterThan(-1);
    expect(hostileLines[hostileHeader + 1]?.split('\t')).toHaveLength(8);
  });
  test('column header and End paging keep the final selected row and footer inside each viewport', () => {
    for (const dimensions of [
      { width: 40, height: 8 },
      { width: 80, height: 24 },
      { width: 120, height: 30 },
    ]) {
      const model = createAppsConsoleModel(dimensions.width, dimensions.height);
      model.snapshot = snapshot(Array.from({ length: 110 }, (_, index) => row(index)));
      reconcileAppsCollection(model);
      navigateAppsConsole(model, { type: 'key', name: 'end' });
      const visible = Bun.stripANSI(renderAppsTui(model));
      expect(visible.split('\n').length).toBe(dimensions.height);
      expect(visible.split('\n').find((line) => line.includes('›'))).toContain(
        'app-109/main',
      );
      expect(visible).toContain('STATE');
      expect(visible).toContain('MEMORY');
      expect(visible.split('\n').at(-1)).toContain('↑↓');
      expect(
        visible.split('\n').every((line) => Bun.stringWidth(line) <= dimensions.width),
      ).toBe(true);
    }
  });
  test('unmeasured totals remain unknown and measured zero remains a measured zero', () => {
    const unknown = snapshot();
    expect(renderAppsSnapshot(unknown)).toContain('CPU unknown · 0 measured');
    const zero = row(0);
    zero.cpuPercent = 0;
    zero.metricEvidence.cpuPercent = {
      status: 'measured',
      source: 'systemd-cgroup',
      capturedAt: unknown.capturedAt,
      sampleWindowMs: null,
    };
    expect(renderAppsSnapshot(snapshot([zero, row(1)]))).toContain(
      'CPU 0.0% · 1/2 measured',
    );
    expect(renderAppsSnapshot(unknown)).not.toContain('healthy');
  });
  test('abort and timeout resident reads never start fallback', async () => {
    const base = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-console-absent-'), 'catalog.json'),
    });
    let fallbacks = 0;
    const local = {
      ...base,
      async snapshot() {
        fallbacks += 1;
        return snapshot();
      },
    };
    const cancelled = withResidentReadAuthority(local, async () => {
      throw new ResidentNodeReadUnavailableError('cancelled', 'cancelled');
    });
    await expect(cancelled.snapshot()).rejects.toBeInstanceOf(
      ResidentNodeReadUnavailableError,
    );
    const timedOut = withResidentReadAuthority(local, async () => {
      throw new ResidentNodeReadUnavailableError('timeout', 'timeout');
    });
    await expect(timedOut.snapshot()).rejects.toMatchObject({
      code: 'RESIDENT_READ_UNAVAILABLE',
      retryable: true,
      cause: expect.any(ResidentNodeReadUnavailableError),
    });
    expect(fallbacks).toBe(0);
    const fallback = withResidentReadAuthority(local, async () => {
      throw new ResidentNodeReadUnavailableError('unavailable', 'source-unavailable');
    });
    expect((await fallback.snapshot()).rows).toHaveLength(2);
    expect(fallbacks).toBe(1);
    const absentFallback = withResidentReadAuthority(local, async () => {
      throw new ResidentNodeReadUnavailableError('absent', 'source-absent');
    });
    expect((await absentFallback.snapshot()).rows).toHaveLength(2);
    expect(fallbacks).toBe(2);
  });
  test('cancel in the actual controller makes zero restart owner calls and restores display', async () => {
    const base = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-console-absent-'), 'catalog.json'),
    });
    let restarts = 0;
    const operator = {
      ...base,
      async snapshot() {
        return snapshot();
      },
      async restart() {
        restarts += 1;
        return HostAppsRestartResultSchema.parse({ status: 'unsupported-contract' });
      },
    };
    let output = '';
    const keys = ['r', 'n', 'q'];
    const wrapped = withResidentReadAuthority(operator, async () => {
      throw new ResidentNodeReadUnavailableError('absent');
    });
    expect(
      await runAppsConsole({
        operator: wrapped,
        write: (value) => {
          output += value;
        },
        readKey: () => (output.includes('app-0') ? (keys.shift() ?? null) : null),
        maxRefreshes: 20,
        refreshMs: 15,
      }),
    ).toBe(0);
    expect(restarts).toBe(0);
    expect(output).toContain('confirm frozen target');
    expect(output.endsWith('\u001b[?1049l')).toBe(true);
  });

  test('humanizes CPU nanoseconds and relative ages truthfully without folding nulls to zero', () => {
    expect(formatTerminalNanoseconds(null)).toBe('—');
    expect(formatTerminalNanoseconds('not-a-number')).toBe('—');
    expect(formatTerminalNanoseconds('0')).toBe('0ms');
    expect(formatTerminalNanoseconds('450000')).toBe('450us');
    expect(formatTerminalNanoseconds('12400000')).toBe('12.4ms');
    expect(formatTerminalNanoseconds('56851850000')).toBe('56.85s');
    expect(formatTerminalNanoseconds('72000000000')).toBe('1m 12s');
    expect(formatTerminalNanoseconds('8040000000000')).toBe('2h 14m');
    expect(formatTerminalNanoseconds('18446744073709551615')).toContain('h');

    const nowMs = Date.parse('2026-10-02T13:00:00.000Z');
    expect(formatRelativeAge(null, nowMs)).toBe('—');
    expect(formatRelativeAge('invalid', nowMs)).toBe('—');
    expect(formatRelativeAge('2026-10-02T13:00:00.000Z', nowMs)).toBe('now');
    expect(formatRelativeAge('2026-10-02T12:59:35.000Z', nowMs)).toBe('25s ago');
    expect(formatRelativeAge('2026-10-02T12:48:00.000Z', nowMs)).toBe('12m ago');
    expect(formatRelativeAge('2026-10-02T10:00:00.000Z', nowMs)).toBe('3h ago');
    expect(formatRelativeAge('2026-09-29T13:00:00.000Z', nowMs)).toBe('3d ago');
    expect(formatRelativeAge('2026-08-01T13:00:00.000Z', nowMs)).toBe('2026-08-01');
  });

  test('reads measured host telemetry and leaves failed probes null rather than zero', async () => {
    const measured = await readAppsHostMetrics({
      totalMemory: () => 16 * 1_073_741_824,
      measureAvailable: async () => 6 * 1_073_741_824,
      readLoad: () => [2.25, 1.5, 1.0],
      readCpuCount: () => 8,
      readStatfs: async () => ({
        bsize: 4096n,
        blocks: 1_000_000n,
        bavail: 400_000n,
      }),
    });
    expect(measured).toEqual({
      memoryUsedBytes: 10 * 1_073_741_824,
      memoryTotalBytes: 16 * 1_073_741_824,
      load1: 2.25,
      cpuCount: 8,
      diskUsedBytes: 600_000 * 4096,
      diskTotalBytes: 1_000_000 * 4096,
    });

    const unavailable = await readAppsHostMetrics({
      totalMemory: () => 16 * 1_073_741_824,
      measureAvailable: async () => {
        throw new Error('meminfo unreadable');
      },
      readLoad: () => {
        throw new Error('load unreadable');
      },
      readCpuCount: () => {
        throw new Error('cpus unreadable');
      },
      readStatfs: async () => {
        throw new Error('statfs unreadable');
      },
    });
    expect(unavailable).toEqual({
      memoryUsedBytes: null,
      memoryTotalBytes: 16 * 1_073_741_824,
      load1: null,
      cpuCount: null,
      diskUsedBytes: null,
      diskTotalBytes: null,
    });
  });

  test('extracts live node activity, ignores stale pending publications, and degrades cleanly when absent', async () => {
    const observedAt = '2026-10-02T13:00:00.000Z';
    const digest = 'a'.repeat(64);
    const majors = { served: 1, supported: [1], retiring: [] };
    const activity = await readAppsNodeActivity(async (request) =>
      ResidentNodeReadResponseSchema.parse({
        schema: 'resident-node-read-response/v1',
        requestId: request.requestId,
        status: 'ok',
        operation: NODE_SNAPSHOT_READ,
        result: {
          schema: 'node-snapshot/v1',
          nodeId: 'example-node',
          bootId: 'boot-1',
          observedAt,
          revision: digest,
          eventCursor: 'ne1_0123456789abcdef_0',
          sections: {
            apps: {
              schema: 'apps/v1',
              status: 'ok',
              revision: digest,
              observedAt,
              majors,
              data: {
                items: [
                  {
                    deployment: {
                      schemaVersion: 1,
                      projectId: 'fixture',
                      deploymentId: 'terminal',
                      environment: 'development',
                    },
                    role: 'p0',
                    selector: 'fixture/terminal/development/p0',
                    alias: 'app-0',
                    unit: 'app-0.service',
                    source: 'release',
                    management: 'release',
                    presentation: null,
                    productRelease: '2.4.0',
                    releaseSha: 'a'.repeat(40),
                    repositoryId: null,
                    state: 'running',
                    condition: 'serving',
                    incident: 'none',
                    restarts: 0,
                    nextRestartDelayMs: null,
                    invocationId: null,
                    activeEnteredAt: '2026-10-02T12:00:00.000Z',
                    mainPid: 1000,
                    workingDirectory: null,
                    runtime: { interpreter: 'bun', version: '1.4.5' },
                    metrics: {
                      cpuUsageNSec: '56851850000',
                      memoryCurrentBytes: 256 * 1_048_576,
                      memoryPeakBytes: 300 * 1_048_576,
                      memoryLimitBytes: 1_073_741_824,
                      tasksCurrent: 4,
                      tasksMax: 128,
                      ioReadBytes: null,
                      ioWriteBytes: null,
                      metricEvidence: {
                        cpuUsageNSec: { status: 'available', reason: 'systemd-cgroup' },
                        memoryCurrentBytes: {
                          status: 'available',
                          reason: 'systemd-cgroup',
                        },
                        ioReadBytes: { status: 'unavailable', reason: 'not-set' },
                        ioWriteBytes: { status: 'unavailable', reason: 'not-set' },
                      },
                    },
                    ports: [{ role: 'p0', port: 4100 }],
                    routes: [
                      {
                        domain: 'app.example.invalid',
                        target: 'p0',
                        status: 'active',
                        routeId: 'p0',
                        pathPrefix: '/',
                        upstream: 'http://127.0.0.1:4100',
                        switchStatus: 'bound',
                        switchService: 'fixture-terminal-development-p0',
                        switchActiveTarget: '127.0.0.1:4100',
                        switchHosts: ['app.example.invalid'],
                        switchDetail: null,
                      },
                    ],
                    probe: {
                      status: 'healthy',
                      checkedAt: observedAt,
                      kind: 'http',
                      path: '/health',
                      url: 'http://127.0.0.1:4100/health',
                    },
                    lastFailure: null,
                    lastControl: null,
                  },
                ],
              },
            },
            releases: {
              schema: 'releases/v1',
              status: 'ok',
              revision: digest,
              observedAt,
              majors,
              data: {
                deployments: [
                  {
                    identity: {
                      schemaVersion: 1,
                      projectId: 'fixture',
                      deploymentId: 'terminal',
                      environment: 'development',
                    },
                    repositoryId: null,
                    runtimeRoot: '/srv/fixture',
                    activeReleaseSha: 'a'.repeat(40),
                    productRelease: '2.4.0',
                    registeredAt: '2026-10-02T10:00:00.000Z',
                    targets: [],
                    retained: [
                      {
                        releaseSha: 'a'.repeat(40),
                        productRelease: '2.4.0',
                        recordedAt: '2026-10-02T11:00:00.000Z',
                        active: true,
                        manifestPresent: true,
                      },
                    ],
                  },
                ],
                observation: { status: 'ok' },
                publications: [
                  {
                    id: 'stale-pending',
                    status: 'pending',
                    projectId: 'old-app',
                    deploymentId: '@example/package',
                    environment: 'npm',
                    releaseSha: 'a'.repeat(40),
                    updatedAt: '2026-09-01T00:00:00.000Z',
                    registry: 'npm',
                    packageName: '@example/package',
                    version: '1.0.0',
                    stage: 'publish',
                  },
                  {
                    id: 'fresh-running',
                    status: 'running',
                    projectId: 'active-app',
                    deploymentId: '@example/package',
                    environment: 'npm',
                    releaseSha: 'a'.repeat(40),
                    updatedAt: '2026-10-02T12:59:40.000Z',
                    registry: 'npm',
                    packageName: '@example/package',
                    version: '2.0.0',
                    stage: 'verify',
                  },
                ],
                databases: [],
              },
            },
            runs: {
              schema: 'runs/v1',
              status: 'ok',
              revision: digest,
              observedAt,
              majors,
              data: {
                limits: { maxConcurrentRuns: 1, maxMemoryMb: 4096 },
                active: [
                  {
                    id: 'run-1',
                    label: 'gate-check',
                    kind: 'gate',
                    requestedMemoryMb: 4096,
                    pid: 5000,
                    scopeUnit: 'run.scope',
                    startedAt: '2026-10-02T12:58:00.000Z',
                    usage: {
                      cpuUsageNSec: '1000000000',
                      memoryCurrentBytes: 512 * 1_048_576,
                      metricEvidence: {
                        cpuUsageNSec: { status: 'available', reason: 'systemd-cgroup' },
                        memoryCurrentBytes: {
                          status: 'available',
                          reason: 'systemd-cgroup',
                        },
                      },
                    },
                  },
                ],
                queued: [
                  {
                    id: 'wait-1',
                    label: 'build-next',
                    kind: 'build',
                    requestedMemoryMb: 2048,
                    enqueuedAt: '2026-10-02T12:59:00.000Z',
                  },
                ],
              },
            },
            memory: {
              schema: 'memory/v1',
              status: 'ok',
              revision: digest,
              observedAt,
              majors,
              data: {
                envelope: {
                  concurrentRuns: 1,
                  memoryMb: 4096,
                  hostTotalMb: 16384,
                  reservedMb: 4096,
                  headroomMb: 12288,
                },
                pauses: [
                  {
                    unit: 'app-1.service',
                    standId: 'app-1',
                    roleId: null,
                    reason: 'run-headroom',
                    pausedAt: '2026-10-02T12:58:10.000Z',
                    resumedAt: null,
                    active: true,
                    runId: 'run-1',
                    pid: 5000,
                    label: 'test-shop',
                    project: 'app-1',
                    kind: 'test',
                    expectedReturnAt: null,
                  },
                ],
                history: [],
                configured: { pause: ['app-1.service'], keep: [] },
                drift: [],
                pauseRuns: [],
              },
            },
            stands: {
              schema: 'stands/v1',
              status: 'ok',
              revision: digest,
              observedAt,
              majors,
              data: {
                items: [],
                policyConfigured: false,
                autoParkEnabled: false,
                stands: [],
              },
            },
          },
        },
      }),
    );

    expect(activity).toBeDefined();
    expect(activity?.activeRuns).toHaveLength(1);
    expect(activity?.queuedRuns).toHaveLength(1);
    expect(activity?.pausedUnits.get('app-1.service')?.reason).toBe('run-headroom');
    expect(activity?.activePublications.map((entry) => entry.projectId)).toEqual([
      'active-app',
    ]);
    expect(activity?.appFacts.get('fixture/terminal/development/p0')?.lastDeployAt).toBe(
      '2026-10-02T11:00:00.000Z',
    );

    const unavailable = await readAppsNodeActivity(async () => {
      throw new ResidentNodeReadUnavailableError('absent', 'source-absent');
    });
    expect(unavailable).toBeUndefined();
  });

  test('renders bordered TUI with live activity, inspector toggle, pause toggle, and aligned borders', () => {
    const running = HostAppRowSchema.parse({
      ...row(0),
      cpuPercent: 42.5,
      cpuUsageNSecExact: '56851850000',
      memoryCurrentBytes: 512 * 1_048_576,
      memoryPeakBytes: 600 * 1_048_576,
      memoryLimitBytes: 1_073_741_824,
      metricEvidence: {
        ...row(0).metricEvidence,
        cpuPercent: {
          status: 'measured',
          source: 'systemd-cgroup',
          capturedAt: '2026-10-02T13:00:00.000Z',
          sampleWindowMs: 1_000,
        },
        cpuUsageNSec: {
          status: 'measured',
          source: 'systemd-cgroup',
          capturedAt: '2026-10-02T13:00:00.000Z',
          sampleWindowMs: null,
        },
        memoryCurrentBytes: {
          status: 'measured',
          source: 'systemd-cgroup',
          capturedAt: '2026-10-02T13:00:00.000Z',
          sampleWindowMs: null,
        },
        memoryLimitBytes: measuredEvidence(),
      },
    });
    const stopped = HostAppRowSchema.parse({
      ...row(1),
      state: 'stopped',
      pid: null,
      uptimeMs: null,
    });
    const failed = HostAppRowSchema.parse({
      ...row(2),
      state: 'failed',
      pid: null,
      uptimeMs: null,
      incident: 'oom-kill/not-restarting',
    });
    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    model.hostMetrics = {
      memoryUsedBytes: 10 * 1_073_741_824,
      memoryTotalBytes: 16 * 1_073_741_824,
      load1: 1.42,
      cpuCount: 8,
      diskUsedBytes: 40 * 1_073_741_824,
      diskTotalBytes: 100 * 1_073_741_824,
    };
    model.nodeActivity = {
      observedAt: '2026-10-02T13:00:00.000Z',
      activeRuns: [
        {
          label: 'gate-check',
          kind: 'gate',
          startedAt: '2026-10-02T12:58:00.000Z',
          memoryBytes: 512 * 1_048_576,
          pid: 5000,
        },
      ],
      queuedRuns: [],
      pausedUnits: new Map([
        ['app-1.service', { reason: 'run-headroom', standId: 'app-1', pausedAt: null }],
      ]),
      activePublications: [],
      appFacts: new Map([
        [
          running.selector,
          {
            source: 'release',
            productRelease: '2.4.0',
            releaseSha: 'a'.repeat(40),
            runtime: 'bun 1.4.5',
            activeEnteredAt: '2026-10-02T12:00:00.000Z',
            lastDeployAt: '2026-10-02T11:00:00.000Z',
            lastFailureAt: null,
            lastFailureKind: null,
            ports: [4100],
            routes: ['app.example.invalid'],
          },
        ],
      ]),
    };
    resizeAppsConsole(model, 160, 28);
    reconcileAppsCollection(model, snapshot([running, stopped, failed]));

    const splitVisible = Bun.stripANSI(renderAppsTui(model));
    const splitLines = splitVisible.split('\n');
    expect(splitLines).toHaveLength(28);
    expect(splitLines.every((line) => Bun.stringWidth(line) <= 160)).toBe(true);
    expect(splitVisible).toContain('╭');
    expect(splitVisible).toContain('╰');
    expect(splitVisible).toContain('LIVE 1.5s');
    expect(splitVisible).toContain('▸ NOW');
    expect(splitVisible).toContain('gate-check');
    expect(splitVisible).toContain('❚❚ paused');
    expect(splitVisible).toContain('✖ failed');
    expect(splitVisible).toContain('56.85s');
    expect(splitVisible).toContain('50%');
    expect(splitVisible).toContain('2h ago');
    expect(splitVisible).toContain('RAM 10 GiB/16 GiB (63%)');

    // Toggle pause mode (`p`) and inspector visibility (`i`)
    expect(navigateAppsConsole(model, { type: 'text', text: 'p' })).toBe('pause-toggle');
    expect(model.paused).toBe(true);
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('❚❚ PAUSED');

    navigateAppsConsole(model, { type: 'text', text: 'i' });
    resizeAppsConsole(model, 160, 28);
    expect(model.inspectorVisible).toBe(false);
    expect(model.pane.mode).toBe('single');
    const wideVisible = Bun.stripANSI(renderAppsTui(model));
    expect(wideVisible).toContain('RELEASE');
    expect(wideVisible).toContain('UPDATED');
    expect(wideVisible).toContain('2.4.0');
    expect(wideVisible).toContain('2h ago');
    expect(wideVisible).not.toContain('INSPECTOR');

    // Static snapshot renders compact flat TSV with zero ANSI escapes and zero box-drawing characters
    const plain = renderAppsSnapshot(snapshot([running, stopped, failed]));
    expect(plain).not.toContain('\u001b');
    expect(plain).not.toMatch(/[\u2500-\u257f]/);
    expect(plain).toContain('APP\tSTATE\tPID\tCPU\tMEM\tRESTARTS\tUPTIME\tRELEASE');
    expect(plain).toContain('42.5%');
    expect(plain).toContain('—');
  });

  test('groups multi-role apps with aggregated metrics, orders completed oneshots last, and supports folding + flat toggle', () => {
    const api = HostAppRowSchema.parse({
      ...row(0),
      selector: 'suite/app-a/development/api',
      alias: 'app-a',
      process: 'api',
      unit: 'app-a-api.service',
      pid: 2001,
      uptimeMs: 600_000,
      restarts: 1,
      cpuPercent: 12.5,
      memoryCurrentBytes: 256 * 1_048_576,
      memoryLimitBytes: 1_073_741_824,
      metricEvidence: {
        ...row(0).metricEvidence,
        cpuPercent: measuredEvidence(1_000),
        memoryCurrentBytes: measuredEvidence(),
        memoryLimitBytes: measuredEvidence(),
      },
    });
    const migrate = HostAppRowSchema.parse({
      ...row(1),
      selector: 'suite/app-a/development/db-migrate',
      alias: 'app-a',
      process: 'db-migrate',
      unit: 'app-a-migrate.service',
      pid: null,
      uptimeMs: 7_200_000,
      restarts: 0,
      cpuPercent: null,
      memoryCurrentBytes: 4_096,
      memoryLimitBytes: null,
      metricEvidence: {
        ...row(1).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });
    const web = HostAppRowSchema.parse({
      ...row(2),
      selector: 'suite/app-a/development/web',
      alias: 'app-a',
      process: 'web',
      unit: 'app-a-web.service',
      pid: 2002,
      uptimeMs: 120_000,
      restarts: 2,
      cpuPercent: 5.5,
      memoryCurrentBytes: 512 * 1_048_576,
      memoryLimitBytes: 2_147_483_648,
      metricEvidence: {
        ...row(2).metricEvidence,
        cpuPercent: measuredEvidence(1_000),
        memoryCurrentBytes: measuredEvidence(),
        memoryLimitBytes: measuredEvidence(),
      },
    });
    const solo = HostAppRowSchema.parse({
      ...row(3),
      selector: 'suite/solo/development/bot',
      alias: 'solo',
      process: 'bot',
      unit: 'solo-bot.service',
      state: 'running',
      pid: null,
      uptimeMs: 30_000,
      restarts: 0,
      cpuPercent: null,
      memoryCurrentBytes: null,
    });
    const unmeasuredA = HostAppRowSchema.parse({
      ...row(4),
      selector: 'suite/cold/development/a',
      alias: 'cold',
      process: 'a',
      unit: 'cold-a.service',
      state: 'stopped',
      pid: null,
      uptimeMs: null,
      restarts: 0,
      cpuPercent: null,
      memoryCurrentBytes: null,
    });
    const unmeasuredB = HostAppRowSchema.parse({
      ...row(5),
      selector: 'suite/cold/development/b',
      alias: 'cold',
      process: 'b',
      unit: 'cold-b.service',
      state: 'failed',
      pid: null,
      uptimeMs: null,
      restarts: 0,
      cpuPercent: null,
      memoryCurrentBytes: null,
    });

    const activity = {
      observedAt: '2026-10-02T13:00:00.000Z',
      activeRuns: [],
      queuedRuns: [],
      pausedUnits: new Map(),
      activePublications: [],
      appFacts: new Map([
        [
          migrate.selector,
          {
            source: 'dev-stand',
            productRelease: null,
            releaseSha: null,
            runtime: 'bun 1.4.5',
            activeEnteredAt: '2026-10-02T11:00:00.000Z',
            lastDeployAt: null,
            lastFailureAt: null,
            lastFailureKind: null,
            ports: [],
            routes: [],
            unitActiveState: 'active',
            unitSubState: 'exited',
          },
        ],
      ]),
      unitStates: new Map([
        ['app-a-api.service', { activeState: 'active', subState: 'running' }],
        ['app-a-web.service', { activeState: 'active', subState: 'running' }],
        ['app-a-migrate.service', { activeState: 'active', subState: 'exited' }],
        ['solo-bot.service', { activeState: 'active', subState: 'running' }],
      ]),
    };

    // Positive & negative controls for honest completed-oneshot detection
    expect(
      isCompletedOneshot(migrate, activity.appFacts.get(migrate.selector), activity),
    ).toBe(true);
    expect(isCompletedOneshot(solo, undefined, activity)).toBe(false);
    expect(isCompletedOneshot(migrate, undefined, undefined)).toBe(false);

    // Default visibility hides completed oneshots; showCompletedJobs: true orders daemons before completed oneshots
    const defaultItems = buildVisibleAppsItems(
      [migrate, api, web, solo, unmeasuredA, unmeasuredB],
      {
        grouped: true,
        activity,
      },
    );
    expect(defaultItems.map((item) => item.key)).toEqual([
      'group:app-a',
      api.selector,
      web.selector,
      solo.selector,
      'group:cold',
      unmeasuredA.selector,
      unmeasuredB.selector,
    ]);
    const defaultAppAGroup = defaultItems[0];
    expect(defaultAppAGroup?.kind).toBe('group');
    if (defaultAppAGroup?.kind === 'group') {
      expect(defaultAppAGroup.group.rows).toHaveLength(2);
      expect(defaultAppAGroup.group.runningCount).toBe(2);
      expect(defaultAppAGroup.group.doneCount).toBe(0);
      expect(defaultAppAGroup.group.hiddenCompletedRows).toHaveLength(1);
      expect(defaultAppAGroup.group.cpuSum).toBeCloseTo(18.0, 5);
      expect(defaultAppAGroup.group.cpuMeasuredCount).toBe(2);
      expect(defaultAppAGroup.group.memorySum).toBe(768 * 1_048_576);
      expect(defaultAppAGroup.group.memoryMeasuredCount).toBe(2);
      expect(defaultAppAGroup.group.restartsSum).toBe(3);
      expect(defaultAppAGroup.group.uptimeMs).toBe(600_000);
    }

    const items = buildVisibleAppsItems(
      [migrate, api, web, solo, unmeasuredA, unmeasuredB],
      {
        grouped: true,
        activity,
        showCompletedJobs: true,
      },
    );
    expect(items.map((item) => item.key)).toEqual([
      'group:app-a',
      api.selector,
      web.selector,
      migrate.selector,
      solo.selector,
      'group:cold',
      unmeasuredA.selector,
      unmeasuredB.selector,
    ]);
    const appAGroup = items[0];
    expect(appAGroup?.kind).toBe('group');
    if (appAGroup?.kind === 'group') {
      expect(appAGroup.group.runningCount).toBe(2);
      expect(appAGroup.group.doneCount).toBe(1);
      expect(appAGroup.group.cpuSum).toBeCloseTo(18.0, 5);
      expect(appAGroup.group.memorySum).toBe(768 * 1_048_576 + 4_096);
      expect(appAGroup.group.restartsSum).toBe(3);
      expect(appAGroup.group.uptimeMs).toBe(600_000);
    }
    const coldGroup = items[5];
    expect(coldGroup?.kind).toBe('group');
    if (coldGroup?.kind === 'group') {
      expect(coldGroup.group.cpuSum).toBeNull();
      expect(coldGroup.group.memorySum).toBeNull();
      expect(coldGroup.group.failedCount).toBe(1);
    }

    // Interactive TUI: default hides completed oneshot from table & denominators, surfaces it in Group Inspector; `o` reveals it
    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    model.nodeActivity = activity;
    reconcileAppsCollection(
      model,
      snapshot([migrate, api, web, solo, unmeasuredA, unmeasuredB]),
    );

    const defaultGroupFrame = Bun.stripANSI(renderAppsTui(model));
    expect(defaultGroupFrame).toContain('▼ app-a');
    expect(defaultGroupFrame).toContain('● 2/2');
    expect(defaultGroupFrame).not.toContain('● 2/2 +1✓');
    expect(defaultGroupFrame).not.toContain('≥18.0%');
    expect(defaultGroupFrame).not.toContain('≥768 MiB');
    expect(defaultGroupFrame).toContain('18.0%');
    expect(defaultGroupFrame).toContain('768 MiB');
    expect(defaultGroupFrame).toContain('2 roles');
    expect(defaultGroupFrame).toContain('Init jobs  1 done · press o to show');
    expect(defaultGroupFrame).toContain('✓ db-migrate');
    expect(defaultGroupFrame).toContain('✖ 1 fail');
    expect(defaultGroupFrame).toContain('Group      2 roles · 2 live');
    expect(defaultGroupFrame).toContain('ROLES');
    expect(defaultGroupFrame).toContain('solo/bot');

    // Toggle `o` to inspect completed oneshot jobs inside the table
    navigateAppsConsole(model, { type: 'text', text: 'o' });
    expect(model.showCompletedJobs).toBe(true);
    const groupFrame = Bun.stripANSI(renderAppsTui(model));
    expect(groupFrame).toContain('● 2/2 +1✓');
    expect(groupFrame).toContain('✓ done');
    expect(groupFrame).toContain('Group      3 roles · 2 live · 1 done');
    expect(groupFrame).toContain('3 running · 1 done');

    // Requesting restart on a group header opens confirmation for live daemons (excluding completed oneshot) and cancels cleanly
    navigateAppsConsole(model, { type: 'text', text: 'r' });
    expect(model.operation.status).toBe('confirming');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain(
      'Restart app-a (2 processes: api, web)?',
    );
    navigateAppsConsole(model, { type: 'text', text: 'n' });
    expect(model.operation.status).toBe('idle');

    // Move to completed oneshot child (`db-migrate` is index 3) -> honest Job / Finished inspector
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    expect(model.collection.selectedKey).toBe(migrate.selector);
    const oneshotFrame = Bun.stripANSI(renderAppsTui(model));
    expect(oneshotFrame).toContain('completed (oneshot · active/exited)');
    expect(oneshotFrame).toContain('Finished   2h ago');

    // Left on a child jumps to parent group header; Space folds it; Right unfolds it
    navigateAppsConsole(model, { type: 'key', name: 'left' });
    expect(model.collection.selectedKey).toBe('group:app-a');
    navigateAppsConsole(model, { type: 'text', text: ' ' });
    expect(model.collapsedGroups.has('app-a')).toBe(true);
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('▶ app-a');
    navigateAppsConsole(model, { type: 'key', name: 'right' });
    expect(model.collapsedGroups.has('app-a')).toBe(false);

    // `g` toggles grouped -> flat cleanly and moves selection onto the group's first role
    navigateAppsConsole(model, { type: 'text', text: 'g' });
    expect(model.grouped).toBe(false);
    expect(model.collection.selectedKey).toBe(api.selector);
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('g group');

    // Static plain snapshot is flat (one TSV line per process), hides completed oneshot by default, and uses zero box-drawing
    const plainCompact = renderAppsSnapshot(
      snapshot([migrate, api, web, solo, unmeasuredA, unmeasuredB]),
      { activity },
    );
    expect(plainCompact).not.toContain('\u001b');
    expect(plainCompact).not.toMatch(/[\u2500-\u257f]/);
    expect(plainCompact).not.toContain('▼ app-a');
    expect(plainCompact).toContain(
      'APP\tSTATE\tPID\tCPU\tMEM\tRESTARTS\tUPTIME\tRELEASE',
    );
    expect(plainCompact).toContain('app-a/api\trunning\t2001\t12.5%\t256 MiB\t1\t');
    expect(plainCompact).toContain('app-a/web\trunning\t2002\t5.5%\t512 MiB\t2\t');
    expect(plainCompact).not.toContain('db-migrate');
    expect(plainCompact).toContain('1 init hidden');
    expect(plainCompact).toContain('solo/bot\t');

    // Explicit showCompletedJobs: true in plain snapshot reveals completed oneshots at the end
    const plainWithJobs = renderAppsSnapshot(
      snapshot([migrate, api, web, solo, unmeasuredA, unmeasuredB]),
      { activity, showCompletedJobs: true },
    );
    expect(plainWithJobs).not.toMatch(/[\u2500-\u257f]/);
    expect(plainWithJobs).toContain('app-a/db-migrate\tdone (oneshot)\t');
  });

  test('group metrics honor metricEvidence, mark partial sums explicitly, and suppress RAM % bar unless every role is measured and bounded', () => {
    const measuredRole = HostAppRowSchema.parse({
      ...row(0),
      selector: 'suite/partial/development/api',
      alias: 'partial',
      process: 'api',
      unit: 'partial-api.service',
      cpuPercent: 12.5,
      memoryCurrentBytes: 512 * 1_048_576,
      memoryLimitBytes: 1_073_741_824,
      restarts: 2,
      metricEvidence: {
        ...row(0).metricEvidence,
        cpuPercent: measuredEvidence(1_000),
        memoryCurrentBytes: measuredEvidence(),
        memoryLimitBytes: measuredEvidence(),
      },
    });
    const unmeasuredRole = HostAppRowSchema.parse({
      ...row(1),
      selector: 'suite/partial/development/worker',
      alias: 'partial',
      process: 'worker',
      unit: 'partial-worker.service',
      cpuPercent: 99.9,
      memoryCurrentBytes: 256 * 1_048_576,
      memoryLimitBytes: 512 * 1_048_576,
      restarts: null,
      metricEvidence: {
        ...row(1).metricEvidence,
        cpuPercent: {
          status: 'unavailable',
          source: 'none',
          capturedAt: '2026-10-02T13:00:00.000Z',
          sampleWindowMs: null,
        },
        memoryCurrentBytes: {
          status: 'warming',
          source: 'systemd-cgroup',
          capturedAt: '2026-10-02T13:00:00.000Z',
          sampleWindowMs: null,
        },
        memoryLimitBytes: measuredEvidence(),
      },
    });

    const partialItems = buildVisibleAppsItems([measuredRole, unmeasuredRole], {
      grouped: true,
    });
    const partialGroup = partialItems[0];
    expect(partialGroup?.kind).toBe('group');
    if (partialGroup?.kind === 'group') {
      expect(partialGroup.group.cpuSum).toBeCloseTo(12.5, 5);
      expect(partialGroup.group.cpuMeasuredCount).toBe(1);
      expect(partialGroup.group.memorySum).toBe(512 * 1_048_576);
      expect(partialGroup.group.memoryMeasuredCount).toBe(1);
      expect(partialGroup.group.restartsSum).toBe(2);
    }

    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    reconcileAppsCollection(model, snapshot([measuredRole, unmeasuredRole]));
    const partialTui = Bun.stripANSI(renderAppsTui(model));
    expect(partialTui).toContain('≥12.5%');
    expect(partialTui).toContain('≥512 MiB');
    expect(partialTui).toContain('≥2');
    expect(partialTui).toContain('CPU total  ≥12.5% (1/2 measured)');
    expect(partialTui).toContain('Memory     ≥512 MiB (1/2 measured)');
    expect(partialTui).toContain('Limit      1.5 GiB (2/2 bounded)');
    expect(partialTui).toContain('Restarts   ≥2 (1/2 measured)');
    expect(partialTui).not.toContain('33%');

    const partialPlain = renderAppsSnapshot(snapshot([measuredRole, unmeasuredRole]));
    expect(partialPlain).not.toMatch(/[\u2500-\u257f]/);
    expect(partialPlain).toContain('CPU 12.5% · 1/2 measured');
    expect(partialPlain).toContain('MEM 512 MiB · 1/2 measured');
    expect(partialPlain).toContain('partial/api\trunning\t');
    expect(partialPlain).toContain('partial/worker\trunning\t');

    // Negative control: one unlimited role must NEVER produce a >100% bar against the other role's limit
    const boundedHeavy = HostAppRowSchema.parse({
      ...row(2),
      selector: 'suite/unbounded/development/a',
      alias: 'unbounded',
      process: 'a',
      memoryCurrentBytes: 512 * 1_048_576,
      memoryLimitBytes: 512 * 1_048_576,
      metricEvidence: {
        ...row(2).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
        memoryLimitBytes: measuredEvidence(),
      },
    });
    const unlimitedRole = HostAppRowSchema.parse({
      ...row(3),
      selector: 'suite/unbounded/development/b',
      alias: 'unbounded',
      process: 'b',
      memoryCurrentBytes: 256 * 1_048_576,
      memoryLimitBytes: null,
      metricEvidence: {
        ...row(3).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });
    const unboundedModel = createAppsConsoleModel(160, 28);
    unboundedModel.inventory = 'ready';
    reconcileAppsCollection(unboundedModel, snapshot([boundedHeavy, unlimitedRole]));
    const unboundedTui = Bun.stripANSI(renderAppsTui(unboundedModel));
    expect(unboundedTui).not.toContain('150%');
    expect(unboundedTui).toContain('Memory     768 MiB (2/2 measured)');
    expect(unboundedTui).toContain('Limit      ≥512 MiB (1/2 bounded)');

    // Positive control: every role measured AND bounded shows the exact utilization bar and no partial prefix
    const boundedA = HostAppRowSchema.parse({
      ...row(4),
      selector: 'suite/bounded/development/a',
      alias: 'bounded',
      process: 'a',
      cpuPercent: 10,
      memoryCurrentBytes: 512 * 1_048_576,
      memoryLimitBytes: 1_073_741_824,
      restarts: 1,
      metricEvidence: {
        ...row(4).metricEvidence,
        cpuPercent: measuredEvidence(1_000),
        memoryCurrentBytes: measuredEvidence(),
        memoryLimitBytes: measuredEvidence(),
      },
    });
    const boundedB = HostAppRowSchema.parse({
      ...row(5),
      selector: 'suite/bounded/development/b',
      alias: 'bounded',
      process: 'b',
      cpuPercent: 5,
      memoryCurrentBytes: 512 * 1_048_576,
      memoryLimitBytes: 1_073_741_824,
      restarts: 0,
      metricEvidence: {
        ...row(5).metricEvidence,
        cpuPercent: measuredEvidence(1_000),
        memoryCurrentBytes: measuredEvidence(),
        memoryLimitBytes: measuredEvidence(),
      },
    });
    const boundedModel = createAppsConsoleModel(160, 28);
    boundedModel.inventory = 'ready';
    reconcileAppsCollection(boundedModel, snapshot([boundedA, boundedB]));
    const boundedTui = Bun.stripANSI(renderAppsTui(boundedModel));
    expect(boundedTui).toContain('1.0 GiB / 2.0 GiB');
    expect(boundedTui).toContain('50%');
    expect(boundedTui).not.toContain('≥1.0 GiB');
    expect(boundedTui).not.toContain('≥15.0%');
  });

  test('classifies every HostAppState exhaustively and renders healthy running+scheduled groups as green', () => {
    const schedApi = HostAppRowSchema.parse({
      ...row(0),
      selector: 'suite/sched-app/development/api',
      alias: 'sched-app',
      process: 'api',
      state: 'running',
    });
    const schedTimer = HostAppRowSchema.parse({
      ...row(1),
      selector: 'suite/sched-app/development/backup',
      alias: 'sched-app',
      process: 'backup',
      state: 'scheduled',
      pid: null,
      uptimeMs: null,
    });
    const missingA = HostAppRowSchema.parse({
      ...row(2),
      selector: 'suite/miss-app/development/a',
      alias: 'miss-app',
      process: 'a',
      state: 'missing',
      pid: null,
      uptimeMs: null,
    });
    const missingB = HostAppRowSchema.parse({
      ...row(3),
      selector: 'suite/miss-app/development/b',
      alias: 'miss-app',
      process: 'b',
      state: 'missing',
      pid: null,
      uptimeMs: null,
    });
    const unkA = HostAppRowSchema.parse({
      ...row(4),
      selector: 'suite/unk-app/development/a',
      alias: 'unk-app',
      process: 'a',
      state: 'observer-unknown',
      pid: null,
      uptimeMs: null,
    });
    const unkB = HostAppRowSchema.parse({
      ...row(5),
      selector: 'suite/unk-app/development/b',
      alias: 'unk-app',
      process: 'b',
      state: 'observer-unknown',
      pid: null,
      uptimeMs: null,
    });
    const unexpA = HostAppRowSchema.parse({
      ...row(6),
      selector: 'suite/unexp-app/development/a',
      alias: 'unexp-app',
      process: 'a',
      state: 'unexpected',
      pid: null,
      uptimeMs: null,
    });
    const unexpB = HostAppRowSchema.parse({
      ...row(7),
      selector: 'suite/unexp-app/development/b',
      alias: 'unexp-app',
      process: 'b',
      state: 'unexpected',
      pid: null,
      uptimeMs: null,
    });
    const retA = HostAppRowSchema.parse({
      ...row(8),
      selector: 'suite/ret-app/development/a',
      alias: 'ret-app',
      process: 'a',
      state: 'retired',
      pid: null,
      uptimeMs: null,
    });
    const retB = HostAppRowSchema.parse({
      ...row(9),
      selector: 'suite/ret-app/development/b',
      alias: 'ret-app',
      process: 'b',
      state: 'retired',
      pid: null,
      uptimeMs: null,
    });

    const allRows = [
      schedApi,
      schedTimer,
      missingA,
      missingB,
      unkA,
      unkB,
      unexpA,
      unexpB,
      retA,
      retB,
    ];
    const items = buildVisibleAppsItems(allRows, { grouped: true });
    const groupByAlias = (alias: string) => {
      const found = items.find(
        (item) => item.kind === 'group' && item.group.alias === alias,
      );
      if (found?.kind !== 'group') throw new Error(`Expected group ${alias}`);
      return found.group;
    };

    expect(describeAppsGroupState(groupByAlias('sched-app'), true)).toEqual({
      text: '● 1/1 +1◷',
      severity: 'good',
    });
    expect(describeAppsGroupState(groupByAlias('miss-app'), true)).toEqual({
      text: '◌ 2 miss',
      severity: 'bad',
    });
    expect(describeAppsGroupState(groupByAlias('unk-app'), true)).toEqual({
      text: '? 2 unk',
      severity: 'warn',
    });
    expect(describeAppsGroupState(groupByAlias('unexp-app'), true)).toEqual({
      text: '! 2 unexp',
      severity: 'bad',
    });
    expect(describeAppsGroupState(groupByAlias('ret-app'), true)).toEqual({
      text: '○ 2 ret',
      severity: 'muted',
    });

    const model = createAppsConsoleModel(180, 28);
    model.inventory = 'ready';
    reconcileAppsCollection(model, snapshot(allRows));
    const tui = Bun.stripANSI(renderAppsTui(model));
    expect(tui).toContain('● 1/1 +1◷');
    expect(tui).toContain('2 roles · 1 live · 1 sched');
    expect(tui).toContain('2 missing');
    expect(tui).toContain('2 unknown');
    expect(tui).toContain('2 unexpected');
    expect(tui).toContain('2 retired');

    const plain = renderAppsSnapshot(snapshot(allRows));
    expect(plain).toContain('2 missing');
    expect(plain).toContain('2 unknown');
    expect(plain).toContain('2 unexpected');
    expect(plain).toContain('2 retired');
    expect(plain).toContain('1 sched');
  });

  test('apps top keeps strict descending memory order without re-grouping and status/top enrich with live node activity', async () => {
    const lowA = HostAppRowSchema.parse({
      ...row(0),
      selector: 'suite/app-a/development/web',
      alias: 'app-a',
      process: 'web',
      unit: 'app-a-web.service',
      memoryCurrentBytes: 100 * 1_048_576,
      metricEvidence: {
        ...row(0).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });
    const midB = HostAppRowSchema.parse({
      ...row(1),
      selector: 'suite/app-b/development/worker',
      alias: 'app-b',
      process: 'worker',
      unit: 'app-b-worker.service',
      state: 'stopped',
      memoryCurrentBytes: 300 * 1_048_576,
      metricEvidence: {
        ...row(1).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });
    const highA = HostAppRowSchema.parse({
      ...row(2),
      selector: 'suite/app-a/development/api',
      alias: 'app-a',
      process: 'api',
      unit: 'app-a-api.service',
      memoryCurrentBytes: 500 * 1_048_576,
      metricEvidence: {
        ...row(2).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });

    const snap = snapshot([lowA, midB, highA]);
    const base = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-console-top-'), 'catalog.json'),
    });
    const operator: ReturnType<typeof createHostAppsOperator> = {
      ...base,
      snapshot: async () => snap,
    };

    let activityCalls = 0;
    const readNodeActivity = async () => {
      activityCalls += 1;
      return {
        observedAt: '2026-10-02T13:00:00.000Z',
        activeRuns: [],
        queuedRuns: [],
        pausedUnits: new Map([
          [
            midB.unit ?? 'app-b-worker.service',
            {
              reason: 'run-headroom',
              standId: 'app-b',
              pausedAt: '2026-10-02T12:30:00.000Z',
            },
          ],
        ]),
        activePublications: [],
        appFacts: new Map([
          [
            highA.selector,
            {
              source: 'release',
              productRelease: '3.1.0',
              releaseSha: highA.releaseSha,
              runtime: 'bun 1.4.5',
              activeEnteredAt: '2026-10-02T12:00:00.000Z',
              lastDeployAt: '2026-10-02T11:00:00.000Z',
              lastFailureAt: null,
              lastFailureKind: null,
              ports: [4200],
              routes: ['api.example.invalid'],
            },
          ],
        ]),
      };
    };

    const topOut: string[] = [];
    const topCode = await runHostAppsCli({
      args: ['top'],
      isTTY: false,
      columns: () => 120,
      operator,
      readNodeActivity,
      write: (text) => {
        topOut.push(text);
      },
    });
    expect(topCode).toBe(0);
    expect(activityCalls).toBe(1);
    const topText = topOut.join('');
    expect(topText).not.toContain('▼ app-a');
    expect(topText).toContain('paused');
    expect(topText).toContain('3.1.0');
    const apiPos = topText.indexOf('app-a/api');
    const workerPos = topText.indexOf('app-b/worker');
    const webPos = topText.indexOf('app-a/web');
    expect(apiPos).toBeGreaterThan(-1);
    expect(workerPos).toBeGreaterThan(apiPos);
    expect(webPos).toBeGreaterThan(workerPos);

    const statusOut: string[] = [];
    const statusCode = await runHostAppsCli({
      args: ['status', 'app-a/api'],
      isTTY: false,
      columns: () => 120,
      operator,
      readNodeActivity,
      write: (text) => {
        statusOut.push(text);
      },
    });
    expect(statusCode).toBe(0);
    expect(activityCalls).toBe(2);
    const statusText = statusOut.join('');
    expect(statusText).toContain('Deployed   2h ago');
    expect(statusText).toContain('Ports      4200');
    expect(statusText).toContain('Routes     api.example.invalid');

    // --json skips activity telemetry and keeps exact JSON schema
    const jsonOut: string[] = [];
    const jsonCode = await runHostAppsCli({
      args: ['top', '--json'],
      isTTY: false,
      operator,
      readNodeActivity,
      write: (text) => {
        jsonOut.push(text);
      },
    });
    expect(jsonCode).toBe(0);
    expect(activityCalls).toBe(2);
    expect(
      HostAppsSnapshotSchema.parse(JSON.parse(jsonOut.join(''))).rows[0]?.selector,
    ).toBe(highA.selector);
  });

  test('preserves paused glyph width, detail scrolling bounds, search fold lock, stale activity clearing, and R feed capacity', async () => {
    // 5a: paused role in group inspector keeps 1-cell glyph without clipping memory column
    const pausedA = HostAppRowSchema.parse({
      ...row(0),
      selector: 'suite/pgrp/development/api-service',
      alias: 'pgrp',
      process: 'api-service',
      unit: 'pgrp-api.service',
      state: 'stopped',
      pid: null,
      uptimeMs: null,
      memoryCurrentBytes: 256 * 1_048_576,
      metricEvidence: {
        ...row(0).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });
    const runningB = HostAppRowSchema.parse({
      ...row(1),
      selector: 'suite/pgrp/development/web',
      alias: 'pgrp',
      process: 'web',
      unit: 'pgrp-web.service',
      memoryCurrentBytes: 128 * 1_048_576,
      metricEvidence: {
        ...row(1).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });
    const pausedModel = createAppsConsoleModel(120, 24);
    pausedModel.inventory = 'ready';
    pausedModel.nodeActivity = {
      observedAt: '2026-10-02T13:00:00.000Z',
      activeRuns: [],
      queuedRuns: [],
      pausedUnits: new Map([
        ['pgrp-api.service', { reason: 'run-headroom', standId: 'pgrp', pausedAt: null }],
      ]),
      activePublications: [],
      appFacts: new Map(),
    };
    resizeAppsConsole(pausedModel, 120, 24);
    reconcileAppsCollection(pausedModel, snapshot([pausedA, runningB]));
    const pausedFrame = Bun.stripANSI(renderAppsTui(pausedModel));
    expect(pausedFrame).toContain('‖ api-service');
    expect(pausedFrame).toContain('256 MiB │');

    // 5b: End never blanks help or status, and reaches the last role of a 35-role group
    navigateAppsConsole(pausedModel, { type: 'text', text: '?' });
    navigateAppsConsole(pausedModel, { type: 'key', name: 'end' });
    const helpAtEnd = Bun.stripANSI(renderAppsTui(pausedModel));
    expect(helpAtEnd).toContain('apps list --json');
    expect(helpAtEnd).toContain('KEYBOARD SHORTCUTS');

    navigateAppsConsole(pausedModel, { type: 'key', name: 'escape' });
    navigateAppsConsole(pausedModel, { type: 'key', name: 'down' });
    navigateAppsConsole(pausedModel, { type: 'key', name: 'enter' });
    navigateAppsConsole(pausedModel, { type: 'key', name: 'end' });
    const statusAtEnd = Bun.stripANSI(renderAppsTui(pausedModel));
    expect(statusAtEnd).toContain('App state');

    const manyRoles = Array.from({ length: 35 }, (_, idx) =>
      HostAppRowSchema.parse({
        ...row(idx),
        selector: `suite/huge/development/role-${String(idx).padStart(2, '0')}`,
        alias: 'huge',
        process: `role-${String(idx).padStart(2, '0')}`,
        unit: `huge-role-${idx}.service`,
      }),
    );
    const hugeModel = createAppsConsoleModel(140, 24);
    hugeModel.inventory = 'ready';
    reconcileAppsCollection(hugeModel, snapshot(manyRoles));
    navigateAppsConsole(hugeModel, { type: 'key', name: 'tab' });
    navigateAppsConsole(hugeModel, { type: 'key', name: 'end' });
    const endOffset = hugeModel.detailOffset;
    expect(endOffset).toBeGreaterThan(24);
    const hugeAtEnd = Bun.stripANSI(renderAppsTui(hugeModel));
    expect(hugeAtEnd).toContain('role-34');
    navigateAppsConsole(hugeModel, { type: 'key', name: 'up' });
    expect(hugeModel.detailOffset).toBe(endOffset - 1);

    // 5c: active search (expandAll) does not mutate collapsedGroups on fold keys
    const searchModel = createAppsConsoleModel(140, 24);
    searchModel.inventory = 'ready';
    reconcileAppsCollection(searchModel, snapshot([pausedA, runningB]));
    searchModel.query = 'pgrp';
    reconcileAppsCollection(searchModel);
    navigateAppsConsole(searchModel, { type: 'text', text: ' ' });
    navigateAppsConsole(searchModel, { type: 'key', name: 'left' });
    navigateAppsConsole(searchModel, { type: 'key', name: 'enter' });
    navigateAppsConsole(searchModel, { type: 'key', name: 'down' });
    navigateAppsConsole(searchModel, { type: 'text', text: ' ' });
    expect(searchModel.collapsedGroups.size).toBe(0);

    // 5d: R feed capacity matches syncDimensions with active node activity, and undefined nodeActivity clears stale state
    const activeActivity = {
      observedAt: '2026-10-02T13:00:00.000Z',
      activeRuns: [
        {
          label: 'transient-job',
          kind: 'gate',
          startedAt: '2026-10-02T12:59:00.000Z',
          memoryBytes: null,
          pid: 9999,
        },
      ],
      queuedRuns: [],
      pausedUnits: new Map(),
      activePublications: [],
      appFacts: new Map(),
    };
    const reloadModel = createAppsConsoleModel(140, 24);
    reloadModel.nodeActivity = activeActivity;
    resizeAppsConsole(reloadModel, 140, 24);
    const expectedCapacity = Math.max(1, appsContentHeight(24, true) - 4);
    expect(reloadModel.feed.viewport.capacity).toBe(expectedCapacity);
    navigateAppsConsole(reloadModel, { type: 'text', text: 'R' });
    expect(reloadModel.feed.viewport.capacity).toBe(expectedCapacity);

    let activityTurn = 0;
    const frames: string[] = [];
    const baseOperator = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-console-activity-'), 'catalog.json'),
    });
    const activityOperator = withResidentReadAuthority(
      {
        ...baseOperator,
        snapshot: async () => snapshot([runningB]),
      },
      async () => {
        throw new ResidentNodeReadUnavailableError('absent');
      },
    );
    await runAppsConsole({
      operator: activityOperator,
      write: (text) => {
        frames.push(Bun.stripANSI(text));
      },
      columns: () => 140,
      rows: () => 24,
      readKey: () => null,
      refreshMs: 15,
      maxRefreshes: 2,
      readNodeActivity: async () => {
        activityTurn += 1;
        return activityTurn === 1 ? activeActivity : undefined;
      },
    });
    const combinedFrames = frames.filter((frame) => frame.includes('DEVKIT APPS'));
    expect(combinedFrames.some((frame) => frame.includes('transient-job'))).toBe(true);
    const lastFrame = combinedFrames[combinedFrames.length - 1] ?? '';
    expect(lastFrame).not.toContain('transient-job');
    expect(lastFrame).not.toContain('▸ NOW');
  });

  test('hides completed oneshots by default, keeps failed/active oneshots visible, toggles via o, and preserves --json rows verbatim', async () => {
    const mkDaemon = (idx: number, proc: string, cpu: number, memMb: number) =>
      HostAppRowSchema.parse({
        ...row(idx),
        selector: `suite/chat/development/${proc}`,
        alias: 'chat',
        process: proc,
        unit: `chat-${proc}.service`,
        cpuPercent: cpu,
        memoryCurrentBytes: memMb * 1_048_576,
        memoryLimitBytes: 512 * 1_048_576,
        restarts: 0,
        metricEvidence: {
          ...row(idx).metricEvidence,
          cpuPercent: measuredEvidence(1_000),
          memoryCurrentBytes: measuredEvidence(),
          memoryLimitBytes: measuredEvidence(),
        },
      });
    const d1 = mkDaemon(0, 'backend', 1.0, 128);
    const d2 = mkDaemon(1, 'bench', 2.5, 128);
    const d3 = mkDaemon(2, 'dm', 4.0, 128);
    const d4 = mkDaemon(3, 'frontend', 5.0, 128);
    const doneMigrate = HostAppRowSchema.parse({
      ...row(4),
      selector: 'suite/chat/development/db-migrate',
      alias: 'chat',
      process: 'db-migrate',
      unit: 'chat-db-migrate.service',
      state: 'running',
      pid: null,
      cpuPercent: null,
      memoryCurrentBytes: 4_096,
      memoryLimitBytes: null,
      metricEvidence: {
        ...row(4).metricEvidence,
        memoryCurrentBytes: measuredEvidence(),
      },
    });
    const doneClean = HostAppRowSchema.parse({
      ...row(5),
      selector: 'suite/chat/development/frontend-clean',
      alias: 'chat',
      process: 'frontend-clean',
      unit: 'chat-frontend-clean.service',
      state: 'running',
      pid: null,
      cpuPercent: null,
      memoryCurrentBytes: null,
      memoryLimitBytes: null,
    });
    const failedJob = HostAppRowSchema.parse({
      ...row(6),
      selector: 'suite/jobs/development/broken-seed',
      alias: 'jobs',
      process: 'broken-seed',
      unit: 'jobs-broken-seed.service',
      state: 'failed',
      pid: null,
      uptimeMs: null,
      incident: 'exit-code/not-restarting',
    });
    const runningJob = HostAppRowSchema.parse({
      ...row(7),
      selector: 'suite/jobs/development/live-seed',
      alias: 'jobs',
      process: 'live-seed',
      unit: 'jobs-live-seed.service',
      state: 'running',
      pid: 3333,
    });

    const activity = {
      observedAt: '2026-10-02T13:00:00.000Z',
      activeRuns: [],
      queuedRuns: [],
      pausedUnits: new Map(),
      activePublications: [],
      appFacts: new Map([
        [
          doneMigrate.selector,
          {
            source: 'dev-stand',
            productRelease: null,
            releaseSha: null,
            runtime: 'bun 1.4.5',
            activeEnteredAt: '2026-10-02T11:00:00.000Z',
            lastDeployAt: null,
            lastFailureAt: null,
            lastFailureKind: null,
            ports: [],
            routes: [],
            unitActiveState: 'active',
            unitSubState: 'exited',
          },
        ],
        [
          doneClean.selector,
          {
            source: 'dev-stand',
            productRelease: null,
            releaseSha: null,
            runtime: 'rm',
            activeEnteredAt: '2026-10-02T11:00:00.000Z',
            lastDeployAt: null,
            lastFailureAt: null,
            lastFailureKind: null,
            ports: [],
            routes: [],
            unitActiveState: 'active',
            unitSubState: 'exited',
          },
        ],
      ]),
      unitStates: new Map([
        ['chat-db-migrate.service', { activeState: 'active', subState: 'exited' }],
        ['chat-frontend-clean.service', { activeState: 'active', subState: 'exited' }],
        ['jobs-broken-seed.service', { activeState: 'failed', subState: 'failed' }],
        ['jobs-live-seed.service', { activeState: 'active', subState: 'running' }],
      ]),
    };

    const allRows = [d1, d2, d3, d4, doneMigrate, doneClean, failedJob, runningJob];
    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    model.nodeActivity = activity;
    reconcileAppsCollection(model, snapshot(allRows));

    // Default TUI hides completed oneshots, keeps exact 4-role denominators, keeps failed & actively running jobs visible
    const hiddenFrame = Bun.stripANSI(renderAppsTui(model));
    expect(hiddenFrame).toContain('4 roles');
    expect(hiddenFrame).toContain('● 4/4');
    expect(hiddenFrame).not.toContain('● 4/4 +2✓');
    expect(hiddenFrame).toContain('12.5%');
    expect(hiddenFrame).not.toContain('≥12.5%');
    expect(hiddenFrame).toContain('512 MiB');
    expect(hiddenFrame).not.toContain('≥512 MiB');
    expect(hiddenFrame).toContain('512 MiB / 2.0 GiB');
    expect(hiddenFrame).toContain('25%');
    expect(hiddenFrame).toContain('Init jobs  2 done · press o to show');
    expect(hiddenFrame).toContain('✓ db-migrate, frontend-clean');
    expect(hiddenFrame).toContain('broken-seed');
    expect(hiddenFrame).toContain('live-seed');
    expect(hiddenFrame).toContain('2 init hidden');

    // Toggle `o` shows them in the table, and `o` again hides them cleanly
    navigateAppsConsole(model, { type: 'text', text: 'o' });
    const shownFrame = Bun.stripANSI(renderAppsTui(model));
    expect(shownFrame).toContain('6 roles');
    expect(shownFrame).toContain('● 4/4 +2✓');
    expect(shownFrame).toContain('✓ done');
    navigateAppsConsole(model, { type: 'text', text: 'o' });
    expect(model.showCompletedJobs).toBe(false);
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('4 roles');

    // Empty-state when ONLY completed oneshots exist instructs the operator to press `o`
    const onlyDoneModel = createAppsConsoleModel(120, 24);
    onlyDoneModel.inventory = 'ready';
    onlyDoneModel.nodeActivity = activity;
    reconcileAppsCollection(onlyDoneModel, snapshot([doneMigrate, doneClean]));
    const emptyDoneFrame = Bun.stripANSI(renderAppsTui(onlyDoneModel));
    expect(emptyDoneFrame).toContain('2 completed init jobs hidden · press o to show');
    navigateAppsConsole(onlyDoneModel, { type: 'text', text: 'o' });
    expect(Bun.stripANSI(renderAppsTui(onlyDoneModel))).toContain('db-migrate');

    // Static CLI list hides completed oneshots, status still inspects one directly, --json preserves all rows verbatim
    const base = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-oneshot-cli-'), 'catalog.json'),
    });
    const operator: ReturnType<typeof createHostAppsOperator> = {
      ...base,
      snapshot: async () => snapshot(allRows),
    };
    const listOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['list'],
        isTTY: false,
        columns: () => 120,
        operator,
        readNodeActivity: async () => activity,
        write: (text) => {
          listOut.push(text);
        },
      }),
    ).toBe(0);
    const listText = listOut.join('');
    expect(listText).not.toMatch(/[\u2500-\u257f]/);
    expect(listText).toContain('2 init hidden');
    expect(listText).toContain('chat/backend\trunning\t');
    expect(listText).toContain('chat/frontend\trunning\t');
    expect(listText).toContain('12.5%');
    expect(listText).not.toContain('≥12.5%');
    expect(listText).not.toContain('db-migrate');
    expect(listText).toContain('broken-seed');
    expect(listText).toContain('live-seed');

    const statusOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['status', 'chat/db-migrate'],
        isTTY: false,
        columns: () => 120,
        operator,
        readNodeActivity: async () => activity,
        write: (text) => {
          statusOut.push(text);
        },
      }),
    ).toBe(0);
    expect(statusOut.join('')).toContain('chat/db-migrate');
    expect(statusOut.join('')).toContain('1 done');

    const jsonOut: string[] = [];
    expect(
      await runHostAppsCli({
        args: ['list', '--json'],
        isTTY: false,
        operator,
        readNodeActivity: async () => activity,
        write: (text) => {
          jsonOut.push(text);
        },
      }),
    ).toBe(0);
    const parsedJson = HostAppsSnapshotSchema.parse(JSON.parse(jsonOut.join('')));
    expect(parsedJson.rows).toHaveLength(allRows.length);
    expect(parsedJson.rows.map((entry) => entry.selector)).toContain(
      doneMigrate.selector,
    );
    expect(parsedJson.rows.map((entry) => entry.selector)).toContain(doneClean.selector);
  });

  test('supports confirmed stop (s), start (u), and restart (r) on groups and single processes while preserving catalog restart', async () => {
    /* A stand's rows carry its project; the console groups a project's stands as one. */
    const schoolBackend = HostAppRowSchema.parse({
      ...row(0),
      identity: { ...row(0).identity, projectId: 'school-app' },
      management: 'declared',
      selector: 'suite/school/development/backend',
      alias: 'school-app',
      process: 'backend',
      unit: 'school-app-backend.service',
      releaseSha: '0'.repeat(40),
      state: 'running',
    });
    const schoolFrontend = HostAppRowSchema.parse({
      ...row(1),
      identity: { ...row(1).identity, projectId: 'school-app' },
      management: 'declared',
      selector: 'suite/school/development/frontend',
      alias: 'school-app',
      process: 'frontend',
      unit: 'school-app-frontend.service',
      releaseSha: '0'.repeat(40),
      state: 'running',
    });
    const stoppedBot = HostAppRowSchema.parse({
      ...row(2),
      identity: { ...row(2).identity, projectId: 'solo-bot' },
      management: 'declared',
      selector: 'suite/bot/development/bot',
      alias: 'solo-bot',
      process: 'bot',
      unit: 'solo-bot.service',
      releaseSha: '0'.repeat(40),
      state: 'stopped',
      pid: null,
      uptimeMs: null,
    });
    const catalogApi = HostAppRowSchema.parse({
      ...row(3),
      selector: 'suite/catalog/production/api',
      alias: 'catalog-api',
      process: 'api',
      unit: 'catalog-api.service',
      releaseSha: 'a'.repeat(40),
      state: 'running',
    });

    // 1. Group header navigation: s stop confirmation, n cancel, u refusal when already running, r restart confirmation
    const model = createAppsConsoleModel(160, 28);
    model.inventory = 'ready';
    reconcileAppsCollection(
      model,
      snapshot([schoolBackend, schoolFrontend, stoppedBot, catalogApi]),
    );
    expect(model.collection.selectedKey).toBe('group:school-app');

    const initialTui = Bun.stripANSI(renderAppsTui(model));
    expect(initialTui).toContain('s stop');
    expect(initialTui).toContain('u start');
    expect(initialTui).toContain('r restart');

    // Negative control: starting an already-running group refuses without opening confirm
    navigateAppsConsole(model, { type: 'text', text: 'u' });
    expect(model.operation.status).toBe('idle');
    expect(model.message).toContain('school-app is already running');

    // Pressing `s` on running group opens confirmation naming group + roles; `n` cancels cleanly
    navigateAppsConsole(model, { type: 'text', text: 's' });
    expect(model.operation.status).toBe('confirming');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain(
      'Stop school-app (2 processes: backend, frontend)?',
    );
    navigateAppsConsole(model, { type: 'text', text: 'n' });
    expect(model.operation.status).toBe('idle');

    // Pressing `r` on group opens restart confirmation naming group + roles
    navigateAppsConsole(model, { type: 'text', text: 'r' });
    expect(model.operation.status).toBe('confirming');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain(
      'Restart school-app (2 processes: backend, frontend)?',
    );
    navigateAppsConsole(model, { type: 'key', name: 'escape' });
    expect(model.operation.status).toBe('idle');

    // Move to stopped single row (`solo-bot/bot`): `s` refuses cleanly; `u` opens start confirmation
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    navigateAppsConsole(model, { type: 'key', name: 'down' });
    expect(model.collection.selectedKey).toBe(stoppedBot.selector);
    navigateAppsConsole(model, { type: 'text', text: 's' });
    expect(model.operation.status).toBe('idle');
    expect(model.message).toContain('solo-bot/bot is already stopped');
    navigateAppsConsole(model, { type: 'text', text: 'u' });
    expect(model.operation.status).toBe('confirming');
    expect(Bun.stripANSI(renderAppsTui(model))).toContain('Start solo-bot/bot?');

    // 2. End-to-end runAppsConsole execution: group stop, group restart, stopped row start, DEV-stand restart, and catalog restart preservation
    const calls: Array<{ action: string; units: readonly string[] }> = [];
    const operatorRestarts: string[] = [];
    let schoolStopped = false;
    let botStarted = false;
    let snapshotReads = 0;
    const base = createHostAppsOperator({
      catalogFile: absentPath(await tempRoot('apps-console-ctrl-'), 'catalog.json'),
    });
    const operator = withResidentReadAuthority(
      {
        ...base,
        async snapshot() {
          snapshotReads += 1;
          return snapshot([
            schoolStopped
              ? HostAppRowSchema.parse({
                  ...schoolBackend,
                  state: 'stopped',
                  pid: null,
                  uptimeMs: null,
                })
              : schoolBackend,
            schoolStopped
              ? HostAppRowSchema.parse({
                  ...schoolFrontend,
                  state: 'stopped',
                  pid: null,
                  uptimeMs: null,
                })
              : schoolFrontend,
            botStarted
              ? HostAppRowSchema.parse({ ...stoppedBot, state: 'running', pid: 4001 })
              : stoppedBot,
            catalogApi,
          ]);
        },
        async restart(selector) {
          operatorRestarts.push(selector);
          return HostAppsRestartResultSchema.parse({ status: 'restarted' });
        },
      },
      async () => {
        throw new ResidentNodeReadUnavailableError('absent');
      },
    );

    // 2a. Group stop (s + y) + group restart (r + y) + stopped single row start (u + y)
    const runSequence = async (keys: string[], stopWhen: () => boolean) => {
      let seenReady = false;
      const queue = [...keys];
      return runAppsConsole({
        operator,
        write: (chunk) => {
          if (Bun.stripANSI(chunk).includes('school-app')) seenReady = true;
        },
        columns: () => 160,
        rows: () => 28,
        refreshMs: 500,
        maxRefreshes: 20,
        readKey: () => {
          if (!seenReady) return null;
          if (queue.length > 0) return queue.shift() ?? null;
          return stopWhen() ? 'q' : null;
        },
        controlUnits: async ({ action, units }) => {
          calls.push({ action, units });
          if (action === 'stop' && units.includes('school-app-backend.service')) {
            schoolStopped = true;
          }
          if (action === 'start' && units.includes('solo-bot.service')) {
            botStarted = true;
          }
          return { status: 'ok' };
        },
      });
    };

    const readsBeforeStop = snapshotReads;
    expect(
      await runSequence(
        ['s', 'y'],
        () => calls.length >= 1 && snapshotReads >= readsBeforeStop + 2,
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      action: 'stop',
      units: ['school-app-backend.service', 'school-app-frontend.service'],
    });

    // Stopped group can now be started with `u` + `y`
    expect(await runSequence(['u', 'y'], () => calls.length >= 2)).toBe(0);
    expect(calls[1]).toEqual({
      action: 'start',
      units: ['school-app-backend.service', 'school-app-frontend.service'],
    });
    schoolStopped = false;

    // Group restart with `r` + `y`
    expect(await runSequence(['r', 'y'], () => calls.length >= 3)).toBe(0);
    expect(calls[2]).toEqual({
      action: 'restart',
      units: ['school-app-backend.service', 'school-app-frontend.service'],
    });

    // Single DEV-stand role restart (`j` -> backend, `r`, `y`) uses controlUnits
    expect(await runSequence(['j', 'r', 'y'], () => calls.length >= 4)).toBe(0);
    expect(calls[3]).toEqual({
      action: 'restart',
      units: ['school-app-backend.service'],
    });

    // Single stopped row (`j`x3 -> solo-bot/bot, `u`, `y`) uses controlUnits start
    expect(await runSequence(['j', 'j', 'j', 'u', 'y'], () => calls.length >= 5)).toBe(0);
    expect(calls[4]).toEqual({
      action: 'start',
      units: ['solo-bot.service'],
    });

    // Single catalog-backed row (`j`x4 -> catalog-api/api, `r`, `y`) preserves canonical operator.restart
    expect(
      await runSequence(
        ['j', 'j', 'j', 'j', 'r', 'y'],
        () => operatorRestarts.length >= 1,
      ),
    ).toBe(0);
    expect(operatorRestarts).toEqual([catalogApi.selector]);
    expect(calls).toHaveLength(5);

    // 3. Fail-closed infrastructure unit and invalid unit name refusal (never invokes systemctl/launchctl)
    const linuxController = createDefaultAppsUnitController('linux');
    for (const forbidden of [
      'stitchdevkit-node-read.service',
      'stitchwire.service',
      'systemd-journald.service',
      '../etc/passwd',
      'bad unit.service',
    ]) {
      const result = await linuxController({ action: 'stop', units: [forbidden] });
      expect(result.status).toBe('failed');
      expect(result.detail).toContain('Refused');
    }
    const darwinController = createDefaultAppsUnitController('darwin');
    const darwinForbidden = await darwinController({
      action: 'stop',
      units: ['com.stitchdevkit.node-read.plist'],
    });
    expect(darwinForbidden.status).toBe('failed');
    expect(darwinForbidden.detail).toContain('Refused');
  });
});
