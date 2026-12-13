import { expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseActor } from '../../src/release-actor.ts';
import type { AppsControlTarget } from '../src/apps-control/contract.ts';
import { appsControlJournal, auditedAppsControl } from '../src/apps-control/journal.ts';
import { createNodeEventIndexer } from '../src/node/events/indexer.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';

const tempRoot = temporaryRoots();
const OPERATOR: ReleaseActor = { kind: 'human', name: 'operator' };
const TARGET: AppsControlTarget = {
  kind: 'dev-stand',
  id: 'shop-dev',
  roles: ['api'],
  units: ['shop-dev-api.service'],
};
/* An SSH session's environment, as `sshd` gives it: client address, client port, server address, port. */
const OVER_SSH = { SSH_CONNECTION: '203.0.113.7 52114 198.51.100.2 22' };

test('a control request is journaled before it runs and again with its outcome, naming who asked and from where', async () => {
  const stateRoot = await tempRoot('devkit-apps-control-');
  const ran: string[] = [];
  const result = await auditedAppsControl(
    {
      stateRoot,
      action: 'stop',
      surface: 'apps-console',
      target: TARGET,
      actor: OPERATOR,
      env: OVER_SSH,
    },
    async () => {
      /* The request is on disk before anything is changed. */
      const before = await appsControlJournal(stateRoot).read();
      ran.push(
        before.status === 'ok' ? before.records.map((r) => r.phase).join(',') : 'none',
      );
      return { status: 'ok' };
    },
    () => ({ outcome: 'ok' }),
  );
  expect(result).toEqual({ status: 'ok' });
  expect(ran).toEqual(['requested']);

  const failing = auditedAppsControl(
    {
      stateRoot,
      action: 'remove',
      surface: 'devkit-dev',
      target: TARGET,
      actor: OPERATOR,
      env: {},
    },
    async () => {
      throw new Error('unit is foreign');
    },
    () => ({ outcome: 'ok' }),
  );
  await expect(failing).rejects.toThrow('unit is foreign');

  const read = await appsControlJournal(stateRoot).read();
  if (read.status !== 'ok') throw new Error(`journal ${read.status}`);
  expect(
    read.records.map((record) => [
      record.sequence,
      record.phase,
      record.action,
      record.surface,
      record.outcome,
      record.detail,
    ]),
  ).toEqual([
    [1, 'requested', 'stop', 'apps-console', null, null],
    [2, 'finished', 'stop', 'apps-console', 'ok', null],
    [3, 'requested', 'remove', 'devkit-dev', null, null],
    [4, 'finished', 'remove', 'devkit-dev', 'failed', 'unit is foreign'],
  ]);
  const [requested, finished] = read.records;
  expect(requested?.requestId).toBe(finished?.requestId ?? '');
  expect(requested?.actor).toEqual(OPERATOR);
  expect(requested?.target).toEqual(TARGET);
  expect(requested?.origin.sshClient).toBe('203.0.113.7');
  expect(requested?.origin.pid).toBe(process.pid);
  expect(read.records[2]?.origin.sshClient).toBeNull();
  expect(finished?.durationMs).toBeGreaterThanOrEqual(0);

  /* The node's event journal carries each line as `app.control`, readable after a cursor. */
  const journal = createNodeEventJournal({ stateRoot });
  const indexer = createNodeEventIndexer({ journal, stateRoot, runSource: null });
  await indexer.syncNow();
  const page = await journal.read({ after: null, limit: 50 });
  const control = page.events.filter((event) => event.kind === 'app.control');
  expect(
    control.map((event) => [event.subject.id, event.data.phase, event.data.outcome]),
  ).toEqual([
    ['dev-stand:shop-dev', 'requested', null],
    ['dev-stand:shop-dev', 'finished', 'ok'],
    ['dev-stand:shop-dev', 'requested', null],
    ['dev-stand:shop-dev', 'finished', 'failed'],
  ]);
  expect(control[0]?.data.actor).toEqual(OPERATOR);
  /* Indexed once: a second pass adds nothing. */
  expect(await indexer.syncNow()).toBe(0);
});

test('a request the journal cannot record is refused before it runs', async () => {
  const stateRoot = await tempRoot('devkit-apps-control-unwritable-');
  /* A file where the journal's directory belongs: no account, root included, can write under it. */
  await mkdir(stateRoot, { recursive: true });
  await writeFile(path.join(stateRoot, 'apps-control'), 'not a directory');
  await chmod(path.join(stateRoot, 'apps-control'), 0o444);
  let ran = false;
  const refused = auditedAppsControl(
    {
      stateRoot,
      action: 'start',
      surface: 'apps-console',
      target: TARGET,
      actor: OPERATOR,
      env: {},
    },
    async () => {
      ran = true;
    },
    () => ({ outcome: 'ok' }),
  );
  await expect(refused).rejects.toThrow('cannot record this request');
  expect(ran).toBe(false);
});
