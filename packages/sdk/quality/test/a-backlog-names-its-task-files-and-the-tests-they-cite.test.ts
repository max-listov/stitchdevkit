import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';

/*
 * Three things an audit of a private workspace found that the backlog check let through: a task
 * file without the date its name is made of, tasks whose evidence cites test files the paired
 * source repository never had, and one defect filed twice by two requesters.
 */

const tempRoot = temporaryRoots();
const SINCE = '2026-11-20 12:00 +08:00';
const AFTER = '2026-11-24 10:00 +08:00';

function taskDoc(input: {
  status: string;
  title?: string;
  body?: string;
  created?: string;
}): string {
  const at = input.created ?? AFTER;
  return `---
title: ${input.title ?? 'Example task'}
description: Fixture description
status: ${input.status}
created: ${at}
updated: ${at}
${input.status === 'done' ? `completed: ${at}\n` : ''}participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    address: peer:one
    at: ${at}
category: bug
priority: normal
---

${input.body ?? '## Plan\n\n- [ ] Do it.\n'}`;
}

async function tree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
}

const reasonsOf = (
  list: readonly { reason: string; file: string; token: string }[],
  reason: string,
) =>
  list
    .filter((finding) => finding.reason === reason)
    .map((finding) => [path.basename(finding.file), finding.token]);

test('a task file whose name does not start with its date is refused by name, in any stage', async () => {
  const root = await tempRoot('backlog-task-names-');
  await tree(root, {
    'docs/backlog/done/declared-public-release-probes.md': taskDoc({ status: 'done' }),
    'docs/backlog/planned/2026-11-24-dated.md': taskDoc({ status: 'planned' }),
  });
  const report = await inspectBacklogContract({ root, vocabulary: 'en' });
  expect(reasonsOf(report.findings, 'task-name-undated')).toEqual([
    ['declared-public-release-probes.md', 'declared-public-release-probes.md'],
  ]);
});

