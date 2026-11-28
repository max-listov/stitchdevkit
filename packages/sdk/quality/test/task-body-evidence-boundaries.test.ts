import { describe, expect, test } from 'bun:test';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { documentVocabulary } from '../src/document-vocabulary.ts';
import { parseTaskBody } from '../src/task-body.ts';
import { inlineCodeSpans } from '../src/task-body-code-spans.ts';
import { inspectTransferTargets } from '../src/task-body-evidence.ts';
import { isPlaceholderText } from '../src/task-body-evidence-placeholder.ts';

const tempRoot = temporaryRoots();
const en = documentVocabulary('en');
const ru = documentVocabulary('ru');
const SINCE = '2026-11-20 12:00 +08:00';
const AFTER = '2026-11-24 10:00 +08:00';

function taskDoc(input: { status: string; body: string; extra?: string }): string {
  return `---
title: Example task
description: Fixture description
status: ${input.status}
created: ${AFTER}
updated: ${AFTER}
${input.status === 'done' ? `completed: ${AFTER}\n` : ''}participants:
  - role: authored
    harness: Example Harness
    model: runtime-model.42
    address: peer:one
    at: ${AFTER}
${input.extra ? `${input.extra}\n` : ''}category: improvement
priority: normal
---

${input.body}`;
}

