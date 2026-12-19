import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  realpath,
  rename,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import type { StageCapture } from '../src/engine/command.ts';
import type { NodeDevStandDeclaration } from '../src/node/dev-stands/contract.ts';
import { createDevStandsReadCache } from '../src/node/dev-stands/read-cache.ts';
import { observeRolesOfStands } from '../src/node/dev-stands/role-control.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';
import { readAllEventsFromDisk } from '../src/node/events/journal-storage.ts';
import {
  appendPauseHistory,
  type NodeMemoryPauseHistoryEntry,
  readPauseHistory,
} from '../src/node/memory/pause-history.ts';
import {
  roots,
  settledEntryNames,
} from '../src/node/observation/observation-journal-layout.ts';
import { readRecentPublications } from '../src/node/snapshot/recent-publications.ts';
import { resolveAppRuntimeInfo } from '../src/node/snapshot/runtime-info.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../src/publication/observation.ts';
import { readRecentRunArrivals, recordRunArrival } from '../src/run/queue-arrivals.ts';
import { inspectNodeRuntimes } from '../src/runtime/node-runtime-inventory.ts';
import {
  nodeRuntimeExecutablePath,
  nodeRuntimesDirectory,
} from '../src/runtime/node-runtime-store.ts';
import { sequencedJournal } from '../src/system/sequenced-journal.ts';

const tempRoot = temporaryRoots();

/*
 * The node snapshot is read every few seconds, and each read repeated work whose answer had not
 * moved: a `systemctl` per stand role, a hash of a hundred-megabyte runtime, a fold of the same two
 * hundred journal records, and after a restart one byte walk per stand all at once. Each repeat is
 * dropped only where the answer it gives is the answer the full work gives.
 */

function stand(id: string, units: readonly string[]): NodeDevStandDeclaration {
  return {
    id,
    projectId: id,
    projectRoot: `/srv/${id}`,
    permanent: false,
    recoverablePaths: ['node_modules'],
    roles: units.map((unit, index) => ({
      kind: 'systemd',
      id: `role-${index}`,
      unit,
      stopTimeoutMs: 1_000,
      startTimeoutMs: 1_000,
    })),
  };
}

async function systemctlStandIn(
  root: string,
): Promise<{ command: string; calls: () => Promise<string[]> }> {
  const command = path.join(root, 'systemctl');
  const log = path.join(root, 'systemctl.log');
  const units = {
    'shop-web.service': {
      LoadState: 'loaded',
      ActiveState: 'active',
      MainPID: '4101',
      TasksCurrent: '3',
    },
    'shop-api.service': {
      LoadState: 'loaded',
      ActiveState: 'inactive',
      MainPID: '0',
      TasksCurrent: '[not set]',
    },
    'blog-web.service': {
      LoadState: 'not-found',
      ActiveState: 'inactive',
      MainPID: '0',
      TasksCurrent: '[not set]',
    },
    'blog-alias.service': {
      Id: 'blog-real.service',
      LoadState: 'loaded',
      ActiveState: 'active',
      MainPID: '4202',
      TasksCurrent: '1',
    },
  };
  await writeFile(
    command,
    [
      '#!/usr/bin/env bun',
      'import { appendFileSync } from "node:fs";',
      `const units = ${JSON.stringify(units)};`,
      'const args = Bun.argv.slice(2);',
      `appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");`,
      'const asked = args.filter((arg) => arg !== "show" && !arg.startsWith("--"));',
      'console.log(asked.map((unit) => { const { Id, ...rest } = units[unit]; return ["Id=" + (Id ?? unit), ...Object.entries(rest).map(([k, v]) => k + "=" + v)].join("\\n"); }).join("\\n\\n"));',
    ].join('\n'),
  );
  await chmod(command, 0o755);
  await appendFile(log, '');
  return {
    command,
    calls: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean),
  };
}

