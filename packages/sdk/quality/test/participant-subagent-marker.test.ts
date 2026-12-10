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
const parent = 'host-a:app/0198a3c4-7b1e-7d2a-9f10-3c5d2e8a1b64';
const markers = ['inventory', 'runtime_audit', 'interop-audit.v2/child_1'];
const schema = participantSchema('own-private', { sessionName: true });
const participant = {
  role: 'validated',
  harness: 'Codex Desktop',
  model: 'runtime-model.42',
  address: `${parent}/inventory`,
  title: 'Example parent / inventory',
  at,
};

test.each(markers)(
  'UUID parent and subagent marker preserve attribution: %s',
  (marker) => {
    const entry = { ...participant, address: `${parent}/${marker}` };
    expect(isRouteKey(entry.address)).toBeTrue();
    expect(sessionNameOf(entry.address)).toBeNull();
    expect(schema.parse(entry)).toEqual(entry);
    const missingTitle = schema.safeParse({ ...entry, title: undefined });
    expect(missingTitle.success).toBeFalse();
    if (!missingTitle.success)
      expect(missingTitle.error.issues.map((issue) => issue.path[0])).toEqual(['title']);
    const wrongHarness = schema.safeParse({ ...entry, harness: 'OpenCode' });
    expect(wrongHarness.success).toBeFalse();
    if (!wrongHarness.success)
      expect(wrongHarness.error.issues.map((issue) => issue.path[0])).toEqual([
        'address',
      ]);
  },
);

test.each([
  `${parent}/`,
  `${parent}//inventory`,
  `${parent}/inventory/`,
  `${parent}/Inventory`,
  `${parent}/../inventory`,
  `${parent}/./inventory`,
  `${parent}/inventory:child`,
  `${parent}/inventory\n`,
  'host-a:app/not-a-uuid/inventory',
  'host-a:app/ses_aB123/inventory',
])('malformed parent or marker refuses on address: %j', (address) => {
  expect(isRouteKey(address)).toBeFalse();
  const parsed = schema.safeParse({ ...participant, address });
  expect(parsed.success).toBeFalse();
  if (!parsed.success)
    expect(parsed.error.issues.map((issue) => issue.path[0])).toEqual(['address']);
});

test('raw audit accepts marker rows and retains refusal of malformed markers', () => {
  const entries = markers.map((marker) => ({
    ...participant,
    address: `${parent}/${marker}`,
  }));
  const text = `---\nparticipants:\n${Bun.YAML.stringify(
    [...entries, { ...participant, address: `${parent}/Inventory` }],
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
  expect(audit.complete).toBe(3);
  expect(audit.incomplete).toBe(1);
  expect(audit.issues.map((issue) => [issue.entry, issue.field])).toEqual([
    [4, 'address'],
  ]);
});

test('writer preserves a marker row and refuses malformed input before writing', async () => {
  const root = await tempRoot('participant-subagent-marker-');
  const folder = path.join(root, 'docs/backlog/inbox');
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/markers',
        project: 'markers',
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
      fields: { ...fields, address: `${parent}/Inventory` },
    }),
  ).rejects.toThrow('address must be a route key');
  expect(await readFile(file, 'utf8')).toBe(original);
  await appendParticipant({ environment, file, fields });
  const result = await readFile(file, 'utf8');
  for (const [key, value] of Object.entries(fields))
    expect(result).toContain(`${key}: ${value}`);
});