async function createRepo(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('evidence-boundaries-');
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

describe('what the evidence says is not read; a structural outcome under a tick is', () => {
  test('prose of any kind under a tick is evidence: boundaries, zeros, reproductions and claims alike', async () => {
    const values = [
      /* A boundary named after the proof. */
      '`biome check` with no remarks, 148 frontend tests, 0 refusals. The full `bun run check` and `build` were not run.',
      /* A reproduction and a measured zero. */
      'Before the fix 0 of 4',
      '0 of 12 tests failed.',
      /* Prose that once read as a claim of non-completion: the meaning of words is not judged. */
      'tests were not run.',
      '`bun test a/b.test.ts: 12 skipped, 0 fail`',
      "Moved (the agent's decision): the bridge does not work until the handler starts.",
      "the reference's habits are moved — a show delay of 280 ms.",
    ];
    const body = [
      '## Plan',
      '',
      ...values.flatMap((value, index) => [`- [x] Item ${index}.`, `  Done: ${value}`]),
      '',
    ].join('\n');
    const root = await createRepo({
      'docs/backlog/in-progress/2026-11-24-prose.md': taskDoc({
        status: 'in-progress',
        body,
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskEvidenceSince: SINCE,
      vocabulary: 'en',
    });
    expect(
      report.findings.filter((finding) => finding.reason === 'false-checkbox-evidence'),
    ).toEqual([]);
  });

  test('stock words and invisible characters are placeholders by the whole field, a path or a sentence is not', () => {
    expect(
      ['ok', 'OK.', 'TODO', 'n/a', 'see above', '​', '`—`', ' — '].map((value) =>
        isPlaceholderText(value, en),
      ),
    ).toEqual([true, true, true, true, true, true, true, true]);
    expect(
      ['`src/a.ts`', 'ok, 12 pass', 'TODO: wire the cache'].map((value) =>
        isPlaceholderText(value, en),
      ),
    ).toEqual([false, false, false]);
    /* A stock word of another vocabulary is a word: the Russian ones say nothing only in Russian. */
    const russianOnly = [...ru.placeholders].filter((word) => !en.placeholders.has(word));
    expect(russianOnly.length).toBeGreaterThan(0);
    for (const word of russianOnly) {
      expect(isPlaceholderText(word, ru)).toBe(true);
      expect(isPlaceholderText(word, en)).toBe(false);
    }
  });

  test('a placeholder, and a moved or rejected line under a tick, are refused through the backlog contract', async () => {
    const root = await createRepo({
      'docs/backlog/in-progress/2026-11-24-fake.md': taskDoc({
        status: 'in-progress',
        body: `## Plan

- [x] Placeholder word.
  Done: TODO
- [x] Invisible character.
  Done: ​
- [x] A part moved, under its own tick.
  Done: rows \`StockPosition\` → page \`warehouse\`.
  Moved: the screen split → \`2026-11-01-workspace.md\`.
- [x] The evidence itself opens with the outcome.
  Done: Rejected: not needed.

## Acceptance

- [x] Honest boundary after the proof.
  Verified: 148 tests, 0 refusals. The full \`bun run check\` and \`build\` were not run.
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
        .filter((finding) => finding.reason === 'false-checkbox-evidence')
        .map((finding) => [finding.line, finding.token]),
    ).toEqual([
      [20, 'Done:'],
      [22, 'Done:'],
      [25, 'Moved:'],
      [27, 'Rejected:'],
    ]);
  });
});

describe('a refusal says what the record actually holds', () => {
  test('evidence under the other list label and boxes under a heading that is neither list are named as such', async () => {
    const root = await createRepo({
      'docs/backlog/in-progress/2026-11-24-wrong-label.md': taskDoc({
        status: 'in-progress',
        body: '## Plan\n\n- [x] Built it.\n  Verified: 12 pass, 0 fail.\n',
      }),
      'docs/backlog/done/2026-11-24-joined-lists.md': taskDoc({
        status: 'done',
        body: '## Plan and acceptance\n\n- [x] Built and checked.\n  Verified: 12 pass, 0 fail.\n',
      }),
    });
    const report = await inspectBacklogContract({
      root,
      taskEvidenceSince: SINCE,
      vocabulary: 'en',
    });
    const hints = (name: string, reason: string) =>
      report.findings
        .filter((finding) => finding.file.endsWith(name) && finding.reason === reason)
        .map((finding) => finding.hint);
    expect(hints('2026-11-24-wrong-label.md', 'false-checkbox-evidence')).toEqual([
      expect.stringContaining('carries `Verified:` where its list asks for `Done:`'),
    ]);
    expect(hints('2026-11-24-joined-lists.md', 'done-without-closed-boxes')).toEqual([
      expect.stringContaining('its boxes under «Plan and acceptance», which is neither'),
    ]);
  });
});

describe('inline code spans', () => {
  test('close on a run of the same length, leave an unmatched run literal, and stay linear on a line of backticks', () => {
    expect(
      inlineCodeSpans('a `b` c ``d ` e`` ``` f').map((span) => span.content),
    ).toEqual(['b', 'd ` e']);
    expect(inlineCodeSpans('`'.repeat(200_000))).toEqual([]);
    const alternating = `Verified: \`${'a`'.repeat(100_000)}`;
    const started = performance.now();
    expect(inlineCodeSpans(alternating)).toHaveLength(50_000);
    expect(isPlaceholderText(alternating, en)).toBe(false);
    /* The budget the scan protects: a field of 200 000 characters is judged well inside a gate's second. */
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('broken-transfer-target reads the arrow that names the target', () => {
  test('a reason on the continuation line with an arrow of its own does not hide the target', () => {
    const source =
      '## Plan\n\n- Moved: the recovery measurement → `2026-11-21-target.md`.\n  Reason: the path A → B is not ready yet.\n';
    const target =
      '---\ntitle: t\nrelated: 2026-11-20-src.md\n---\n\n## Plan\n\n- [ ] Take the recovery measurement.\n';
    const items = parseTaskBody(source, en).items;
    expect(items.map((item) => item.text)).toEqual([
      'the recovery measurement → `2026-11-21-target.md`. Reason: the path A → B is not ready yet.',
    ]);
    expect(
      inspectTransferTargets({
        file: 'docs/backlog/done/2026-11-20-src.md',
        items,
        taskTexts: new Map([
          ['docs/backlog/planned/2026-11-21-target.md', target],
          ['docs/backlog/done/2026-11-20-src.md', source],
        ]),
        vocabulary: en,
      }),
    ).toEqual([]);
  });
});

describe('broken-transfer-target recognises the condition its target carries', () => {
  test('a code name without its call parentheses, a symbolic term kept whole and a long code term are carried; an unrelated target is not', () => {
    const source = [
      '## Plan',
      '',
      '- Moved: the watcher `pg_notification_queue_usage()` in `system.status` → `2026-11-20-operations.md`.',
      '- Moved: a repeated run of this operation at T+1/7/14 days → `2026-11-20-cutover.md`.',
      '- Moved: `bun run acceptance:local` green → `2026-11-20-e2e.md`.',
      '- Moved: the tab `QuotationDemandTable` → `2026-11-20-operations.md`.',
      '',
    ].join('\n');
    const taskTexts = new Map([
      ['docs/backlog/done/2026-11-20-src.md', source],
      [
        'docs/backlog/done/2026-11-20-operations.md',
        '## Plan\n\n- [x] `system.status` reads the queue `pg_notification_queue_usage`.\n',
      ],
      [
        'docs/backlog/planned/2026-11-20-cutover.md',
        '## Plan\n\n- [ ] T+1/7/14 days: 404 in the log.\n',
      ],
      [
        'docs/backlog/done/2026-11-20-e2e.md',
        '## Acceptance\n\n- [x] `bun run acceptance:local` passes on a clean database.\n',
      ],
    ]);
    expect(
      inspectTransferTargets({
        file: 'docs/backlog/done/2026-11-20-src.md',
        items: parseTaskBody(source, en).items,
        taskTexts,
        vocabulary: en,
      }).map((finding) => [finding.line, finding.token]),
    ).toEqual([[6, '2026-11-20-operations.md']]);
  });
});

describe('evidence-paths-exist judges what can still be fixed', () => {
  test('a path the history holds is a removed path, a closed record is named not counted, a task path resolves by name, an open task is refused', async () => {
    const root = await createRepo({
      'src/renamed.ts': 'export const value = 1;\n',
      'src/old-module.ts': 'export const old = 1;\n',
      'src/gone-a.ts': 'export const a = 1;\n',
      'src/gone-b.ts': 'export const b = 1;\n',
      'docs/backlog/done/2026-11-24-closed.md': taskDoc({
        status: 'done',
        body: `## Plan

- [x] Replace the old module.
  Done: removed \`src/old-module.ts\`; the new module is \`src/new-module.ts\`.
- [x] Follow-up filed.
  Done: \`docs/backlog/planned/2026-11-24-follow-up.md\`.
`,
      }),
      'docs/backlog/in-progress/2026-11-24-follow-up.md': taskDoc({
        status: 'in-progress',
        body: `## Plan

- [x] Cite a file that is not there.
  Done: \`src/missing.ts\`.
- [x] Removed files are not cited as existing.
  Done: removed \`src/gone-a.ts\` and \`src/gone-b.ts\`.
`,
      }),
    });
    /* The removed files were real: the repository's history holds them, whatever the sentence says. */
    const git = (...args: string[]) =>
      requireProcessSync(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
        root,
      );
    git('init', '--quiet', '-b', 'main');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'before the work');
    git('rm', '--quiet', 'src/old-module.ts', 'src/gone-a.ts', 'src/gone-b.ts');
    git('commit', '--quiet', '-m', 'the work removes them');
    /* The closed record cited `src/new-module.ts`; a later refactor renamed it, uncommitted. */
    await writeFile(path.join(root, 'src/new-module.ts'), 'export const value = 1;\n');
    await rename(path.join(root, 'src/new-module.ts'), path.join(root, 'src/renamed.ts'));

    const report = await inspectBacklogContract({
      root,
      taskEvidenceSince: SINCE,
      vocabulary: 'en',
    });
    const byPath = (list: readonly { reason: string; file: string; token: string }[]) =>
      list
        .filter((finding) => finding.reason === 'evidence-paths-exist')
        .map((finding) => [path.basename(finding.file), finding.token]);
    expect(byPath(report.findings)).toEqual([
      ['2026-11-24-follow-up.md', 'src/missing.ts'],
    ]);
    expect(byPath(report.unsettleable)).toEqual([
      ['2026-11-24-closed.md', 'src/new-module.ts'],
    ]);
  });

  test('a paired private workspace checks a private-only folder it keeps, and leaves one it keeps in its source', async () => {
    const passport = JSON.stringify({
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
    });
    const body = `## Plan

- [x] Record the decision and the research.
  Done: \`docs/decisions/0001-missing.md\` and \`docs/research/missing.md\`.
`;
    const root = await createRepo({
      '.passport.json': passport,
      'docs/research/present.md': '# Note\n',
      'docs/backlog/in-progress/2026-11-24-paired.md': taskDoc({
        status: 'in-progress',
        body,
      }),
    });
    const tokens = async () =>
      (await inspectBacklogContract({ root })).findings
        .filter((finding) => finding.reason === 'evidence-paths-exist')
        .map((finding) => finding.token);
    /* No local `docs/decisions/`: decision records live in the source repository. */
    expect(await tokens()).toEqual(['docs/research/missing.md']);
    await mkdir(path.join(root, 'docs/decisions'));
    expect(await tokens()).toEqual([
      'docs/decisions/0001-missing.md',
      'docs/research/missing.md',
    ]);
  });
});

describe('outbox-private-reference', () => {
  test('names a paired private repository without a -dev suffix and passes over technical server names', async () => {
    const node = ['ACME', 'PROD'].join('-');
    /* Assembled, so the repository's own public-surface gate does not read the fixture as a node name. */
    const technical = [
      ['API', 'SERVER'],
      ['MCP', 'SERVER'],
      ['DB', 'HOST'],
    ]
      .map((parts) => parts.join('-'))
      .join(', ');
    const root = await createRepo({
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
        pairedRepos: [
          {
            repositoryId: 'example/notes',
            relation: 'private-workspace',
            policy: 'own-private',
          },
        ],
        rules: { outboxRecipientPolicies: { consumer: 'public-source' } },
      }),
      'docs/outbox/consumer/2026-11-24-draft.md': `---
title: Public draft
---

Private notes: example/notes:2026-11-24-plan.md
Longer public name: example/notes-public stays.
Technical names: ${technical}.
Fleet node: ${node}
`,
    });
    const report = await inspectBacklogContract({ root });
    expect(
      report.findings
        .filter((finding) => finding.reason === 'outbox-private-reference')
        .map((finding) => [finding.line, finding.token]),
    ).toEqual([
      [5, 'example/notes'],
      [8, node],
    ]);
  });
});