test('the roles of every stand are observed with one systemctl, and a unit the batch does not name is asked alone', async () => {
  const root = await tempRoot('roles-batch-');
  const systemctl = await systemctlStandIn(root);
  const options = { systemctlCommand: systemctl.command };

  const observed = await observeRolesOfStands(
    [
      stand('shop', ['shop-web.service', 'shop-api.service']),
      stand('blog', ['blog-web.service']),
    ],
    options,
  );
  expect(await systemctl.calls()).toHaveLength(1);
  expect(observed.get('shop')?.map((role) => [role.status, role.pid])).toEqual([
    ['running', 4101],
    ['stopped', null],
  ]);
  /* A unit systemd has not loaded is not a stopped one. */
  expect(observed.get('blog')?.map((role) => role.status)).toEqual(['unknown']);

  /* An alias answers under the unit it points at: the batch cannot name it, so it is asked alone. */
  const aliased = await observeRolesOfStands(
    [stand('shop', ['shop-web.service']), stand('blog', ['blog-alias.service'])],
    options,
  );
  const calls = await systemctl.calls();
  expect(calls.slice(1)).toEqual([
    'show shop-web.service blog-alias.service --property=Id,LoadState,ActiveState,MainPID,TasksCurrent',
    'show blog-alias.service --property=Id,LoadState,ActiveState,MainPID,TasksCurrent',
  ]);
  expect(aliased.get('blog')?.map((role) => [role.status, role.pid])).toEqual([
    ['running', 4202],
  ]);
});

test('byte walks run one at a time, and a read does not wait for a walk queued behind another', async () => {
  const root = await tempRoot('walks-serial-');
  const stands = await Promise.all(
    ['alpha', 'beta', 'gamma'].map(async (id) => {
      const projectRoot = path.join(root, id);
      await mkdir(path.join(projectRoot, 'node_modules'), { recursive: true });
      return { ...stand(id, []), projectRoot };
    }),
  );
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  let walking = 0;
  let mostAtOnce = 0;
  const cache = createDevStandsReadCache({
    inlineBudgetMs: 60_000,
    measureReclaimable: async (projectRoot) => {
      walking += 1;
      mostAtOnce = Math.max(mostAtOnce, walking);
      started.push(path.basename(projectRoot));
      await new Promise<void>((resolve) =>
        finish.set(path.basename(projectRoot), resolve),
      );
      walking -= 1;
      return { existingCount: 1, reclaimableBytes: 100 };
    },
  });
  const [alpha, beta, gamma] = stands;
  if (!alpha || !beta || !gamma) throw new Error('three stands');

  const alphaRead = cache.measureReclaimable({ stand: alpha, generation: 'g' });
  await until(() => started.length === 1, 30_000);
  /*
   * The walk of beta is queued behind alpha's. A read that waited for it would hold its sixty-second
   * budget; the bound turns that wait into a red test instead of a slow one.
   */
  const queued = await Promise.race([
    Promise.all([
      cache.measureReclaimable({ stand: beta, generation: 'g' }),
      cache.measureReclaimable({ stand: gamma, generation: 'g' }),
    ]),
    // sleeps: the bound of a race that turns a read waiting on a queued walk into a red test.
    Bun.sleep(10_000).then((): 'waited' => 'waited'),
  ]);
  expect(queued).toEqual([
    { existingCount: 1, reclaimableBytes: null },
    { existingCount: 1, reclaimableBytes: null },
  ]);
  expect(started).toEqual(['alpha']);

  finish.get('alpha')?.();
  expect(await alphaRead).toEqual({ existingCount: 1, reclaimableBytes: 100 });
  await until(() => started.length === 2, 30_000);
  finish.get(started[1] ?? '')?.();
  await until(() => started.length === 3, 30_000);
  finish.get(started[2] ?? '')?.();
  await until(() => walking === 0 && finish.size === 3, 30_000);
  expect([started[0], [...started.slice(1)].sort()]).toEqual([
    'alpha',
    ['beta', 'gamma'],
  ]);
  expect(mostAtOnce).toBe(1);
  expect(await cache.measureReclaimable({ stand: gamma, generation: 'g' })).toEqual({
    existingCount: 1,
    reclaimableBytes: 100,
  });
});

