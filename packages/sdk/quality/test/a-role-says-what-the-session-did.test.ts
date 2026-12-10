import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { appendParticipant } from '../src/document-participants.ts';
import { PARTICIPANT_ROLES, participantSchema } from '../src/participant-identity.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();
const SINCE = '2026-11-03 00:00 +07:00';

function document(input: { role: string; at?: string; stage: string; body?: string }) {
  return `---
title: A task
description: d
status: ${input.stage}
created: 2026-10-01 10:00 +07:00
updated: 2026-10-01 10:00 +07:00
${input.stage === 'done' ? 'completed: 2026-11-03 09:00 +07:00\n' : ''}participants:
  - role: ${input.role}
    harness: Claude Code
    model: Opus 5
    address: peer:one
    at: ${input.at ?? '2026-11-03 08:00 +07:00'}
---

${input.body ?? '## Why\n\nx\n'}`;
}

async function reasons(stage: string, text: string, since: string | null = SINCE) {
  const root = await tempRoot('participant-role-');
  await mkdir(path.join(root, 'docs/backlog', stage), { recursive: true });
  await writeFile(path.join(root, 'docs/backlog', stage, 'task.md'), text);
  const report = await inspectBacklogContract({
    root,
    vocabulary: 'en',
    ...(since === null ? {} : { implementedRoleSince: since }),
  });
  return report.findings.map((finding) => finding.reason);
}

const CLOSED_BOX =
  '## Plan\n\n- [x] Made it.\n  Done: `a.ts:1`.\n\n## Acceptance\n\n- [ ] Accepted.\n';

describe('implemented means the work was done', () => {
  test.each(['inbox', 'planned'])(
    'in %s without a closed box it is refused',
    async (stage) => {
      expect(await reasons(stage, document({ role: 'implemented', stage }))).toContain(
        'implemented-without-work',
      );
    },
  );

  test('the same edit signed edited passes', async () => {
    expect(
      await reasons('planned', document({ role: 'edited', stage: 'planned' })),
    ).not.toContain('implemented-without-work');
  });

  test('a closed plan box backs it', async () => {
    const text = document({ role: 'implemented', stage: 'planned', body: CLOSED_BOX });
    expect(await reasons('planned', text)).not.toContain('implemented-without-work');
  });

  test('in in-progress it passes, in done without closed boxes it refuses, and in done with a closed box it passes', async () => {
    expect(
      await reasons(
        'in-progress',
        document({ role: 'implemented', stage: 'in-progress' }),
      ),
    ).not.toContain('implemented-without-work');
    expect(
      await reasons('done', document({ role: 'implemented', stage: 'done' })),
    ).toContain('implemented-without-work');
    expect(
      await reasons(
        'done',
        document({
          role: 'implemented',
          stage: 'done',
          body: '## Plan\n\n- [x] Made it.\n  Done: `a.ts:1`.\n',
        }),
      ),
    ).not.toContain('implemented-without-work');
  });

  test('a row older than the threshold stays as it was written', async () => {
    const text = document({
      role: 'implemented',
      stage: 'planned',
      at: '2026-11-02 23:59 +07:00',
    });
    expect(await reasons('planned', text)).not.toContain('implemented-without-work');
  });
  test('the finding stands on the row, not on a neighbour with the same hour', async () => {
    const root = await tempRoot('participant-role-');
    await mkdir(path.join(root, 'docs/backlog/planned'), { recursive: true });
    const text = document({ role: 'implemented', stage: 'planned' }).replace(
      'participants:\n',
      'participants:\n  - role: authored\n    harness: Claude Code\n    model: Opus 5\n    address: peer:one\n    at: 2026-11-03 08:00 +07:00\n',
    );
    await writeFile(path.join(root, 'docs/backlog/planned/task.md'), text);
    const report = await inspectBacklogContract({
      root,
      implementedRoleSince: SINCE,
      vocabulary: 'en',
    });
    const finding = report.findings.find(
      ({ reason }) => reason === 'implemented-without-work',
    );
    expect(text.split('\n')[(finding?.line ?? 1) - 1]).toContain('role: implemented');
  });

  test('a repository that declared no threshold is not asked', async () => {
    const found = await reasons(
      'planned',
      document({ role: 'implemented', stage: 'planned' }),
      null,
    );
    expect(found).not.toContain('implemented-without-work');
  });
});

describe('the vocabulary', () => {
  const row = {
    harness: 'Claude Code',
    model: 'Opus 5',
    address: 'peer:one',
    at: '2026-11-03 08:00 +07:00',
  };

  test('edited is a role and an unknown one still fails', () => {
    const schema = participantSchema('own-private');
    expect(PARTICIPANT_ROLES).toContain('edited');
    for (const role of PARTICIPANT_ROLES)
      expect(schema.safeParse({ ...row, role }).success).toBe(true);
    expect(schema.safeParse({ ...row, role: 'touched' }).success).toBe(false);
  });
});

