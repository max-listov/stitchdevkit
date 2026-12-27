import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import { inspectDocumentBody } from '../src/task-body-document.ts';
import { statedTask } from './fixtures/stated-task.ts';

const tempRoot = temporaryRoots();
const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
const SINCE = '2026-11-20 12:00 +08:00';
const AFTER = '2026-11-24 10:00 +08:00';
const BEFORE = '2026-11-19 10:00 +08:00';

function taskDoc(input: {
  status: string;
  created: string;
  completed?: string;
  at?: string;
  extra?: string;
  body: string;
}): string {
  return `---
title: Example task
description: It is broken
status: ${input.status}
created: ${input.created}
updated: ${input.created}
${input.completed ? `completed: ${input.completed}\n` : ''}participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    address: peer:one
    at: ${input.at ?? input.created}
${input.extra ? `${input.extra}\n` : ''}category: improvement
priority: normal
---

${input.body}`;
}

async function createRepo(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('task-evidence-');
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, statedTask(full, content));
  }
  return root;
}

describe('false-checkbox-evidence', () => {
  test('refuses empty or placeholder evidence, quoted placeholders, nested steps and moved or rejected lines under a tick, and reads no meaning into prose', async () => {
    const root = await createRepo({
      'docs/backlog/in-progress/2026-11-24-bad.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Plan

- [x] Empty field.
  Done:
- [x] Dash placeholder.
  Done: —
- [x] Quoted placeholder.
  Done: \`—\`
- [x] Evidence that opens with the moved label.
  Done: Moved: the screen split → \`2026-11-24-next.md\`.
- [x] A rejected part under the tick.
  Done: the cache in \`src/check.ts\`.
  - Rejected: the second cache — not needed.
- [x] Parent with bad substep.
  Done: parent done in \`src/check.ts\`.
  - [x] Substep with a placeholder.
    Done: TODO

## Acceptance

- [x] Stock word.
  Verified: ok
`,
      }),
      'docs/backlog/in-progress/2026-11-24-good.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Plan

- [x] Reject marker names in prose and past-tense bug descriptions.
  Done: detector handles \`Moved\` and \`\` \`skipped\` \`\` markers in \`src/check.ts\`; the repeated refusal did not work before the fix, the logic is moved into a module from the old file.
- [x] Prose that reads like a confession is still prose.
  Done: postponed to the next sprint; does not work on CI yet; Moved to another task.

## Acceptance

- [x] Prose under the acceptance is not judged by its words.
  Verified: integration test skipped on host; not verified on a real stand; did not run it locally; 0 of 3 scenarios.

- [x] Zero skipped formats are allowed.
  Verified: 10 of 10 passed, 0 skipped, skipped: 0, skipped=0, 0 tests skipped, with no skipped.
- [x] Backticked file path containing -skipped- does not false-fail.
  Verified: \`tests/a-skipped-test-accounting.test.ts\`.
- [x] Backticked command containing -skipped- does not false-fail.
  Verified: \`bun test tests/a-skipped-test-accounting.test.ts\`
`,
      }),
      'tests/a-skipped-test-accounting.test.ts': 'export const ok = true;\n',
      'docs/backlog/in-progress/2026-11-19-adopted-later.md': taskDoc({
        status: 'in-progress',
        created: BEFORE,
        at: AFTER,
        body: `## Acceptance

- [x] Older task picked up after threshold.
  Verified: n/a
`,
      }),
      'docs/backlog/done/2026-11-19-history.md': taskDoc({
        status: 'done',
        created: BEFORE,
        completed: BEFORE,
        body: `## Acceptance

- [x] Historical note before threshold.
  Verified: skipped before adoption.
`,
      }),
      'src/check.ts': 'export const ok = true;\n',
    });

    const report = await inspectBacklogContract({
      root,
      vocabulary: 'en',
      taskBodySince: SINCE,
      taskEvidenceSince: SINCE,
    });
    const ownBad = report.findings.filter(
      (finding) =>
        finding.reason === 'false-checkbox-evidence' &&
        finding.file.endsWith('2026-11-24-bad.md'),
    );
    expect(ownBad.map((finding) => finding.token)).toEqual([
      'Done:',
      'Done:',
      'Done:',
      'Moved:',
      'Rejected:',
      'Done:',
      'Verified:',
    ]);
    /* Older task with participant entry at or after taskEvidenceSince owes evidence rules. */
    expect(
      report.findings
        .filter((finding) => finding.file.endsWith('2026-11-19-adopted-later.md'))
        .map((finding) => [finding.reason, finding.token]),
    ).toEqual([['false-checkbox-evidence', 'Verified:']]);
    /* No duplicate ticked-without-evidence on empty fields already refused as false-checkbox-evidence. */
    expect(
      report.findings.filter((finding) => finding.reason === 'ticked-without-evidence'),
    ).toEqual([]);
    /* Clean task (with past-tense, refactoring prose, zero-skipped variants) and historical record stay clean. */
    expect(
      report.findings.filter((finding) => finding.file.endsWith('2026-11-24-good.md')),
    ).toEqual([]);
    expect(
      report.findings.filter((finding) => finding.file.endsWith('2026-11-19-history.md')),
    ).toEqual([]);
  });

  test('refuses missing done/verified evidence under [x] even when taskEvidenceSince is enabled without taskBodySince', async () => {
    const root = await createRepo({
      'docs/backlog/in-progress/2026-11-24-no-field.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Plan

- [x] Closed without any evidence line.
`,
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskEvidenceSince: SINCE,
      vocabulary: 'en',
    });
    expect(report.findings.map((finding) => [finding.reason, finding.token])).toEqual([
      ['false-checkbox-evidence', 'Done:'],
    ]);
  });
});

describe('evidence-paths-exist', () => {
  test('verifies cited paths, commands, substeps, symlink escape, historical threshold and paired private workspace boundaries', async () => {
    const outside = await tempRoot('outside-target-');
    await writeFile(path.join(outside, 'secret.ts'), 'export const x = 1;\n');

    const root = await createRepo({
      'src/real.ts': 'export const value = 1;\n',
      'tests/real.test.ts': 'export const suite = 1;\n',
      'docs/backlog/in-progress/2026-11-24-paths.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Plan

- [x] Valid file with line range, URL, scoped package and cross-repo ref.
  Done: \`src/real.ts:1-10\`, \`@scope/pkg.js\`, URL \`https://example.invalid/a/b.ts\`, cross-repo \`other/repo:docs/a.md\`.
  - [x] Substep missing path.
    Done: \`src/substep-missing.ts\`.
- [x] Missing source file and symlink escape.
  Done: \`src/missing.ts:42\` and \`src/escape.ts\`.

## Acceptance

- [x] Existing test with case suffix, filtered pattern, and --cwd / -C command invocations.
  Verified: \`tests/real.test.ts::checks the real case\`, \`bun test -t "rejects src/missing.ts" tests/real.test.ts\`, \`bun run --cwd packages/sdk test/other.test.ts\`, \`git -C ../other diff src/other.ts\`.
- [x] Missing test path and missing command arg.
  Verified: \`tests/gone.test.ts::missing case\` and \`bun test tests/missing-cmd.test.ts\`.
`,
      }),
      'docs/backlog/done/2026-11-19-old-paths.md': taskDoc({
        status: 'done',
        created: BEFORE,
        completed: BEFORE,
        body: `## Plan

- [x] Historical missing path before threshold.
  Done: \`src/historical-deleted.ts\`.
`,
      }),
    });
    await symlink(path.join(outside, 'secret.ts'), path.join(root, 'src/escape.ts'));

    const report = await inspectBacklogContract({
      root,
      taskEvidenceSince: SINCE,
      vocabulary: 'en',
    });
    const missing = report.findings.filter(
      (finding) => finding.reason === 'evidence-paths-exist',
    );
    expect(missing.map((finding) => finding.token)).toEqual([
      'src/substep-missing.ts',
      'src/missing.ts',
      'src/escape.ts',
      'tests/gone.test.ts',
      'tests/missing-cmd.test.ts',
    ]);
    expect(
      report.findings.filter((finding) =>
        finding.file.endsWith('2026-11-19-old-paths.md'),
      ),
    ).toEqual([]);

    /* Paired private workspace shares docs/ and scripts/ top-level dirs with source repo:
       source-owned docs/architecture/ and scripts/ must not false-fail, while private docs/research/
       and docs/backlog/ paths are still verified locally. */
    const privateWorkspace = await createRepo({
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
      'scripts/local-helper.ts': 'export const helper = true;\n',
      'docs/research/real.md': '# Note\n',
      'docs/backlog/in-progress/2026-11-24-private.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Plan

- [x] Cites source repo paths (including colliding docs/architecture and scripts/) and real local doc.
  Done: \`packages/sdk/src/feature.ts:10\`, \`docs/architecture/contract.md\`, \`scripts/gates.ts\` and \`docs/research/real.md\`.
- [x] Cites missing private doc and missing backlog task.
  Done: \`docs/research/missing.md\` and \`docs/backlog/planned/missing.md\`.
`,
      }),
    });
    const privateReport = await inspectBacklogContract({ root: privateWorkspace });
    expect(
      privateReport.findings
        .filter((finding) => finding.reason === 'evidence-paths-exist')
        .map((finding) => finding.token),
    ).toEqual(['docs/research/missing.md', 'docs/backlog/planned/missing.md']);
  });
});

