import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcessSync } from '../../../../test/fixtures/run-process.ts';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runAppsConsole } from '../src/apps/console.ts';
import {
  appendAppsFeed,
  createAppsConsoleModel,
  reconcileAppsCollection,
  reconcileAppsEvidence,
  resizeAppsConsole,
} from '../src/apps/console-model.ts';
import { navigateAppsConsole } from '../src/apps/console-navigation.ts';
import { renderAppsSnapshot } from '../src/apps/presenters.ts';
import { withResidentReadAuthority } from '../src/apps/resident-authority.ts';
import {
  createTerminalKeyDecoder,
  ESCAPE_TIMEOUT_MS,
} from '../src/apps/terminal-keys.ts';
import { renderAppsTui } from '../src/apps/tui.ts';
import { HostAppRowSchema, HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { HostAppsRestartResultSchema } from '../src/host-apps/contract-events.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { ResidentNodeReadUnavailableError } from '../src/node/resident/socket-frame.ts';
import { manualEscapeClock } from './fixtures/manual-escape-clock.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const ZHE = String.fromCodePoint(0x0416);
const HAN = String.fromCodePoint(0x754c);

const tempRoot = temporaryRoots();

function row(index: number) {
  return HostAppRowSchema.parse({
    identity: {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'terminal',
      environment: 'development',
      targetId: `p${index}`,
    },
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
    schema: 'host-apps-snapshot/v3',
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
    expect(renderAppsSnapshot(snapshot([hostile]))).not.toContain('\u001b');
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
});
