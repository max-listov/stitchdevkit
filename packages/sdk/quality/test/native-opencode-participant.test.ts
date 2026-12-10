import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isRouteKey,
  participantSchema,
  sessionNameOf,
} from 'stitchdevkit/quality/backlog';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { inspectParticipantIdentity } from '../src/participant-identity-audit.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();
const at = '2026-10-18 12:00 +07:00';
const nativeId = 'ses_a1b2c3d4e5f6GhIjKlMnOpQrSt';
const nativeAddress = `host-a:app/${nativeId}`;
const uuidAddress = 'host-a:app/0198a3c4-7b1e-7d2a-9f10-3c5d2e8a1b64';
const participant = {
  role: 'implemented',
  harness: 'OpenCode',
  model: 'runtime-model.42',
  address: nativeAddress,
  title: 'Example native session',
  at,
};
const schema = participantSchema('own-private', { sessionName: true });

test('public route and participant contracts preserve the exact native OpenCode identity', () => {
  expect(isRouteKey(nativeAddress)).toBeTrue();
  expect(sessionNameOf(nativeAddress)).toBeNull();
  expect(schema.parse(participant)).toEqual(participant);
  expect(isRouteKey(uuidAddress)).toBeTrue();
  expect(
    schema.parse({ ...participant, harness: 'Codex Desktop', address: uuidAddress }),
  ).toEqual({ ...participant, harness: 'Codex Desktop', address: uuidAddress });
  expect(isRouteKey('host-a:worker')).toBeTrue();
  expect(sessionNameOf('host-a:worker')).toBe('worker');
  expect(
    schema.safeParse({ ...participant, address: 'host-a:worker', title: undefined })
      .success,
  ).toBeTrue();
});

test.each([
  'Host-a:app/ses_abC123',
  'host.a:app/ses_abC123',
  'host-a:app/ses_abC123:extra',
  'host-a:app/ses_',
  'host-a:app/ses_abC_123',
  'host-a:app/ses_abC123/extra',
  'host-a:app/ses_abC123?query',
  'host-a:app/anything',
  'host-a:app/anythingElse',
  'host-a:Worker',
  'host-a:base/ses_abC123',
  'host-a:app/ses_abC123\n',
  'host-a:worker\n',
  'host-a:app/ses_abC123 ',
  'host-a:app/ses_ab\u0421123',
  'Host A - Native Session',
])('malformed or unrecognised address is refused: %j', (address) => {
  expect(isRouteKey(address)).toBeFalse();
  expect(schema.safeParse({ ...participant, address }).success).toBeFalse();
});

test('native OpenCode IDs do not impersonate a different harness, even when lowercase', () => {
  for (const harness of ['Codex Desktop', 'Claude Code', 'Example Harness', '']) {
    for (const address of [nativeAddress, nativeAddress.toLowerCase()]) {
      const parsed = schema.safeParse({ ...participant, harness, address });
      expect(parsed.success).toBeFalse();
      if (!parsed.success)
        expect(
          parsed.error.issues.some((issue) => issue.path[0] === 'harness'),
        ).toBeTrue();
    }
  }
  const parsed = schema.safeParse({ ...participant, address: uuidAddress });
  expect(parsed.success).toBeFalse();
  if (!parsed.success)
    expect(parsed.error.issues.map((issue) => issue.path[0])).toEqual(['address']);
  expect(schema.safeParse({ ...participant, title: undefined }).success).toBeFalse();
});

test('raw audit reads native rows without normalising or rewriting the journal', () => {
  const text = `---\nparticipants:\n${Bun.YAML.stringify(
    [participant, { ...participant, harness: 'Codex Desktop' }],
    null,
    2,
  )
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')}\n---\n`;
  const audit = inspectParticipantIdentity({
    file: 'docs/backlog/in-progress/example.md',
    text,
    policy: 'own-private',
    since: at,
    sessionNameSince: at,
  });
  expect(audit.complete).toBe(1);
  expect(audit.incomplete).toBe(1);
  expect(audit.issues.map((issue) => [issue.entry, issue.field])).toEqual([
    [2, 'harness'],
  ]);
  expect(text).toContain(nativeAddress);
});

test('writer preserves native ID bytes and refuses a mismatched harness before writing', async () => {
  const root = await tempRoot('native-opencode-participant-');
  const folder = path.join(root, 'docs/backlog/inbox');
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/native',
        project: 'native',
        policy: 'own-private',
      },
      rules: { participantIdentitySince: at, participantSessionNameSince: at },
    }),
  );
  const file = path.join(folder, '2026-10-18-example.md');
  await writeFile(
    file,
    `---\ntitle: Example task\nstatus: inbox\ncreated: ${at}\nupdated: ${at}\n---\n`,
  );
  const { at: _at, ...fields } = participant;
  const original = await readFile(file, 'utf8');
  await expect(
    appendParticipant({
      environment,
      file,
      fields: { ...fields, harness: 'Codex Desktop' },
    }),
  ).rejects.toThrow('requires harness: OpenCode');
  expect(await readFile(file, 'utf8')).toBe(original);
  await appendParticipant({ environment, file, fields });
  const result = await readFile(file, 'utf8');
  expect(result).toContain(`address: ${nativeAddress}`);
  expect(result).toContain('harness: OpenCode');
  expect(result).toContain(`title: ${participant.title}`);
  expect(result).toContain(`model: ${participant.model}`);
  expect(result).not.toContain(nativeAddress.toLowerCase());
});