describe('a private workspace checks the source files its tasks cite in the paired source checkout', () => {
  const body = (cited: string) => `## Plan

- [x] Prove it.
  Done: \`bun test ${cited}\` is green.
`;
  async function workspace(sourceFiles: Record<string, string> | null) {
    const parent = await tempRoot('backlog-paired-');
    const root = path.join(parent, 'project-dev');
    await tree(root, {
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/project-dev',
          project: 'project',
          policy: 'own-private',
        },
        source: {
          repositoryId: 'example/project',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
        rules: { taskEvidenceSince: SINCE, vocabulary: 'en' },
      }),
      'docs/backlog/in-progress/2026-11-24-open.md': taskDoc({
        status: 'in-progress',
        body: body('test/split-into-two.test.ts'),
      }),
      'docs/backlog/planned/2026-11-24-present.md': taskDoc({
        status: 'planned',
        body: body('test/present.test.ts'),
      }),
      'docs/backlog/done/2026-11-24-closed.md': taskDoc({
        status: 'done',
        body: body('test/also-never-there.test.ts'),
      }),
    });
    if (sourceFiles !== null)
      await tree(path.join(parent, 'project'), {
        '.passport.json': JSON.stringify({
          schemaVersion: 1,
          identity: { repositoryId: 'example/project' },
        }),
        ...sourceFiles,
      });
    return root;
  }

  test('a cited test the source has neither in its tree nor its history is refused for an open task and named for a closed one', async () => {
    const root = await workspace({ 'test/present.test.ts': 'test("x", () => {});\n' });
    const report = await inspectBacklogContract({ root });
    expect(reasonsOf(report.findings, 'evidence-paths-exist')).toEqual([
      ['2026-11-24-open.md', 'test/split-into-two.test.ts'],
    ]);
    expect(
      report.findings.find((f) => f.token === 'test/split-into-two.test.ts')?.hint,
    ).toContain('example/project');
    expect(reasonsOf(report.unsettleable, 'evidence-paths-exist')).toEqual([
      ['2026-11-24-closed.md', 'test/also-never-there.test.ts'],
    ]);
    expect(reasonsOf(report.warnings, 'paired-source-unchecked')).toEqual([]);
  });

  test('a file of the workspace itself is cited as lawfully as one of its source, now or in its history, and one in neither is refused', async () => {
    const root = await workspace({ 'test/present.test.ts': 'test("x", () => {});\n' });
    const own = (name: string, cited: string) =>
      tree(root, {
        [`docs/backlog/planned/2026-11-24-${name}.md`]: taskDoc({
          status: 'planned',
          body: body(cited),
        }),
      });
    await tree(root, {
      'test/own.test.ts': 'test("x", () => {});\n',
      'scripts/pictures/queue.ts': 'export {};\n',
      'scripts/pictures/removed.ts': 'export {};\n',
    });
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      [
        '-c',
        'user.name=Example',
        '-c',
        'user.email=example@example.com',
        'commit',
        '-qm',
        'own files',
      ],
    ])
      await requireProcess(['git', '-C', root, ...args], root);
    await rm(path.join(root, 'scripts/pictures/removed.ts'));
    await own('own-test', 'test/own.test.ts');
    await own('own-script', 'scripts/pictures/queue.ts');
    await own('own-removed', 'scripts/pictures/removed.ts');
    await own('own-absent', 'scripts/pictures/no-such-file.ts');
    const report = await inspectBacklogContract({ root });
    expect(reasonsOf(report.findings, 'evidence-paths-exist').toSorted()).toEqual([
      ['2026-11-24-open.md', 'test/split-into-two.test.ts'],
      ['2026-11-24-own-absent.md', 'scripts/pictures/no-such-file.ts'],
    ]);
  });

  test('a path written from the root of one workspace package is that package, and two packages or none name the full paths', async () => {
    const root = await workspace({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/a/package.json': '{"name":"a"}\n',
      'packages/b/package.json': '{"name":"b"}\n',
      'packages/a/test/only-in-a.test.ts': 'test("x", () => {});\n',
      'packages/a/test/in-both.test.ts': 'test("x", () => {});\n',
      'packages/b/test/in-both.test.ts': 'test("x", () => {});\n',
      'packages/a/src/deep/plan.ts': 'export {};\n',
      'test/present.test.ts': 'test("x", () => {});\n',
    });
    const source = path.join(path.dirname(root), 'project');
    for (const args of [
      ['init', '-q'],
      ['add', '--all'],
      [
        '-c',
        'user.email=fixture-user@example.invalid',
        '-c',
        'user.name=fixture',
        'commit',
        '-q',
        '-m',
        'fixture',
      ],
    ])
      await requireProcess(['git', '-C', source, ...args], source);
    const cite = (file: string, cited: string) =>
      writeFile(
        path.join(root, 'docs/backlog/in-progress', file),
        taskDoc({ status: 'in-progress', body: body(cited) }),
      );
    await cite('2026-11-24-open.md', 'test/only-in-a.test.ts');
    await cite('2026-11-24-both.md', 'test/in-both.test.ts');
    await cite('2026-11-24-deep.md', 'deep/plan.ts');
    const report = await inspectBacklogContract({ root });
    expect(reasonsOf(report.findings, 'evidence-paths-exist').sort()).toEqual([
      ['2026-11-24-both.md', 'test/in-both.test.ts'],
      ['2026-11-24-deep.md', 'deep/plan.ts'],
    ]);
    const hint = (token: string) =>
      report.findings.find((finding) => finding.token === token)?.hint ?? '';
    expect(hint('test/in-both.test.ts')).toContain(
      'more than one workspace package holds it (`packages/a/test/in-both.test.ts`, `packages/b/test/in-both.test.ts`), so cite the full path',
    );
    expect(hint('deep/plan.ts')).toContain(
      'the full path is likely `packages/a/src/deep/plan.ts`',
    );
  });

  test('a source checkout that cannot be found is said once, and no cited source path is judged', async () => {
    const root = await workspace(null);
    const report = await inspectBacklogContract({ root });
    expect(reasonsOf(report.findings, 'evidence-paths-exist')).toEqual([]);
    const unchecked = report.warnings.filter(
      (f) => f.reason === 'paired-source-unchecked',
    );
    expect(unchecked).toHaveLength(1);
    expect(unchecked[0]?.hint).toContain('client-source-checkout-not-found');
    /* An explicit checkout is taken where it is said to be. */
    const elsewhere = await tempRoot('backlog-source-elsewhere-');
    await tree(elsewhere, {
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/project' },
      }),
      'test/present.test.ts': '\n',
    });
    const explicit = await inspectBacklogContract({ root, sourceCheckout: elsewhere });
    expect(reasonsOf(explicit.findings, 'evidence-paths-exist')).toEqual([
      ['2026-11-24-open.md', 'test/split-into-two.test.ts'],
    ]);
  });
});