test('a runtime executable rewritten in place after a verified read is read again and refused', async () => {
  const stateRoot = await tempRoot('runtime-digest-memo-');
  const body = 'a'.repeat(4_096);
  const id = `bun-1.4.5-${sha256Hex(body).slice(0, 12)}`;
  const executable = nodeRuntimeExecutablePath(nodeRuntimesDirectory(stateRoot), id);
  await mkdir(path.dirname(executable), { recursive: true });
  await writeFile(executable, body);
  await chmod(executable, 0o755);

  const integrity = async () => {
    const report = await inspectNodeRuntimes(stateRoot);
    if (report.status !== 'ok') throw new Error(report.status);
    return report.runtimes.map((runtime) => runtime.integrity);
  };
  expect(await integrity()).toEqual(['verified']);
  expect(await integrity()).toEqual(['verified']);
  /* Same size, other bytes: only the inode's change time says it moved. */
  await writeFile(executable, 'b'.repeat(4_096));
  expect(await integrity()).toEqual(['digest-mismatch']);
});

function publicationRun(version: string): PublicationRunDeclaration {
  return {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'fixture',
      registry: 'npm',
      packageName: '@example/package',
    },
    invocationId: randomUUID(),
    sha: 'a'.repeat(40),
    version,
    plannedStages: ['publish'],
  };
}

test('recent publications are folded again only when the journal moved, and never from a journal that changed within the second', async () => {
  const publicationRoot = await tempRoot('recent-publications-memo-');
  const publish = (version: string) =>
    appendPublicationEvent({
      root: publicationRoot,
      run: publicationRun(version),
      transition: {
        stage: 'publish',
        state: 'verified',
        transitionOrdinal: 1,
        occurredAt: new Date().toISOString(),
        durationMs: 10,
      },
    });
  const entries = roots(publicationRoot).entries;
  /* A journal last changed long ago: the timestamp is set where a settled one would have it. */
  const settle = (secondsAgo: number) => {
    const at = new Date(Date.now() - secondsAgo * 1_000);
    return utimes(entries, at, at);
  };
  const versions = (list: Awaited<ReturnType<typeof readRecentPublications>>) =>
    list.map((publication) => publication.version);

  await publish('1.0.0');
  await settle(20);
  const first = await readRecentPublications(publicationRoot);
  expect(versions(first)).toEqual(['1.0.0']);
  expect(await readRecentPublications(publicationRoot)).toBe(first);

  await publish('1.0.1');
  await settle(10);
  const moved = await readRecentPublications(publicationRoot);
  expect(versions(moved)).toEqual(['1.0.1', '1.0.0']);

  /* Changed just now: a second change in the same clock tick would leave the same timestamp. */
  await publish('1.0.2');
  const fresh = await readRecentPublications(publicationRoot);
  const again = await readRecentPublications(publicationRoot);
  expect(versions(fresh)).toEqual(['1.0.2', '1.0.1', '1.0.0']);
  expect(again).not.toBe(fresh);
  expect(again).toEqual(fresh);
});

test('a journal file is parsed again only when it moved: an append, a rotation or a rewrite of the same length', async () => {
  const directory = path.join(await tempRoot('sequenced-memo-'), 'journal');
  const journal = sequencedJournal({
    directory,
    schema: z.strictObject({ sequence: z.number().int().positive(), note: z.string() }),
    fileMode: 0o640,
    directoryMode: 0o750,
  });
  const notes = async () => {
    const read = await journal.read();
    if (read.status !== 'ok') throw new Error(read.status);
    return read.records;
  };
  await journal.append({ note: 'one' });
  await journal.append({ note: 'two' });
  const first = await notes();
  const again = await notes();
  expect(again.map((record) => record.note)).toEqual(['one', 'two']);
  /* The same parsed records: the file was not read and checked again. */
  expect(again[0]).toBe(first[0]);

  await journal.append({ note: 'three' });
  expect((await notes()).map((record) => record.note)).toEqual(['one', 'two', 'three']);

  /* Same length, other bytes: the file's change time moves, so the lines are read again. */
  const current = path.join(directory, 'current.jsonl');
  const text = await readFile(current, 'utf8');
  await writeFile(current, text.replace('"three"', '"THREE"'));
  expect((await notes()).map((record) => record.note)).toEqual(['one', 'two', 'THREE']);
});

