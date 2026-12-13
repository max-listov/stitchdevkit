import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import {
  createDefaultTargetJournalQuery,
  type JournalJsonEntry,
  type QueryTargetJournal,
} from '../src/node/logs/target-log-journal.ts';
import { readNodeTargetLog } from '../src/node/logs/target-log-read.ts';
import { readFileTargetLogPage } from '../src/node/logs/target-log-resolve.ts';
import { readTargetLog } from '../src/node/read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-dispatch.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';

const tempRoot = temporaryRoots();
const SAMPLE_SHA = 'a'.repeat(40);
const NOW_ISO = '2026-12-09T10:00:00.000Z';

async function createCatalogFixture(root: string, unit = 'shop-api.service') {
  const stateRoot = path.join(root, 'apps');
  await mkdir(stateRoot, { recursive: true });
  const catalogFile = path.join(stateRoot, 'catalog.json');
  const catalog = HostAppsCatalogSchema.parse({
    schema: 'host-apps-catalog/v1',
    revision: 1,
    deployments: [
      {
        identity: {
          schemaVersion: 1,
          projectId: 'shop',
          deploymentId: 'primary',
          environment: 'production',
        },
        repositoryId: 'example/shop',
        releaseSha: SAMPLE_SHA,
        runtimeRoot: path.join(root, 'srv', 'shop'),
        targets: [
          {
            id: 'api',
            kind: 'systemd',
            unit,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 50 },
            operator: { app: 'shop', process: 'api', log: { kind: 'journal' } },
          },
        ],
        routes: [],
        releases: [{ releaseSha: SAMPLE_SHA, targets: [] }],
        ownedSystemdTargets: [],
        registeredAt: NOW_ISO,
      },
    ],
  });
  await writeFile(catalogFile, `${JSON.stringify(catalog)}\n`);
  return catalogFile;
}

function makeFakeJournal(initial: JournalJsonEntry[]): {
  entries: JournalJsonEntry[];
  query: QueryTargetJournal;
} {
  const entries = [...initial];
  const query: QueryTargetJournal = async (req) => {
    if (req.cursor !== undefined) {
      const idx = entries.findIndex((entry) => entry.cursor === req.cursor);
      if (idx < 0) {
        // Real journalctl exits 0 returning oldest available entry when anchor cursor was rotated out.
        return {
          status: 'ok',
          entries: entries.slice(0, req.lines),
        };
      }
      if (req.reverse) {
        const start = Math.max(0, idx - req.lines + 1);
        return { status: 'ok', entries: entries.slice(start, idx + 1).reverse() };
      }
      return { status: 'ok', entries: entries.slice(idx, idx + req.lines) };
    }
    if (req.reverse) {
      return { status: 'ok', entries: entries.slice(-req.lines).reverse() };
    }
    return { status: 'ok', entries: entries.slice(0, req.lines) };
  };
  return { entries, query };
}

function entry(index: number, message: string): JournalJsonEntry {
  return {
    cursor: `s=0123456789abcdef;i=${index};b=boot1;m=${index * 1000};t=1796810400000000`,
    realtimeTimestampUsec: String(1_796_810_400_000_000 + index * 1_000_000),
    stream: index % 2 === 0 ? 'stdout' : 'stderr',
    priority: index % 2 === 0 ? 6 : 3,
    pid: 4242,
    message,
  };
}