test('in a repository without a pair, a path from the root of one workspace package is accepted, an excluded package does not answer, and a refusal names the full path', async () => {
  const root = await tempRoot('backlog-local-packages-');
  const body = (cited: string) =>
    `## Plan\n\n- [x] Prove it.\n  Done: \`bun test ${cited}\` is green.\n`;
  await tree(root, {
    '.passport.json': JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/project', project: 'project' },
      rules: { taskEvidenceSince: SINCE, vocabulary: 'en' },
    }),
    'package.json': JSON.stringify({ workspaces: ['packages/*', '!packages/b'] }),
    'packages/a/package.json': '{"name":"a"}\n',
    'packages/b/package.json': '{"name":"b"}\n',
    'packages/a/test/only-in-a.test.ts': 'test("x", () => {});\n',
    'packages/a/test/in-both.test.ts': 'test("x", () => {});\n',
    'packages/b/test/in-both.test.ts': 'test("x", () => {});\n',
    'packages/a/src/deep/plan.ts': 'export {};\n',
    'docs/backlog/in-progress/2026-11-24-open.md': taskDoc({
      status: 'in-progress',
      body: body('test/only-in-a.test.ts'),
    }),
    'docs/backlog/in-progress/2026-11-24-both.md': taskDoc({
      status: 'in-progress',
      body: body('test/in-both.test.ts'),
    }),
    'docs/backlog/in-progress/2026-11-24-deep.md': taskDoc({
      status: 'in-progress',
      body: body('deep/plan.ts'),
    }),
  });
  for (const args of [
    ['init', '-q'],
    ['add', '--all'],
    [
      '-c',
      'user.email=fixture-user@example.invalid',
      '-c',
      'user.name=fixture',
      'commit',
      '-q',
      '-m',
      'fixture',
    ],
  ])
    await requireProcess(['git', '-C', root, ...args], root);
  const report = await inspectBacklogContract({ root });
  /* `packages/b` is excluded, so `test/in-both.test.ts` has one package that answers it. */
  expect(reasonsOf(report.findings, 'evidence-paths-exist')).toEqual([
    ['2026-11-24-deep.md', 'deep/plan.ts'],
  ]);
  expect(
    report.findings.find((finding) => finding.token === 'deep/plan.ts')?.hint,
  ).toContain('the full path is likely `packages/a/src/deep/plan.ts`');
});

test('two open tasks that name the same defect are a warning naming both; unrelated tasks are not', async () => {
  const root = await tempRoot('backlog-duplicates-');
  await tree(root, {
    'docs/backlog/inbox/2026-11-24-registry-metadata-size-cap.md': taskDoc({
      status: 'inbox',
      title:
        'Raise or work around the 32 MiB limit in devkit-deps for large npm packages like @prisma/client',
    }),
    'docs/backlog/inbox/2026-11-24-large-registry-metadata-limit.md': taskDoc({
      status: 'inbox',
      title:
        'Remove the devkit-deps upgrade refusal on packages with npm metadata above 32 MiB (@prisma/client)',
    }),
    'docs/backlog/planned/2026-11-24-devkit-deps-catalogs.md': taskDoc({
      status: 'planned',
      title: 'devkit-deps upgrades catalog: dependencies of npm packages',
    }),
    'docs/backlog/done/2026-11-20-older-limit.md': taskDoc({
      status: 'done',
      title: 'devkit-deps refuses @prisma/client above 32 MiB',
    }),
  });
  const report = await inspectBacklogContract({ root, vocabulary: 'en' });
  const duplicates = report.warnings.filter(
    (f) => f.reason === 'possible-duplicate-task',
  );
  expect(duplicates.map((f) => [path.basename(f.file), f.token])).toEqual([
    [
      '2026-11-24-large-registry-metadata-limit.md',
      '2026-11-24-registry-metadata-size-cap.md',
    ],
  ]);
  expect(duplicates[0]?.hint).toContain('32, @prisma/client, mib');
  expect(report.findings.filter((f) => f.reason === 'possible-duplicate-task')).toEqual(
    [],
  );
});