test('an event segment is parsed once and then only past its end, and a segment that is not the one held is read whole', async () => {
  const stateRoot = await tempRoot('events-memo-');
  const journal = createNodeEventJournal({ stateRoot });
  const append = (index: number) =>
    journal.append({
      occurredAt: '2026-12-18T12:00:00.000Z',
      section: 'apps',
      kind: 'app.restarted',
      subject: { kind: 'app', id: 'shop:api' },
      sectionRevision: null,
      data: { index },
    });
  const events = async () => {
    const page = await journal.read({ after: null, limit: 100 });
    if (page.status !== 'events') throw new Error(page.status);
    return page.events;
  };
  /* A page is a validated copy; what the segment parsed to is read beneath it. */
  const parsed = async () => {
    const read = await readAllEventsFromDisk(
      journal.directory,
      path.join(journal.directory, 'meta.json'),
    );
    if (read.status !== 'ok') throw new Error(read.detail);
    return read.events;
  };
  await append(1);
  await append(2);
  const first = await parsed();
  /* The same parsed events: the segment was not read and checked again. */
  expect((await parsed())[0]).toBe(first[0]);

  await append(3);
  expect((await events()).map((event) => event.data)).toEqual([
    { index: 1 },
    { index: 2 },
    { index: 3 },
  ]);
  /* Grown in place: only the new line was parsed. */
  expect((await parsed())[0]).toBe(first[0]);

  const segment = path.join(journal.directory, 'seg-000001.jsonl');
  const text = await readFile(segment, 'utf8');
  /* Same length, other bytes: the time moves, so the segment is read whole. */
  await writeFile(segment, text.replace('{"index":2}', '{"index":7}'));
  expect((await events()).map((event) => event.data)).toEqual([
    { index: 1 },
    { index: 7 },
    { index: 3 },
  ]);

  /* A line half written is not taken, and is read once it ends. */
  const line = text.trimEnd().split('\n').at(-1) ?? '';
  const later = line.replace('{"index":3}', '{"index":4}').replace(/:3"/, ':4"');
  await appendFile(segment, later.slice(0, 20));
  const torn = await journal.read({ after: null, limit: 100 });
  expect(torn.status).toBe('gap');
  await appendFile(segment, `${later.slice(20)}\n`);
  expect((await events()).map((event) => event.data)).toEqual([
    { index: 1 },
    { index: 7 },
    { index: 3 },
    { index: 4 },
  ]);
});

test('the pause history is parsed again only when a write replaced it', async () => {
  const records = path.join(await tempRoot('pause-memo-'), 'records');
  const nowMs = Date.parse('2026-12-18T12:00:00.000Z');
  const entry = (pid: number): NodeMemoryPauseHistoryEntry => ({
    schema: 'release-memory-pause-history/v1',
    pid,
    admissionId: null,
    label: `run-${pid}`,
    project: 'demo-app',
    kind: 'gate',
    stands: [{ name: 'dev-frontend.service', reason: 'dev server holds 3 GiB' }],
    pausedAt: new Date(nowMs - 60_000 - pid).toISOString(),
    endedAt: new Date(nowMs - 30_000 - pid).toISOString(),
    interrupted: false,
    outcome: 'returned',
    detail: null,
  });
  await appendPauseHistory(records, [entry(1), entry(2)], { nowMs });
  const first = await readPauseHistory(records, { nowMs });
  const again = await readPauseHistory(records, { nowMs });
  expect(again.map((item) => item.pid)).toEqual([1, 2]);
  expect(again[0]).toBe(first[0]);

  await appendPauseHistory(records, [entry(3)], { nowMs });
  const after = await readPauseHistory(records, { nowMs });
  expect(after.map((item) => item.pid)).toEqual([1, 2, 3]);
  expect(after[0]).not.toBe(first[0]);
});

test('journal record names are listed again only when the directory moved, and always while it changed within the second', async () => {
  const entries = roots(await tempRoot('names-memo-')).entries;
  await mkdir(entries, { recursive: true });
  const record = (sequence: number) =>
    path.join(entries, `v1-${String(sequence).padStart(20, '0')}.json`);
  await writeFile(record(1), '{}');
  await writeFile(record(2), '{}');
  const settle = () =>
    utimes(entries, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000));
  await settle();
  const first = await settledEntryNames(entries, Date.now());
  expect(first).toHaveLength(2);
  expect(await settledEntryNames(entries, Date.now())).toBe(first);

  await writeFile(record(3), '{}');
  /* Changed just now: listed, and not held. */
  const fresh = await settledEntryNames(entries, Date.now());
  expect(fresh).toHaveLength(3);
  expect(await settledEntryNames(entries, Date.now())).not.toBe(fresh);

  await settle();
  const settled = await settledEntryNames(entries, Date.now());
  expect(settled).toHaveLength(3);
  expect(await settledEntryNames(entries, Date.now())).toBe(settled);
});