describe('broken-transfer-target', () => {
  test('handles multiline transfers, arrows in conditions, markdown links, cross-repo registry, empty/stop-word conditions, prospective self-transfer and historical threshold', async () => {
    const root = await createRepo({
      'docs/backlog/planned/2026-11-24-linked-target.md': taskDoc({
        status: 'planned',
        created: AFTER,
        extra: 'related: 2026-11-24-source.md',
        body: '## Plan\n\n- [ ] Follow-up work.\n',
      }),
      'docs/backlog/planned/2026-11-24-condition-target.md': taskDoc({
        status: 'planned',
        created: AFTER,
        body: '## Acceptance\n\n- [ ] Check the notarisation on Mac and the bundle signature.\n',
      }),
      'docs/backlog/planned/2026-11-24-unrelated-target.md': taskDoc({
        status: 'planned',
        created: AFTER,
        body: '## Plan\n\n- [ ] Change the button colour to blue.\n',
      }),
      'docs/backlog/in-progress/2026-11-24-source.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Acceptance

- Moved: check the cache migration → \`2026-11-24-linked-target.md\`.
- Moved: check the cache migration in parentheses → (2026-11-24-linked-target.md)
- Moved: check the return in-progress → planned
  → task \`2026-11-24-linked-target.md\`.
- Moved: check the notarisation on Mac →
  [notarisation](2026-11-24-condition-target.md)
- Moved: a remote scenario → example/other:2026-11-24-remote.md
- Moved: a lost condition without an arrow
- Moved: → 2026-11-24-linked-target.md
- Moved: UI → 2026-11-24-unrelated-target.md
- Moved: a non-markdown target → docs/notes.txt
- Moved: an unregistered key → unknown/repo:2026-11-24-remote.md
- Moved: a missing target → 2026-11-24-missing.md
- Moved: a self-reference → 2026-11-24-source.md
- Moved: check the certificate rotation → 2026-11-24-unrelated-target.md
`,
      }),
      'docs/backlog/done/2026-11-19-old-transfer.md': taskDoc({
        status: 'done',
        created: BEFORE,
        completed: BEFORE,
        body: `## Acceptance

- Moved: a historical record without a target
`,
      }),
    });

    const report = await inspectBacklogContract({
      root,
      vocabulary: 'en',
      taskEvidenceSince: SINCE,
      registeredKeys: ['example/other'],
    });
    const broken = report.findings.filter(
      (finding) => finding.reason === 'broken-transfer-target',
    );
    expect(broken.map((finding) => finding.token)).toEqual([
      'a lost condition without an arrow',
      '→ 2026-11-24-linked-target.md',
      '2026-11-24-unrelated-target.md',
      'docs/notes.txt',
      'unknown/repo:2026-11-24-remote.md',
      '2026-11-24-missing.md',
      '2026-11-24-source.md',
      '2026-11-24-unrelated-target.md',
    ]);
    expect(
      report.findings.filter((finding) =>
        finding.file.endsWith('2026-11-19-old-transfer.md'),
      ),
    ).toEqual([]);

    /* Prospective self-transfer (`in-progress/source.md` inspected at future `done/source.md`) refuses same basename. */
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/fixture', project: 'fixture' },
        rules: { taskEvidenceSince: SINCE, vocabulary: 'en' },
      }),
    );
    const prospectiveSelf = await inspectDocumentBody({
      root,
      file: 'docs/backlog/done/2026-11-24-source.md',
      markdown: taskDoc({
        status: 'done',
        created: AFTER,
        completed: AFTER,
        body: `## Acceptance

- Moved: a self-reference at closing → 2026-11-24-source.md
`,
      }),
    });
    expect(
      prospectiveSelf
        .filter((finding) => finding.reason === 'broken-transfer-target')
        .map((finding) => finding.hint),
    ).toEqual([expect.stringContaining('same task')]);
  });
});