describe('a pass of edits is one row', () => {
  const fields = {
    role: 'edited',
    harness: 'Claude Code',
    model: 'Opus 5',
    address: 'peer:one',
  };

  async function journal(first: string) {
    const root = await tempRoot('participant-role-');
    const file = path.join(root, 'task.md');
    await writeFile(
      file,
      `---\ntitle: T\nstatus: planned\ncreated: 2026-11-01 10:00 +07:00\nupdated: 2026-11-01 10:00 +07:00\nparticipants:\n${first}---\n`,
    );
    return file;
  }
  const edited =
    '  - role: edited\n    harness: Claude Code\n    model: Opus 5\n    address: peer:one\n    at: 2026-11-01 10:00 +07:00\n';
  const now = new Date('2026-11-03T01:00:00Z');
  const rows = (text: string) => text.match(/^ {2}- role:/gm)?.length;

  test('the same session again moves updated and adds no row', async () => {
    const file = await journal(edited);
    const written = await appendParticipant({
      environment,
      file,
      fields,
      now,
      policy: 'own-private',
    });
    expect(written.collapsed).toBe(true);
    const text = await readFile(file, 'utf8');
    expect(rows(text)).toBe(1);
    expect(text).toContain('updated: 2026-11-03 08:00 +07:00');
  });
  test('a new row moves updated to the hour of the row', async () => {
    const file = await journal(
      '  - role: authored\n    harness: Claude Code\n    model: Opus 5\n    address: peer:one\n    at: 2026-11-01 10:00 +07:00\n',
    );
    const written = await appendParticipant({
      environment,
      file,
      fields,
      now,
      policy: 'own-private',
    });
    expect(written.collapsed).toBeUndefined();
    const text = await readFile(file, 'utf8');
    expect(rows(text)).toBe(2);
    expect(text).toContain('updated: 2026-11-03 08:00 +07:00');
    expect(text).toContain('at: 2026-11-03 08:00 +07:00');
  });
  test('a collapsed edit keeps the order the caller gave, as a new row does', async () => {
    const root = await tempRoot('participant-role-');
    const file = path.join(root, 'task.md');
    await writeFile(
      file,
      `---\ntitle: T\nstatus: planned\nparticipants:\n${edited}---\n`,
    );
    await appendParticipant({
      environment,
      file,
      fields,
      now,
      policy: 'own-private',
      fieldOrder: ['title', 'status', 'participants', 'updated'],
    });
    const text = await readFile(file, 'utf8');
    expect(text.indexOf('updated:')).toBeGreaterThan(text.indexOf('participants:'));
  });
  test('a public record cannot tell two sessions apart and keeps every row', async () => {
    const file = await journal(
      '  - role: edited\n    harness: Claude Code\n    model: Opus 5\n    at: 2026-11-01 10:00 +07:00\n',
    );
    await appendParticipant({
      environment,
      file,
      fields: { ...fields, address: 'peer:two' },
      now,
      policy: 'public-source',
    });
    expect(rows(await readFile(file, 'utf8'))).toBe(2);
  });

  test('an edit that crosses a dated rule gets its row, and the writer refuses unbacked work', async () => {
    const root = await tempRoot('participant-role-');
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'o/r', project: 'r', policy: 'own-private' },
        rules: {
          taskBodySince: '2026-11-02',
          implementedRoleSince: SINCE,
          vocabulary: 'en',
        },
      }),
    );
    await mkdir(path.join(root, 'docs/backlog/planned'), { recursive: true });
    const file = path.join(root, 'docs/backlog/planned/task.md');
    await writeFile(
      file,
      `---\ntitle: T\nstatus: planned\ncreated: 2026-11-01 10:00 +07:00\nupdated: 2026-11-01 10:00 +07:00\nparticipants:\n${edited}---\n`,
    );
    await appendParticipant({ environment, file, fields, now });
    expect(rows(await readFile(file, 'utf8'))).toBe(2);
    await expect(
      appendParticipant({
        environment,
        file,
        fields: { ...fields, role: 'implemented' },
        now,
      }),
    ).rejects.toThrow('implemented-without-work');
  });

  test('another session, or another role in between, gets its row', async () => {
    const other = await journal(edited);
    await appendParticipant({
      environment,
      file: other,
      fields: { ...fields, address: 'peer:two' },
      now,
      policy: 'own-private',
    });
    expect(rows(await readFile(other, 'utf8'))).toBe(2);
    const led = await journal(edited.replace('role: edited', 'role: led'));
    await appendParticipant({
      environment,
      file: led,
      fields,
      now,
      policy: 'own-private',
    });
    expect(rows(await readFile(led, 'utf8'))).toBe(2);
  });
});