test('the recent run arrivals are parsed again only when an admission replaced them', async () => {
  const stateRoot = await tempRoot('arrivals-memo-');
  const arrive = (pid: number) =>
    recordRunArrival(stateRoot, {
      token: randomUUID(),
      type: 'queued',
      occurredAt: '2026-12-18T12:00:00.000Z',
      pid,
      label: `run-${pid}`,
      kind: 'gate',
      memoryMb: null,
    });
  await arrive(1);
  await arrive(2);
  const first = await readRecentRunArrivals(stateRoot);
  expect(first.map((entry) => entry.pid)).toEqual([1, 2]);
  expect(await readRecentRunArrivals(stateRoot)).toBe(first);

  await arrive(3);
  expect((await readRecentRunArrivals(stateRoot)).map((entry) => entry.pid)).toEqual([
    1, 2, 3,
  ]);
});

test('an interpreter named by its link is asked its version once, and again when the link or the file behind it moves', async () => {
  const root = await tempRoot('devkit-runtime-version-');
  const first = path.join(root, 'releases', 'one', 'bun');
  const second = path.join(root, 'releases', 'two', 'bun');
  const link = path.join(root, 'bin', 'bun');
  await mkdir(path.dirname(first), { recursive: true });
  await mkdir(path.dirname(second), { recursive: true });
  await mkdir(path.dirname(link), { recursive: true });
  await writeFile(first, '#!/bin/sh\n');
  await writeFile(second, '#!/bin/sh\n# another build\n');
  await symlink(first, link);
  const asked: string[] = [];
  const answers = new Map([
    [first, '1.4.5'],
    [second, '1.4.6'],
  ]);
  /* What the interpreter answers is the file the link names at the moment it runs. */
  const capture: StageCapture = async (input) => {
    asked.push(input.command);
    return {
      exitCode: 0,
      stdout: `${answers.get(await realpath(input.command)) ?? 'unknown'}\n`,
      stderr: '',
    };
  };
  const read = () => resolveAppRuntimeInfo({ pid: null, execStartPath: link, capture });

  expect(await read()).toEqual({ interpreter: 'bun', version: '1.4.5' });
  expect(await read()).toEqual({ interpreter: 'bun', version: '1.4.5' });
  expect(await read()).toEqual({ interpreter: 'bun', version: '1.4.5' });
  expect(asked).toEqual([link]);

  const moved = `${link}.next`;
  await symlink(second, moved);
  await rename(moved, link);
  expect(await read()).toEqual({ interpreter: 'bun', version: '1.4.6' });
  expect(asked).toEqual([link, link]);

  await appendFile(second, '# rebuilt in place\n');
  answers.set(second, '1.4.7');
  expect(await read()).toEqual({ interpreter: 'bun', version: '1.4.7' });
  expect(asked).toEqual([link, link, link]);
});