describe('node-target-log-read stateless cursors, rotation, budgets and target isolation', () => {
  test('stateless cursor survives service restart, traverses older/newer, and detects rotation and unit rebind', async () => {
    const root = await tempRoot('devkit-target-log-');
    const catalogFile = await createCatalogFixture(root, 'shop-api.service');
    const fake = makeFakeJournal([
      entry(1, 'line-1'),
      entry(2, 'line-2'),
      entry(3, 'line-3'),
      entry(4, 'line-4'),
    ]);

    const buildClient = (targetCatalog: string) => {
      const handlers: ResidentNodeReadHandlers = {
        snapshot: async () => ({}),
        failures: async () => ({}),
        targets: async () => ({}),
        observations: async () => ({}),
        plane: async () => ({}),
        ports: async () => ({}),
        routes: async () => ({}),
        databases: async () => ({}),
        receipt: async () => ({}),
        log: async () => ({}),
        nodeTargetLog: (input, opts) =>
          readNodeTargetLog(input, {
            catalogFile: targetCatalog,
            queryJournal: fake.query,
            pollIntervalMs: 25,
            signal: opts?.signal,
          }),
      };
      const processRequest = createResidentNodeReadProcessor({ handlers });
      return {
        processRequest,
        client: createNodeReadOnlyClient({
          delivery: (req) => processRequest(null, req),
        }),
      };
    };

    const instance1 = buildClient(catalogFile);
    const selector = {
      deployment: {
        projectId: 'shop',
        deploymentId: 'primary',
        environment: 'production',
      },
      role: 'api',
    };

    /* Tail last 2 lines -> lines 3 & 4 */
    const tail = await readTargetLog(instance1.client, {
      target: selector,
      from: 'tail',
      limit: 2,
    });
    expect(tail.status).toBe('ok');
    if (tail.status !== 'ok') return;
    expect(tail.data.status).toBe('lines');
    expect(tail.data.lines.map((l) => l.message)).toEqual(['line-3', 'line-4']);
    expect(tail.data.olderCursor?.startsWith('tl1_')).toBe(true);
    expect(tail.data.newerCursor?.startsWith('tl1_')).toBe(true);

    /* Simulate service restart (brand-new processor & client with zero shared memory). */
    const instance2 = buildClient(catalogFile);

    /* Walk older using stateless olderCursor from before restart -> lines 1 & 2 */
    const older = await readTargetLog(instance2.client, {
      target: selector,
      cursor: tail.data.olderCursor ?? undefined,
      direction: 'older',
      limit: 2,
    });
    expect(older.status).toBe('ok');
    if (older.status === 'ok') {
      expect(older.data.status).toBe('lines');
      expect(older.data.lines.map((l) => l.message)).toEqual(['line-1', 'line-2']);
    }

    /* Append new entry while walking newer with waitMs after restart -> line 5 */
    const livePromise = readTargetLog(instance2.client, {
      target: selector,
      cursor: tail.data.newerCursor ?? undefined,
      direction: 'newer',
      limit: 5,
      waitMs: 1_500,
    });
    await Promise.resolve();
    fake.entries.push(entry(5, 'line-5-live'));
    const newer = await livePromise;
    expect(newer.status).toBe('ok');
    if (newer.status === 'ok') {
      expect(newer.data.status).toBe('lines');
      expect(newer.data.lines.map((l) => l.message)).toEqual(['line-5-live']);
    }

    /* Rotate journal (drop entries 1..4 so olderCursor is gone) -> gap: journal-rotated! */
    fake.entries.splice(0, 4);
    const rotated = await readTargetLog(instance2.client, {
      target: selector,
      cursor: tail.data.olderCursor ?? undefined,
      direction: 'newer',
      limit: 5,
    });
    expect(rotated.status).toBe('ok');
    if (rotated.status === 'ok') {
      expect(rotated.data.status).toBe('gap');
      expect(rotated.data.gap?.reason).toBe('journal-rotated');
    }

    /* Rebind the role to a different systemd unit -> gap: unit-rebound! */
    const reboundCatalog = await createCatalogFixture(root, 'shop-api-v2.service');
    const instance3 = buildClient(reboundCatalog);
    const rebound = await readTargetLog(instance3.client, {
      target: selector,
      cursor: tail.data.newerCursor ?? undefined,
      direction: 'newer',
    });
    expect(rebound.status).toBe('ok');
    if (rebound.status === 'ok') {
      expect(rebound.data.status).toBe('gap');
      expect(rebound.data.gap?.reason).toBe('unit-rebound');
    }

    /* Foreign undeclared unit -> not-found (never leaks arbitrary host logs!). */
    const foreign = await readTargetLog(instance2.client, {
      target: { unit: 'sshd.service' },
      from: 'tail',
    });
    expect(foreign.status).toBe('ok');
    if (foreign.status === 'ok') {
      expect(foreign.data.status).toBe('not-found');
      expect(foreign.data.lines).toEqual([]);
    }

    /* Unknown request field echoed in ignoredFields. */
    const withExtra = await instance2.processRequest(null, {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'node-target-log-read',
      target: { unit: 'sshd.service' },
      futureLogOption: 'yes',
    });
    expect(withExtra.status).toBe('ok');
    if (withExtra.status === 'ok' && withExtra.operation === 'node-target-log-read') {
      expect(withExtra.result.ignoredFields).toEqual(['futureLogOption']);
    }
  });

  for (const storage of ['journal', 'file']) {
    test(`${storage} pages stay adjacent in both directions when only two lines fit`, async () => {
      const root = await tempRoot('target-log-adjacent-');
      const messages = Array.from({ length: 7 }, (_, index) =>
        String(index).repeat(1000),
      );
      const catalogFile = await createCatalogFixture(root);
      const fake = makeFakeJournal(
        messages.map((message, index) => entry(index, message)),
      );
      const logPath = path.join(root, 'shop.log');
      await writeFile(logPath, `${messages.join('\n')}\n`);
      const read = (input: {
        from?: 'head' | 'tail';
        cursor?: string;
        direction?: 'older' | 'newer';
      }) => {
        const request = { ...input, limit: 10, maxBytes: 2400 };
        return storage === 'journal'
          ? readNodeTargetLog(
              { target: { unit: 'shop-api.service' }, ...request },
              { catalogFile, queryJournal: fake.query },
            )
          : readFileTargetLogPage({
              binding: { unit: 'com.stitchdevkit.dev.shop-api', namespace: null },
              logPath,
              ...request,
            });
      };
      const directions: ('older' | 'newer')[] = ['older', 'newer'];
      for (const direction of directions) {
        const older = direction === 'older';
        let page = await read({ from: older ? 'tail' : 'head' });
        const seen: string[] = [];
        for (const count of [2, 2, 2, 1]) {
          expect(page.lines).toHaveLength(count);
          expect(page.returnedBytes).toBe(count * 1000);
          expect(page.omittedBytes).toBe((messages.length - seen.length - count) * 1000);
          expect(page.lines.every((line) => !line.truncated)).toBe(true);
          const batch = page.lines.map((line) => line.message);
          if (older) seen.unshift(...batch);
          else seen.push(...batch);
          const cursor = older ? page.olderCursor : page.newerCursor;
          if (!cursor) throw new Error('missing adjacent cursor');
          page = await read({ direction, cursor });
        }
        expect(page.status).toBe('idle');
        expect(seen).toEqual(messages);
      }
    });
  }

  test('enforces maxBytes budget with omittedBytes and single-line truncation', async () => {
    const root = await tempRoot('devkit-target-log-budget-');
    const catalogFile = await createCatalogFixture(root, 'shop-api.service');
    const fake = makeFakeJournal([
      entry(1, 'A'.repeat(40)),
      entry(2, 'B'.repeat(40)),
      entry(3, 'C'.repeat(40)),
    ]);

    /* Budget of 50 bytes keeps line 1 (40 B) and omits lines 2 & 3 (80 B). */
    const multi = await readNodeTargetLog(
      {
        target: { unit: 'shop-api.service' },
        from: 'head',
        limit: 10,
        maxBytes: 50,
      },
      { catalogFile, queryJournal: fake.query },
    );
    expect(multi.status).toBe('lines');
    expect(multi.lines).toHaveLength(1);
    expect(multi.lines[0]?.truncated).toBe(false);
    expect(multi.returnedBytes).toBe(40);
    expect(multi.omittedBytes).toBe(80);

    /* Budget of 10 bytes truncates even the first line and accounts dropped bytes in omittedBytes. */
    const singleTrunc = await readNodeTargetLog(
      {
        target: { unit: 'shop-api.service' },
        from: 'head',
        limit: 10,
        maxBytes: 10,
      },
      { catalogFile, queryJournal: fake.query },
    );
    expect(singleTrunc.status).toBe('lines');
    expect(singleTrunc.lines).toHaveLength(1);
    expect(singleTrunc.lines[0]?.truncated).toBe(true);
    expect(singleTrunc.returnedBytes).toBe(10);
    expect(singleTrunc.omittedBytes).toBe(110);
    fake.entries.push(entry(4, 'x🙂'));
    const unicode = await readNodeTargetLog(
      { target: { unit: 'shop-api.service' }, from: 'tail', limit: 1, maxBytes: 3 },
      { catalogFile, queryJournal: fake.query },
    );
    expect(unicode.lines[0]).toMatchObject({ message: 'x', truncated: true });
    expect(unicode.returnedBytes).toBe(1);
    expect(unicode.omittedBytes).toBe(4);
  });

  test('cursor + since avoids mutually exclusive journalctl flags and behaves identically on Linux and macOS', async () => {
    const root = await tempRoot('devkit-target-log-cursor-since-');
    const catalogFile = await createCatalogFixture(root, 'shop-api.service');
    const now = new Date('2026-12-11T12:00:00.000Z');
    const sinceMs = Date.parse('2026-12-11T11:00:00.000Z');
    const rawRecords = [
      { idx: 1, iso: '2026-12-11T10:30:00.000Z', message: 'line-1-before-window' },
      { idx: 2, iso: '2026-12-11T10:59:00.000Z', message: 'line-2-before-window' },
      { idx: 3, iso: '2026-12-11T11:10:00.000Z', message: 'line-3-inside-window' },
      { idx: 4, iso: '2026-12-11T11:30:00.000Z', message: 'line-4-inside-window' },
      { idx: 5, iso: '2026-12-11T11:50:00.000Z', message: 'line-5-inside-window' },
    ];
    const journalRows = rawRecords.map((row) => ({
      __CURSOR: `s=abc;i=${row.idx};b=boot1;m=${row.idx * 1000};t=${Date.parse(row.iso) * 1000}`,
      __REALTIME_TIMESTAMP: String(Date.parse(row.iso) * 1000),
      _TRANSPORT: 'stdout',
      PRIORITY: '6',
      _PID: '4242',
      MESSAGE: row.message,
      ms: Date.parse(row.iso),
    }));

    const seenArgs: string[][] = [];
    const journalctlCapture: StageCapture = async (command) => {
      seenArgs.push([...command.args]);
      const hasSince = command.args.some(
        (arg) => arg === '--since' || arg.startsWith('--since='),
      );
      const hasCursor = command.args.some(
        (arg) =>
          arg === '--cursor' ||
          arg.startsWith('--cursor=') ||
          arg === '--after-cursor' ||
          arg.startsWith('--after-cursor='),
      );
      if (hasSince && hasCursor) {
        return {
          exitCode: 1,
          signal: null,
          stdout: '',
          stderr:
            'Please specify only one of --since=, --cursor=, --cursor-file=, and --after-cursor=.\n',
        };
      }
      const reverse = command.args.includes('--reverse');
      const linesFlagIndex = command.args.indexOf('--lines');
      const requestedLines =
        linesFlagIndex >= 0 ? Number(command.args[linesFlagIndex + 1] ?? '100') : 100;
      const cursorArg = command.args.find((arg) => arg.startsWith('--cursor='));
      const afterCursorIndex = command.args.indexOf('--after-cursor');
      let rows = [...journalRows];
      if (cursorArg !== undefined) {
        const token = cursorArg.slice('--cursor='.length);
        const anchorIndex = rows.findIndex((row) => row.__CURSOR === token);
        rows =
          anchorIndex < 0
            ? []
            : reverse
              ? rows
                  .slice(0, anchorIndex + 1)
                  .reverse()
                  .slice(0, requestedLines)
              : rows.slice(anchorIndex, anchorIndex + requestedLines);
      } else if (afterCursorIndex >= 0) {
        const token = command.args[afterCursorIndex + 1] ?? '';
        const anchorIndex = rows.findIndex((row) => row.__CURSOR === token);
        rows =
          anchorIndex < 0
            ? []
            : rows.slice(anchorIndex + 1, anchorIndex + 1 + requestedLines);
      } else {
        if (hasSince) {
          rows = rows.filter((row) => row.ms >= sinceMs);
        }
        rows = reverse
          ? rows.reverse().slice(0, requestedLines)
          : rows.slice(-requestedLines);
      }
      const stdout = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
      return { exitCode: 0, signal: null, stdout, stderr: '' };
    };

    const queryJournal = createDefaultTargetJournalQuery(journalctlCapture);
    const linuxPage1 = await readNodeTargetLog(
      { target: { unit: 'shop-api.service' }, from: 'tail', since: '1h', limit: 2 },
      { catalogFile, queryJournal, now: () => now },
    );
    expect(linuxPage1.status).toBe('lines');
    expect(linuxPage1.lines.map((line) => line.message)).toEqual([
      'line-4-inside-window',
      'line-5-inside-window',
    ]);
    expect(seenArgs[0]?.some((arg) => arg.startsWith('--since='))).toBe(true);
    expect(seenArgs[0]?.some((arg) => arg.startsWith('--cursor='))).toBe(false);

    const linuxPage2 = await readNodeTargetLog(
      {
        target: { unit: 'shop-api.service' },
        cursor: linuxPage1.olderCursor ?? undefined,
        direction: 'older',
        since: '1h',
        limit: 2,
      },
      { catalogFile, queryJournal, now: () => now },
    );
    expect(linuxPage2.status).toBe('lines');
    expect(linuxPage2.lines.map((line) => line.message)).toEqual([
      'line-3-inside-window',
    ]);
    expect(seenArgs[1]?.some((arg) => arg.startsWith('--cursor='))).toBe(true);
    expect(seenArgs[1]?.some((arg) => arg.startsWith('--since='))).toBe(false);

    const linuxPage3 = await readNodeTargetLog(
      {
        target: { unit: 'shop-api.service' },
        cursor: linuxPage2.olderCursor ?? undefined,
        direction: 'older',
        since: '1h',
        limit: 2,
      },
      { catalogFile, queryJournal, now: () => now },
    );
    expect(linuxPage3.status).toBe('idle');
    expect(linuxPage3.lines).toEqual([]);
    expect(linuxPage3.olderCursor).toBe(linuxPage2.olderCursor);

    const linuxNewerMatch = await readNodeTargetLog(
      {
        target: { unit: 'shop-api.service' },
        cursor: linuxPage2.newerCursor ?? undefined,
        direction: 'newer',
        since: '1h',
        match: 'line-5',
        limit: 2,
      },
      { catalogFile, queryJournal, now: () => now },
    );
    expect(linuxNewerMatch.status).toBe('lines');
    expect(linuxNewerMatch.lines.map((line) => line.message)).toEqual([
      'line-5-inside-window',
    ]);

    /* HostApps systemd driver must also omit --since when --after-cursor is passed. */
    const driver = createDefaultHostAppsDriver({ capture: journalctlCapture });
    const driverResumed = await driver.journal(
      'shop-api.service',
      10,
      journalRows[0]?.__CURSOR,
      undefined,
      { since: '2026-12-11T11:00:00.000Z', match: 'inside' },
    );
    expect(driverResumed.status).toBe('ok');
    if (driverResumed.status === 'ok') {
      expect(driverResumed.lines).toEqual([
        'line-3-inside-window',
        'line-4-inside-window',
        'line-5-inside-window',
      ]);
    }

    /* macOS file-backed target log reader matches the exact same older/newer + since behavior. */
    const logPath = path.join(root, 'launchd-shop-api.log');
    await writeFile(
      logPath,
      `${rawRecords.map((row) => JSON.stringify({ ts: row.iso, msg: row.message })).join('\n')}\n`,
      'utf8',
    );
    const binding = { unit: 'com.stitchdevkit.dev.shop-api', namespace: null };
    const macPage1 = await readFileTargetLogPage({
      binding,
      logPath,
      from: 'tail',
      sinceMs,
      limit: 2,
      maxBytes: 65_536,
    });
    expect(macPage1.status).toBe('lines');
    expect(macPage1.lines.map((line) => line.message)).toEqual([
      JSON.stringify({ ts: '2026-12-11T11:30:00.000Z', msg: 'line-4-inside-window' }),
      JSON.stringify({ ts: '2026-12-11T11:50:00.000Z', msg: 'line-5-inside-window' }),
    ]);

    const macPage2 = await readFileTargetLogPage({
      binding,
      logPath,
      cursor: macPage1.olderCursor ?? undefined,
      direction: 'older',
      sinceMs,
      limit: 2,
      maxBytes: 65_536,
    });
    expect(macPage2.status).toBe('lines');
    expect(macPage2.lines.map((line) => line.message)).toEqual([
      JSON.stringify({ ts: '2026-12-11T11:10:00.000Z', msg: 'line-3-inside-window' }),
    ]);

    const macPage3 = await readFileTargetLogPage({
      binding,
      logPath,
      cursor: macPage2.olderCursor ?? undefined,
      direction: 'older',
      sinceMs,
      limit: 2,
      maxBytes: 65_536,
    });
    expect(macPage3.status).toBe('idle');
    expect(macPage3.lines).toEqual([]);
    expect(macPage3.olderCursor).toBe(macPage2.olderCursor);

    const macNewerMatch = await readFileTargetLogPage({
      binding,
      logPath,
      cursor: macPage2.newerCursor ?? undefined,
      direction: 'newer',
      sinceMs,
      match: 'line-5',
      limit: 2,
      maxBytes: 65_536,
    });
    expect(macNewerMatch.status).toBe('lines');
    expect(macNewerMatch.lines.map((line) => line.message)).toEqual([
      JSON.stringify({ ts: '2026-12-11T11:50:00.000Z', msg: 'line-5-inside-window' }),
    ]);
  });
});
