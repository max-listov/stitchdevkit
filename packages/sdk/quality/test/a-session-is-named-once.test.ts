import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { participantSchema, sessionNameOf } from '../src/participant-identity.ts';
import { inspectParticipantIdentity } from '../src/participant-identity-audit.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

/*
 * A routed session is never renamed, so the name after the colon of its address is the session's
 * name; written again as `title` it is a copy or a guess (212 copies and 14 invented names in
 * the rows measured). A native thread's address names no session, so its name is written once,
 * in `title`. From the hour a repository declares, a row says the name once.
 */

const tempRoot = temporaryRoots();
const before = '2026-10-01 12:00 +07:00';
const since = '2026-10-10 12:00 +07:00';
const after = '2026-10-13 12:00 +07:00';
const uuid = '01a06aa7-3b1e-7d2a-9f10-3c5d2e8a1b64';
const agent = {
  role: 'implemented',
  harness: 'Example Harness',
  model: 'runtime-model.42',
};

test('the name of a session is the part of a route key after the machine, and only then', () => {
  expect(sessionNameOf('host-a:session-a')).toBe('session-a');
  expect(sessionNameOf('host-a:app-alpha')).toBe('app-alpha');
  expect(sessionNameOf(`host-a:app/${uuid}`)).toBeNull();
  expect(sessionNameOf(`host-a:base/${uuid}`)).toBeNull();
  expect(sessionNameOf(`codex:thread:local:${uuid}`)).toBeNull();
  expect(sessionNameOf('Host A - Session')).toBeNull();
  expect(sessionNameOf('')).toBeNull();
});

const issues = (entry: Record<string, unknown>, sessionName: boolean) => {
  const parsed = participantSchema('own-private', { sessionName }).safeParse({
    ...agent,
    ...entry,
  });
  return parsed.success
    ? []
    : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
};

test('from the hour, a named address stands alone and an unnamed one carries the thread name', () => {
  expect(issues({ address: 'host-a:session-a', at: after }, true)).toEqual([]);
  expect(
    issues({ address: `host-a:app/${uuid}`, title: 'Example thread', at: after }, true),
  ).toEqual([]);
  expect(
    issues({ address: 'host-a:session-a', title: 'session-a', at: after }, true),
  ).toEqual([expect.stringContaining('title must not appear beside a named address')]);
  expect(
    issues({ address: 'host-a:session-a', title: 'Session A', at: after }, true),
  ).toEqual([expect.stringContaining('already names the session session-a')]);
  expect(issues({ address: `host-a:app/${uuid}`, at: after }, true)).toEqual([
    expect.stringContaining('title is required'),
  ]);
  expect(issues({ title: 'Example thread', at: after }, true)).toEqual([
    expect.stringContaining('address is required and must be a route key'),
  ]);
  expect(
    issues(
      { address: `codex:thread:local:${uuid}`, title: 'Example thread', at: after },
      true,
    ),
  ).toEqual([expect.stringContaining('address must be a route key')]);
});

test('before the hour the earlier rule judges the same rows', () => {
  for (const entry of [
    { address: 'host-a:session-a', title: 'Session A', at: before },
    { title: 'Example thread', at: before },
    { address: `host-a:app/${uuid}`, at: before },
  ])
    expect(issues(entry, false)).toEqual([]);
  /* The earlier rule still refuses a row with neither, and a human row is not touched. */
  expect(issues({ at: before }, false)).toEqual([
    expect.stringContaining('address or title is required'),
  ]);
  expect(
    participantSchema('own-private', { sessionName: true }).safeParse({
      role: 'authored',
      name: 'Example Author',
      at: after,
    }).success,
  ).toBeTrue();
  expect(
    participantSchema('own-private', { sessionName: true }).safeParse({
      role: 'authored',
      title: 'Example thread',
      at: after,
    }).success,
  ).toBeFalse();
});

const document = (entries: unknown[]) =>
  `---\n${Bun.YAML.stringify({ title: 'Example task', status: 'inbox', created: '2026-09-01 12:00 +07:00', updated: after, participants: entries }, null, 2)}\n---\n\nBody.\n`;

test('the audit judges each row by the rule in force at its own date', () => {
  const rows = [
    { ...agent, address: 'host-a:session-a', title: 'Session A', at: before },
    { ...agent, address: 'host-a:session-a', title: 'Session A', at: after },
    { ...agent, address: 'host-a:session-a', at: after },
  ];
  const audit = inspectParticipantIdentity({
    file: 'docs/backlog/inbox/a.md',
    text: document(rows),
    policy: 'own-private',
    since: '2026-09-28 12:00 +07:00',
    sessionNameSince: since,
  });
  expect(audit.sessionNameSince).toBe(since);
  expect(
    audit.issues.map((issue) => [issue.entry, issue.field, issue.disposition]),
  ).toEqual([[2, 'title', 'enforced']]);
  /* Without the declaration the same journal is judged by the earlier rule alone. */
  expect(
    inspectParticipantIdentity({
      file: 'docs/backlog/inbox/a.md',
      text: document(rows),
      policy: 'own-private',
      since: '2026-09-28 12:00 +07:00',
    }).issues,
  ).toEqual([]);
});

async function repository(rules: Record<string, string>) {
  const root = await tempRoot('session-named-once-');
  const folder = path.join(root, 'docs/backlog/inbox');
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/fixture',
        project: 'fixture',
        policy: 'own-private',
      },
      rules,
    }),
  );
  const file = path.join(folder, '2026-10-13-example.md');
  await writeFile(
    file,
    '---\ntitle: Example task\nstatus: inbox\ncreated: 2026-10-13 12:00 +07:00\nupdated: 2026-10-13 12:00 +07:00\n---\n\nBody.\n',
  );
  return { root, file };
}

test('the writer refuses a second spelling of the name, from the declared hour', async () => {
  /* Declared in the past, so this very moment is after it. */
  const { file } = await repository({
    participantIdentitySince: '2026-09-28 12:00 +07:00',
    participantSessionNameSince: '2026-10-01 00:00 +07:00',
  });
  const source = await readFile(file, 'utf8');
  await expect(
    appendParticipant({
      environment,
      file,
      fields: { ...agent, address: 'host-a:session-a', title: 'Session A' },
    }),
  ).rejects.toThrow('title must not appear beside a named address');
  await expect(
    appendParticipant({
      environment,
      file,
      fields: { ...agent, address: `host-a:app/${uuid}` },
    }),
  ).rejects.toThrow('title is required');
  expect(await readFile(file, 'utf8')).toBe(source);
  await appendParticipant({
    environment,
    file,
    fields: { ...agent, address: 'host-a:session-a' },
  });
  expect(await readFile(file, 'utf8')).toContain('address: host-a:session-a');
  /* A declaration that has not come yet leaves the earlier rule. */
  const future = await repository({
    participantIdentitySince: '2026-09-28 12:00 +07:00',
    participantSessionNameSince: '2099-01-01',
  });
  await appendParticipant({
    environment,
    file: future.file,
    fields: { ...agent, address: 'host-a:session-a', title: 'Session A' },
  });
});

test('a session-name hour without an identity hour is refused by name', async () => {
  const { root } = await repository({ participantSessionNameSince: since });
  await expect(inspectBacklogContract({ root })).rejects.toThrow(
    'participant-session-name-requires-identity',
  );
});
