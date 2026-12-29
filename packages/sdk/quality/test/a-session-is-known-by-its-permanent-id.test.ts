import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { repeatsLastEdit } from '../src/document-stamp-journal.ts';
import { splitExecutorProse } from '../src/executor-prose.ts';
import {
  isRouteKey,
  parentSessionAddress,
  participantSchema,
  sessionIdOf,
  sessionKeyOf,
  sessionNameOf,
} from '../src/participant-identity.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

/*
 * A session keeps one id for life, while its name can change or pass to another session. A row
 * that has the id says who did the work after either.
 */

const tempRoot = temporaryRoots();
const environment = await ownerEnvironment();
const CLI = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
const UUID = '01a06aa7-3b1e-7d2a-9f10-3c5d2e8a1b64';
const AT = '2026-12-20 12:00 +00:00';
const agent = { harness: 'Example Harness', model: 'runtime-model.42' };

test('an address may carry the id of its session, and gives the name and the id apart', () => {
  const read = (address: string) => [
    isRouteKey(address),
    sessionNameOf(address),
    sessionIdOf(address),
  ];
  expect(read('host-a:session-a#k7f3q2xd')).toEqual([true, 'session-a', 'k7f3q2xd']);
  /* A marker names no session, and its id is the one of the session it works under. */
  expect(read('host-a:session-a#k7f3q2xd/worker')).toEqual([true, null, 'k7f3q2xd']);
  expect(parentSessionAddress('host-a:session-a#k7f3q2xd/worker')).toBe(
    'host-a:session-a#k7f3q2xd',
  );
  expect(read('host-a:session-a')).toEqual([true, 'session-a', null]);
  expect(read(`host-a:app/${UUID}`)).toEqual([true, null, null]);
});

test('what is no id is refused, and so is an id where none is given', () => {
  for (const address of [
    'host-a:session-a#',
    'host-a:session-a#k7f3q2x',
    'host-a:session-a#k7f3q2xdd',
    'host-a:session-a#7kf3q2xd',
    'host-a:session-a#K7f3q2xd',
    'host-a:session-a#k7f3q2xd#k7f3q2xd',
    'host-a:session-a#k7f3q2xd/',
    'host-a:session-a/worker#k7f3q2xd',
    'host-a:#k7f3q2xd',
    `host-a:app/${UUID}#k7f3q2xd`,
    'host-a:app/ses_a1b2C3d4#k7f3q2xd',
  ]) {
    expect([address, isRouteKey(address), sessionIdOf(address)]).toEqual([
      address,
      false,
      null,
    ]);
    const row = { role: 'implemented', ...agent, address, at: AT };
    expect(participantSchema('own-private').safeParse(row).success).toBe(false);
  }
});

test('one id is one session under any name; a name alone does not prove one', () => {
  const same = (left: string, right: string) =>
    sessionKeyOf(left) === sessionKeyOf(right);
  expect(same('host-a:before#k7f3q2xd', 'host-a:after#k7f3q2xd')).toBe(true);
  expect(same('host-a:before#k7f3q2xd', 'host-a:after#k7f3q2xd/worker')).toBe(true);
  expect(same('host-a:board#k7f3q2xd', 'host-a:board#m2p9w4za')).toBe(false);
  expect(same('host-a:board', 'host-a:board#k7f3q2xd')).toBe(false);
  expect(same('host-a:board', 'host-a:board/worker')).toBe(true);
  expect(same(`host-a:app/${UUID}`, `host-a:app/${UUID}/worker`)).toBe(true);
});

test('an edit of the same session under a new name repeats its last one', () => {
  const edit = (address: string) => ({ role: 'edited', ...agent, address, at: AT });
  const last = {
    ...edit('host-a:before#k7f3q2xd'),
    who: '',
    name: '',
    title: '',
    project: '',
  };
  const repeats = (address: string) => repeatsLastEdit(last, edit(address), AT, []);
  expect(repeats('host-a:after#k7f3q2xd')).toBe(true);
  expect(repeats('host-a:after#k7f3q2xd/worker')).toBe(false);
  expect(repeats('host-a:before#m2p9w4za')).toBe(false);
  expect(repeats('host-a:before')).toBe(false);
});

test('an old one-line signature keeps the id of its address', () => {
  expect(
    splitExecutorProse('Example Harness · model-1 · router host-a:session-a#k7f3q2xd'),
  ).toEqual({
    harness: 'Example Harness',
    model: 'model-1',
    address: 'host-a:session-a#k7f3q2xd',
  });
});

test('the stamp command writes the address as it was given', async () => {
  const root = await tempRoot('session-id-stamp-');
  const file = path.join(root, 'draft.md');
  await writeFile(file, '---\ntitle: A draft\nstatus: inbox\n---\n\n# A draft\n');
  const stamp = (address: string) =>
    runProcess(
      [
        process.execPath,
        ...[CLI, 'stamp', '--created', '--participant'],
        `role=authored,harness=Example Harness,model=model-1,address=${address}`,
        ...['--project', 'example', '--participant-policy', 'own-private', file],
      ],
      root,
      { environmentWith: environment },
    );
  const refused = await stamp('host-a:session-a#short');
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain('<machine>:<session>#<id>');
  const written = await stamp('host-a:session-a#k7f3q2xd');
  expect(written.exitCode, written.stderr).toBe(0);
  const header = (await readFile(file, 'utf8')).split('---')[1] ?? '';
  expect(Bun.YAML.parse(header)).toMatchObject({
    participants: [{ role: 'authored', address: 'host-a:session-a#k7f3q2xd' }],
  });
});

test('the limit of tasks in progress counts a renamed session once and two sessions of one name twice', async () => {
  const root = await tempRoot('session-id-limit-');
  const board = path.join(root, 'docs/backlog/in-progress');
  await mkdir(board, { recursive: true });
  const task = (name: string, address: string) =>
    writeFile(
      path.join(board, `2026-12-20-${name}.md`),
      `---
title: ${name}
status: in-progress
created: ${AT}
updated: ${AT}
participants:
  - role: implemented
    harness: Example Harness
    model: model-1
    address: ${address}
    at: ${AT}
---

# ${name}
`,
    );
  await task('renamed-1', 'host-a:before#k7f3q2xd');
  await task('renamed-2', 'host-a:after#k7f3q2xd');
  await task('passed-on-1', 'host-a:board#m2p9w4za');
  await task('passed-on-2', 'host-a:board#q5t8r3yb');
  const report = await inspectBacklogContract({
    root,
    repositoryKey: 'example/fixture',
    maxInProgressPerAddress: 1,
  });
  expect(
    report.findings
      .filter(({ reason }) => reason === 'wip-limit-exceeded')
      .map(({ file, token }) => [path.basename(file), token]),
  ).toEqual([['2026-12-20-renamed-2.md', 'host-a:after#k7f3q2xd']]);
  expect(
    report.findings.filter(({ reason }) => reason === 'participant-identity'),
  ).toEqual([]);
});
