import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runStampCli } from '../src/cli-stamp.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();
const tempRoot = temporaryRoots();
const DRAFT = '---\ntitle: A draft\nstatus: inbox\n---\n\nBody.\n';
const ROW = 'role=authored,harness=Harness,model=Model,address=host-a:session-a';

async function draft(passport?: object) {
  const root = await tempRoot('participant-command-');
  const file = path.join(root, 'draft.md');
  await writeFile(file, DRAFT);
  if (passport)
    await writeFile(path.join(root, '.passport.json'), JSON.stringify(passport));
  const stamp = async (args: readonly string[], cwd = root) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runStampCli(args, {
      cwd,
      environment,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { root, file, stamp, text: () => readFile(file, 'utf8') };
}

const passport = (policy?: string) => ({
  schemaVersion: 1,
  identity: {
    repositoryId: 'example/test',
    project: 'test',
    ...(policy === undefined ? {} : { policy }),
  },
});

test('one command dates and signs a draft no passport governs, by one reading of the clock', async () => {
  const { stamp, text } = await draft();
  const written = await stamp([
    '--created',
    '--participant',
    ROW,
    '--project',
    'sample',
    '--participant-policy',
    'own-private',
    'draft.md',
  ]);
  expect(written).toMatchObject({ code: 0, err: '' });
  const [, stampedAt = ''] = /^created: (.+)$/m.exec(await text()) ?? [];
  expect(stampedAt).not.toBe('');
  expect(await text()).toContain(
    [
      `created: ${stampedAt}`,
      `updated: ${stampedAt}`,
      'participants:',
      '  - role: authored',
      '    harness: Harness',
      '    model: Model',
      '    address: host-a:session-a',
      '    project: sample',
      `    at: ${stampedAt}`,
    ].join('\n'),
  );
});

test('one refusal names every missing part and the command, and the draft is not touched', async () => {
  const { stamp, text } = await draft();
  const refused = await stamp(['--created', '--participant', 'authored', 'draft.md']);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain(
    'missing harness, model, address, --project, --participant-policy',
  );
  expect(refused.err).toContain(
    "devkit quality stamp --created --participant 'role=authored,harness=<harness>,model=<runtime-model>,address=<machine>:<session>' --project '<project-key>' --participant-policy '<own-private|public-source|client-source>' 'draft.md'",
  );
  expect(await text()).toBe(DRAFT);
});

test('the command of a refusal keeps what was given, commas and quotes included', async () => {
  const { stamp } = await draft();
  const row = JSON.stringify({ role: 'authored', harness: "A, 'B'", model: 'Model' });
  const refused = await stamp([
    '--participant',
    row,
    '--project',
    'sample',
    '--participant-policy',
    'nobody',
    'draft.md',
  ]);
  expect(refused.err).toContain('missing address, --participant-policy');
  expect(refused.err).toContain(`"harness":"A, '\\''B'\\''"`);
  expect(refused.err).toContain("--project 'sample'");
  expect(refused.err).not.toContain('nobody');
});

test('a public row owes no address and no project, and a human row no AI field', async () => {
  const open = await draft();
  expect(
    await open.stamp([
      '--participant',
      'role=authored,harness=Harness,model=Model',
      '--participant-policy',
      'public-source',
      'draft.md',
    ]),
  ).toMatchObject({ code: 0 });
  const human = await draft();
  expect(
    await human.stamp([
      '--participant',
      'role=validated,name=Example Author',
      '--participant-policy',
      'own-private',
      'draft.md',
    ]),
  ).toMatchObject({ code: 0 });
});

test('the passport of the caller names the project of a draft outside it', async () => {
  const { file, stamp, text } = await draft();
  const caller = await draft(passport('own-private'));
  const args = ['--participant', ROW, '--participant-policy', 'own-private', file];
  expect(await stamp(args, caller.root)).toMatchObject({ code: 0 });
  expect(await text()).toContain('project: test');
});

test('a document of a project is signed as before, and an outbox follows its recipient', async () => {
  const governed = await draft(passport('own-private'));
  expect(await governed.stamp(['--participant', ROW, 'draft.md'])).toMatchObject({
    code: 0,
  });
  expect(await governed.text()).toContain('project: test');

  const outbox = await draft({
    ...passport('own-private'),
    rules: { outboxRecipientPolicies: { open: 'public-source' } },
  });
  const folder = path.join(outbox.root, 'docs/outbox/open');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'task.md'), DRAFT);
  const sent = await outbox.stamp([
    '--participant',
    'role=authored,harness=Harness,model=Model',
    'docs/outbox/open/task.md',
  ]);
  expect(sent).toMatchObject({ code: 0, err: '' });
});
