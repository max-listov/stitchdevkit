import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import type { BacklogFinding } from '../src/backlog-contract-schema.ts';

const temporary = temporaryRoots();
const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
const registry = 'data/raw-artifacts.json';
/* A record nobody may rewrite: the quoted path names a task of a repository that is gone. */
const record = [
  '---',
  'title: Example record',
  'type: research',
  '---',
  '',
  'The text below is verbatim.',
  '',
  '> Open `docs/backlog/inbox/2026-01-02-example-target.md` and take it.',
  '',
].join('\n');
const quotedLine = 8;
const task = (body: string) =>
  `---\ntitle: Example\ndescription: It is broken\nstatus: inbox\ncreated: 2026-11-01\nupdated: 2026-11-01\ncategory: bug\npriority: normal\n---\n\n${body}\n`;

async function project(input: {
  record: string;
  taskBody?: string;
  documentationRoots?: string[];
}) {
  const root = await temporary('verbatim-record-');
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  await mkdir(path.join(root, 'data'), { recursive: true });
  await mkdir(path.join(root, path.dirname(input.record)), { recursive: true });
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/fixture', project: 'fixture' },
      rules: { rawArtifactRegistry: registry },
      ...(input.documentationRoots
        ? { layout: { documentationRoots: input.documentationRoots } }
        : {}),
    }),
  );
  await writeFile(path.join(root, registry), JSON.stringify({ schemaVersion: 1 }));
  await writeFile(path.join(root, input.record), record);
  await writeFile(
    path.join(root, 'docs/backlog/inbox/2026-11-09-task.md'),
    task(input.taskBody ?? 'Nothing to see.'),
  );
  return root;
}

/** The place the hint offers, as the report prints it. */
function offeredPlace(finding: BacklogFinding | undefined): string | null {
  return (
    /move it unchanged to (\S+\/sources)\/<name>\.md \(or \1\/<slug>\/<name>\.md\)/.exec(
      finding?.hint ?? '',
    )?.[1] ?? null
  );
}

test('a quoted stage path in a document is still a finding, and its hint leads to a seal the registry accepts', async () => {
  const research = 'docs/research/2026-01-02-record.md';
  const root = await project({ record: research });
  const before = await inspectBacklogContract({ root });
  const quoted = before.findings.find((finding) => finding.file === research);
  /* A blockquote is markup, not a seal: the line stays a finding. */
  expect(quoted).toMatchObject({ line: quotedLine, reason: 'stage-in-reference' });
  expect(quoted?.hint).toContain('rules.rawArtifactRegistry');
  expect(quoted?.hint).not.toContain('/evidence/');
  const place = offeredPlace(quoted);
  expect(place).toBe('docs/sources');

  /* Following the hint literally, bytes unchanged. */
  const sealed = `${place}/2026-01-02-record.md`;
  await mkdir(path.join(root, path.dirname(sealed)), { recursive: true });
  await rename(path.join(root, research), path.join(root, sealed));
  await writeFile(
    path.join(root, registry),
    JSON.stringify({
      schemaVersion: 1,
      files: [
        { path: sealed, sha256: createHash('sha256').update(record).digest('hex') },
      ],
    }),
  );
  const after = await inspectBacklogContract({ root });
  expect(after.findings).toEqual([]);
  expect(after.unsettleable).toContainEqual(
    expect.objectContaining({ file: sealed, reason: 'registered-raw-artifact' }),
  );
  expect(await Bun.file(path.join(root, sealed)).text()).toBe(record);
  const run = await runProcess([process.execPath, cli, 'backlog', root], process.cwd());
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain('✅ backlog contract');
});

test('the seal is offered under the resolved root, not under the declared pattern', async () => {
  const file = 'projects/alpha/docs/research/2026-01-02-record.md';
  const root = await project({
    record: file,
    documentationRoots: ['docs', 'projects/*/docs'],
  });
  const report = await inspectBacklogContract({ root });
  const quoted = report.findings.find((finding) => finding.file === file);
  expect(quoted).toMatchObject({ reason: 'stage-in-reference' });
  expect(offeredPlace(quoted)).toBe('projects/alpha/docs/sources');
});

test('a file under a backlog root is offered no seal, since it is never a raw artifact', async () => {
  const root = await project({
    record: 'docs/research/2026-01-02-record.md',
    taskBody: 'See docs/backlog/inbox/2026-01-02-example-target.md first.',
  });
  await writeFile(path.join(root, 'docs/backlog/README.md'), record);
  const report = await inspectBacklogContract({ root });
  for (const file of [
    'docs/backlog/README.md',
    'docs/backlog/inbox/2026-11-09-task.md',
  ]) {
    const found = report.findings.find((finding) => finding.file === file);
    expect(found).toMatchObject({ reason: 'stage-in-reference' });
    expect(found?.hint).not.toContain('rawArtifactRegistry');
  }
});