describe('copy-paste-evidence', () => {
  test('refuses 3+ byte-identical acceptance proofs, allows 2 identical, and skips records before taskEvidenceSince', async () => {
    const root = await createRepo({
      'docs/backlog/in-progress/2026-11-24-copypaste.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Acceptance

- [x] Criterion A.
  Verified: bun run gates passed.
- [x] Criterion B.
  Verified: bun run gates passed.
- [x] Criterion C.
  Verified: bun run gates passed.
`,
      }),
      'docs/backlog/in-progress/2026-11-24-distinct.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body: `## Acceptance

- [x] Criterion A.
  Verified: shared check output.
- [x] Criterion B.
  Verified: shared check output.
- [x] Criterion C.
  Verified: distinct assertion in unit test.
`,
      }),
      'docs/backlog/done/2026-11-19-old-copypaste.md': taskDoc({
        status: 'done',
        created: BEFORE,
        completed: BEFORE,
        body: `## Acceptance

- [x] Criterion A.
  Verified: same historical line.
- [x] Criterion B.
  Verified: same historical line.
- [x] Criterion C.
  Verified: same historical line.
`,
      }),
    });

    const report = await inspectBacklogContract({
      root,
      taskEvidenceSince: SINCE,
      vocabulary: 'en',
    });
    expect(
      report.findings
        .filter((finding) => finding.reason === 'copy-paste-evidence')
        .map((finding) => [path.basename(finding.file), finding.token]),
    ).toEqual([['2026-11-24-copypaste.md', '3x Verified:']]);
  });
});

describe('edited-after-completed', () => {
  test('warns on dirty files at exact +60s boundary and subdirectory git roots, accounts for warnings in outsideFindings, and stays silent outside git or before threshold', async () => {
    const completed = '2026-11-24 09:00 +08:00';
    const root = await createRepo({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/fixture', project: 'fixture' },
        rules: { taskEvidenceSince: SINCE, vocabulary: 'en' },
      }),
      'src/edited.ts': 'export const v = 1;\n',
      'src/clean.ts': 'export const c = 1;\n',
      'src/historical.ts': 'export const h = 1;\n',
      'docs/backlog/done/2026-11-24-closed.md': taskDoc({
        status: 'done',
        created: '2026-11-24 08:30 +08:00',
        completed,
        body: `## Plan

- [x] Implement feature.
  Done: \`src/edited.ts:1\` and \`src/clean.ts:1\`.

## Acceptance

- [x] Verified.
  Verified: unit test passed.
`,
      }),
      'docs/backlog/done/2026-11-19-old-closed.md': taskDoc({
        status: 'done',
        created: BEFORE,
        completed: BEFORE,
        body: `## Plan

- [x] Historical implementation.
  Done: \`src/historical.ts:1\`.
`,
      }),
    });

    /* Outside a Git work tree: never emit false working-tree warnings even with later mtime. */
    const later = new Date('2026-11-24T02:30:00Z'); // 10:30 +08:00
    await utimes(path.join(root, 'src/edited.ts'), later, later);
    expect((await inspectBacklogContract({ root })).warnings).toEqual([]);

    const git = (...args: string[]) =>
      requireProcessSync(['git', '-C', root, ...args], process.cwd());
    git('init', '-b', 'main');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'fixture');
    git('add', '.');
    git('commit', '-m', 'closed task');

    /* Clean committed tree: no warning even when mtime is later. */
    await utimes(path.join(root, 'src/clean.ts'), later, later);
    const cleanReport = await inspectBacklogContract({ root });
    expect(cleanReport.findings).toEqual([]);
    expect(cleanReport.warnings).toEqual([]);

    /* Dirty file before threshold (historical done/ task): no warning. */
    await writeFile(path.join(root, 'src/historical.ts'), 'export const h = 2;\n');
    await utimes(path.join(root, 'src/historical.ts'), later, later);

    /* Modify src/edited.ts within the same minute as completed (09:00:59 +08:00): still no warning. */
    const sameMinute = new Date('2026-11-24T01:00:59Z');
    await writeFile(path.join(root, 'src/edited.ts'), 'export const v = 2;\n');
    await utimes(path.join(root, 'src/edited.ts'), sameMinute, sameMinute);
    expect((await inspectBacklogContract({ root })).warnings).toEqual([]);

    /* Exact +60s boundary (09:01:00.000 +08:00): strictly after minute of 09:00 -> warning fires. */
    const nextMinute = new Date('2026-11-24T01:01:00.000Z');
    await utimes(path.join(root, 'src/edited.ts'), nextMinute, nextMinute);
    const dirtyReport = await inspectBacklogContract({ root });
    expect(dirtyReport.findings).toEqual([]);
    expect(
      dirtyReport.warnings.map((warning) => [warning.reason, warning.token]),
    ).toEqual([['edited-after-completed', 'src/edited.ts']]);
    expect(dirtyReport.outsideFindings).toBeGreaterThanOrEqual(1);
    const rendered = describeBacklogContract(dirtyReport);
    expect(rendered).toContain('warnings: 1');
    expect(rendered).not.toContain('nothing, so this count is the whole answer');

    /* CLI exits 0 on warning alone and prints the warning line. */
    const run = await runProcess([process.execPath, cli, 'backlog', root], process.cwd());
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain('edited-after-completed');
    expect(run.stdout).toContain('src/edited.ts');

    /* Subdirectory root inside a parent Git repo maps git status paths relative to the subproject. */
    const monoRoot = await createRepo({
      'packages/sub/.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/sub', project: 'sub' },
        rules: { taskEvidenceSince: SINCE, vocabulary: 'en' },
      }),
      'packages/sub/src/app.ts': 'export const a = 1;\n',
      'packages/sub/docs/backlog/done/2026-11-24-sub.md': taskDoc({
        status: 'done',
        created: '2026-11-24 08:30 +08:00',
        completed,
        body: '## Plan\n\n- [x] Ship.\n  Done: `src/app.ts:1`.\n',
      }),
    });
    const monoGit = (...args: string[]) =>
      requireProcessSync(['git', '-C', monoRoot, ...args], process.cwd());
    monoGit('init', '-b', 'main');
    monoGit('config', 'user.email', 'fixture@example.invalid');
    monoGit('config', 'user.name', 'fixture');
    monoGit('add', '.');
    monoGit('commit', '-m', 'init monorepo');
    const subApp = path.join(monoRoot, 'packages/sub/src/app.ts');
    await writeFile(subApp, 'export const a = 2;\n');
    await utimes(subApp, nextMinute, nextMinute);
    const subReport = await inspectBacklogContract({
      root: path.join(monoRoot, 'packages/sub'),
    });
    expect(subReport.warnings.map((warning) => [warning.reason, warning.token])).toEqual([
      ['edited-after-completed', 'src/app.ts'],
    ]);
  });

  test('four-backtick and tilde fences hide sample outcomes while keeping real items after the closing fence', async () => {
    const body = [
      '## Plan',
      '',
      '- [x] Keep fenced examples separate from real outcomes.',
      '  Done: `src/real.ts:1`.',
      '',
      '````markdown',
      '```',
      '- Moved: fake outcome inside nested fence',
      '```',
      '- Rejected: still inside four-backtick fence',
      '````',
      '~~~',
      '- Moved: fake outcome inside tilde fence',
      '~~~',
      '- [x] Unbacked item right after closing fence.',
      '',
    ].join('\n');
    const root = await createRepo({
      'src/real.ts': 'export const ok = true;\n',
      'docs/backlog/in-progress/2026-11-24-fenced.md': taskDoc({
        status: 'in-progress',
        created: AFTER,
        body,
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskEvidenceSince: SINCE,
      vocabulary: 'en',
    });
    expect(report.findings.map((finding) => [finding.reason, finding.token])).toEqual([
      ['false-checkbox-evidence', 'Done:'],
    ]);
  });
});
