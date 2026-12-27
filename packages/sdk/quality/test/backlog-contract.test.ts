import { describe, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { moduleSpecifiers } from '../../src/module-specifiers.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { referenceSlots } from '../src/backlog-contract-references.ts';
import { repairBacklogContract } from '../src/backlog-contract-repair.ts';
import {
  checkerOriginLine,
  describeBacklogContract,
} from '../src/backlog-contract-report.ts';
import {
  formatBacklogReference,
  parseBacklogReference,
  splitReferenceValue,
} from '../src/backlog-reference.ts';
import { RepositoryRelativePathSchema } from '../src/repository-content-contract.ts';
import {
  BACKLOG_FIELD_FORM_CONFORMANCE,
  BACKLOG_REFERENCE_CONFORMANCE,
  BACKLOG_REFERENCE_SPLIT_CONFORMANCE,
} from './fixtures/backlog-conformance.ts';
import { suiteRequirements } from './fixtures/backlog-project.ts';
import { statedTask } from './fixtures/stated-task.ts';

const tempRoot = temporaryRoots();

async function backlog(
  files: Record<string, string>,
): Promise<{ root: string; read: (file: string) => Promise<string> }> {
  const root = await tempRoot('backlog-contract-');
  for (const [file, contents] of Object.entries(files)) {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, statedTask(target, contents));
  }
  return { root, read: (file) => readFile(path.join(root, file), 'utf8') };
}

const task = (status: string, related?: string) =>
  [
    '---',
    'title: A task',
    `status: ${status}`,
    'updated: 2026-09-01',
    ...(related ? [related] : []),
    '---',
    '',
  ].join('\n');

/**
 * A declaration written the way a repository writes one, from the fields a test
 * cares about.
 *
 * The fixtures name backlog settings because that is what they exercise; the
 * document they land in states a whole repository, so the helper puts each field
 * in its section and supplies the identity every declaration carries. Writing
 * the sections out thirty-one times would have made every fixture a paragraph
 * about a document instead of a line about the rule it tests.
 */
function declared(fields: { repositoryKey?: string; [field: string]: unknown }): string {
  const layoutKeys = ['documentationRoots', 'backlogRoots', 'surfaces'];
  const pinDefault = (key: string, value: unknown): unknown => {
    const defaults: Record<string, readonly string[]> = {
      documentationRoots: ['docs'],
      backlogRoots: ['docs/backlog'],
      referenceFields: ['related', 'depends-on'],
    };
    const expected = defaults[key];
    if (
      expected !== undefined &&
      Array.isArray(value) &&
      value.length === expected.length &&
      value.every((item, index) => item === expected[index])
    ) {
      return { values: value, reason: 'the fixture intentionally pins this default' };
    }
    return value;
  };
  const layout = Object.fromEntries(
    Object.entries(fields)
      .filter(([key]) => layoutKeys.includes(key))
      .map(([key, value]) => [key, pinDefault(key, value)]),
  );
  const rules = Object.fromEntries(
    Object.entries(fields)
      .filter(([key]) => !layoutKeys.includes(key) && key !== 'repositoryKey')
      .map(([key, value]) => [key, pinDefault(key, value)]),
  );
  return JSON.stringify({
    schemaVersion: 1,
    identity: {
      repositoryId: fields.repositoryKey ?? 'owner/fixture',
    },
    ...(Object.keys(layout).length > 0 ? { layout } : {}),
    ...(Object.keys(rules).length > 0 ? { rules } : {}),
  });
}

const reasons = (findings: readonly { reason: string }[]) =>
  findings.map((finding) => finding.reason).sort();

describe('the grammar, held to the corpus it publishes', () => {
  /*
   * The corpus is shipped so a second reader can be held to this grammar
   * without importing it. Running the parser against it here is what makes the
   * corpus a specification rather than a document: if the two ever disagree,
   * the disagreement is a build failure here rather than a surprise in whatever
   * repository trusted the export.
   */
  test('every published case parses exactly as published', () => {
    for (const example of BACKLOG_REFERENCE_CONFORMANCE) {
      expect({
        about: example.about,
        result: parseBacklogReference(example.token),
      }).toEqual({ about: example.about, result: example.expect });
    }
  });

  test('every published split case splits exactly as published', () => {
    for (const example of BACKLOG_REFERENCE_SPLIT_CONFORMANCE) {
      expect({
        about: example.about,
        tokens: splitReferenceValue(example.value),
      }).toEqual({
        about: example.about,
        tokens: [...example.expect],
      });
    }
  });

  test('the corpus carries refusals, which is the half a happy path cannot prove', () => {
    const refusals = BACKLOG_REFERENCE_CONFORMANCE.filter(
      (example) => !example.expect.ok,
    );
    expect(refusals.length).toBeGreaterThan(3);
    expect(
      refusals.some(
        (example) =>
          !example.expect.ok && example.expect.refusal.reason === 'stage-in-reference',
      ),
    ).toBe(true);
  });

  test('a parsed reference renders back to what was written', () => {
    for (const example of BACKLOG_REFERENCE_CONFORMANCE) {
      if (!example.expect.ok) continue;
      expect(formatBacklogReference(example.expect.reference)).toBe(example.token);
    }
  });

  /*
   * The separator and the path schema agree today, and this is the test that
   * makes the agreement a rule rather than a coincidence. A repository-relative
   * path may not contain `:`, so the right-hand side of a keyed reference can
   * never swallow the separator — but nothing said so, and a later relaxation
   * of the path schema would silently make `owner/repo:a:b` ambiguous.
   */
  test('a repository-relative path can never contain the separator', () => {
    expect(RepositoryRelativePathSchema.safeParse('docs/a:b.md').success).toBe(false);
    expect(RepositoryRelativePathSchema.safeParse('docs/a.md').success).toBe(true);
  });

  /*
   * The form corpus, held to the scanner the same way. The token corpus above
   * was complete and green while a sequence hid a stage reference on its second
   * line, which is the argument for this half existing at all.
   */
  test('every published form reads exactly the slots it publishes', () => {
    for (const example of BACKLOG_FIELD_FORM_CONFORMANCE) {
      const slots = referenceSlots(example.document.split('\n'), [
        'related',
        'depends-on',
      ]);
      expect({
        about: example.about,
        slots: slots.map((slot) => ({
          field: slot.field,
          line: slot.index + 1,
          value: slot.value,
        })),
      }).toEqual({ about: example.about, slots: [...example.expect] });
    }
  });

  test('the form corpus carries a sequence, which a token corpus cannot express', () => {
    const sequences = BACKLOG_FIELD_FORM_CONFORMANCE.filter(
      (example) => example.expect.length > 1,
    );
    expect(sequences.length).toBeGreaterThan(0);
    expect(
      sequences.some((example) =>
        example.expect.some((slot) => slot.value.includes('/done/')),
      ),
    ).toBe(true);
  });
});

/*
 * The line exists to separate "my gate is green" from "a neighbour looked".
 * Its first version asked what encloses the checker rather than where the
 * checker lives, which is the repository root in this workspace and the
 * consumer's `node_modules` once installed — so every properly installed gate
 * declared itself a review, and printed a path that exists nowhere. The
 * negative case is the whole test: an installed checker must be silent.
 */
describe('what makes a run a review rather than a gate', () => {
  test("a package installed into the tree it checks is that tree's own gate", () => {
    expect(checkerOriginLine('/repo', '/repo/node_modules/stitchdevkit')).toBe('');
  });

  test('a workspace package checking its own workspace is silent', () => {
    expect(checkerOriginLine('/workspace', '/workspace/packages/sdk')).toBe('');
  });

  /*
   * The anchor, held directly. Every part of the original defect lived here:
   * three levels up is this repository's root in the workspace and the
   * consumer's `node_modules` once installed, and neither is where the checker
   * is. The manifest is the only thing true of both layouts.
   */
  test('the anchor is the package itself, in either layout', async () => {
    const manifest = await Bun.file(path.join(devkitPackageRoot, 'package.json')).json();
    expect(manifest.name).toBe('stitchdevkit');
  });

  test('a checker from elsewhere says so, and names where it actually is', () => {
    const line = checkerOriginLine('/other', '/workspace/packages/sdk');
    /*
     * Named before located. Through a content-addressed store the path carries
     * thirty characters of hash, and the two facts a reader needs are buried
     * in it.
     */
    expect(line).toContain('stitchdevkit');
    expect(line.indexOf('stitchdevkit')).toBeLessThan(
      line.indexOf('/workspace/packages/sdk'),
    );
    expect(line).toContain('/workspace/packages/sdk');
    expect(line).toContain('this is a review and not this repository');
    /* The path is observed, never assembled: the old line printed a directory that exists nowhere. */
    expect(line).not.toContain('node_modules/packages');
  });
});

describe('one checker, two modes', () => {
  test('repair refuses edits made after inspection and keeps the complete new file', async () => {
    const file = 'docs/backlog/inbox/2026-09-01-b.md';
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      [file]: task('inbox', 'related: docs/backlog/planned/2026-09-01-a.md'),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.repairs.has(file)).toBe(true);
    const edited = `${await read(file)}\nA concurrent contribution.\n`;
    await writeFile(path.join(root, file), edited);
    await expect(repairBacklogContract({ root, report })).rejects.toThrow(
      'backlog-repair-source-changed',
    );
    expect(await read(file)).toBe(edited);
    expect(
      (await readdir(path.dirname(path.join(root, file)))).some((name) =>
        name.endsWith('.repair'),
      ),
    ).toBe(false);
  });

  test('repair preserves executable mode and refuses symlink replacement', async () => {
    const file = 'docs/backlog/inbox/2026-09-01-b.md';
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      [file]: task('inbox', 'related: docs/backlog/planned/2026-09-01-a.md'),
    });
    const target = path.join(root, file);
    await chmod(target, 0o755);
    const report = await inspectBacklogContract({ root });
    await repairBacklogContract({ root, report });
    expect((await lstat(target)).mode & 0o777).toBe(0o755);
    expect(await read(file)).toContain('related: 2026-09-01-a.md');
    const original = report.repairOriginals.get(file);
    if (original === undefined) throw new Error('fixture repair missing');
    await writeFile(path.join(root, 'original.md'), original);
    await rm(target);
    await symlink(path.join(root, 'original.md'), target);
    await expect(repairBacklogContract({ root, report })).rejects.toThrow(
      'backlog-repair-symlink-refused',
    );
    expect((await lstat(target)).isSymbolicLink()).toBe(true);
    expect(await read(file)).toBe(original);
  });

  test('a stage in a reference is reported, and the repair is the bare name', async () => {
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/inbox/2026-09-01-b.md': task(
        'inbox',
        'related: docs/backlog/planned/2026-09-01-a.md',
      ),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['stage-in-reference']);
    expect(report.findings[0]?.repairable).toBe(true);

    expect((await repairBacklogContract({ root, report })).written).toEqual([
      'docs/backlog/inbox/2026-09-01-b.md',
    ]);
    expect(await read('docs/backlog/inbox/2026-09-01-b.md')).toContain(
      'related: 2026-09-01-a.md',
    );
    /* The repair is the whole fix: a second pass finds nothing left to do. */
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  test('a markdown link to a task collapses to the name it was restating', async () => {
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/architecture/note.md': [
        'See [docs/backlog/done/2026-09-01-a.md](docs/backlog/done/2026-09-01-a.md).',
        'Also [the earlier decision](docs/backlog/done/2026-09-01-a.md).',
        '',
      ].join('\n'),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual([
      'stage-in-reference',
      'stage-in-reference',
    ]);
    await repairBacklogContract({ root, report });
    const text = await read('docs/architecture/note.md');
    expect(text).toContain('See `2026-09-01-a.md`.');
    expect(text).toContain('Also the earlier decision (`2026-09-01-a.md`).');
  });

  /*
   * The refusal that must never become a helpful resolution. A reference to a
   * task that does not exist looks exactly like one to a task that moved, and
   * repairing it by name would turn a visible breakage into an invisible one.
   */
  test('a reference to a task nobody has is refused, not repaired', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-01-b.md': task(
        'inbox',
        'related: docs/backlog/done/2026-09-01-never-existed.md',
      ),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['stage-in-reference-and-dead']);
    expect(report.findings[0]?.repairable).toBe(false);
    /* The hint names the real problem: dropping the stage would not save it. */
    expect(report.findings[0]?.hint).toContain('would not save it');
    expect((await repairBacklogContract({ root, report })).written).toEqual([]);
    expect(await read('docs/backlog/inbox/2026-09-01-b.md')).toContain('never-existed');
  });

  /*
   * The worst case is the one that was silent: a prose link that is both stage
   * bound and dead. Reporting only the repairable links meant the check saw
   * every violation it could fix and none of the ones it could not.
   */
  test('a stage link in prose is reported even when it cannot be repaired', async () => {
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/architecture/note.md':
        'See [the evidence](/elsewhere/docs/backlog/done/2026-09-01-gone.md).\n',
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['stage-in-reference-and-dead']);
    expect(report.findings[0]?.repairable).toBe(false);
    await repairBacklogContract({ root, report });
    /* Nothing is rewritten: the repair would name a file nobody has. */
    expect(await read('docs/architecture/note.md')).toContain('2026-09-01-gone.md)');
  });

  /*
   * Found by running the checker against a second backlog rather than by
   * imagining cases: the repository the code came from had no quoted
   * `related:` value, so it could not have disagreed about this one.
   */
  test('a quoted note in related is prose, not a list with bad punctuation', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': task(
        'inbox',
        'related: "hub consumer task: quarantine blocks events"',
      ),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['prose-in-reference-field']);
    expect(report.findings[0]?.repairable).toBe(false);
  });

  test('a bare name nobody has is reported as unknown', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-b.md': task('inbox', 'related: 2026-09-01-ghost.md'),
    });
    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'unknown-reference',
    ]);
  });

  /**
   * A reference is missing against every document this scan reads, not against
   * the backlog alone.
   *
   * `related` is the field the canon offers for a research document pointing at
   * another research document, and there is no other. Resolved against tasks
   * only, such a link was reported as naming a task that does not exist — and
   * both halves were wrong: the file was in a root this same scan had walked,
   * and it was never a task. A consumer met it on a real pair and could repair
   * it only by rewriting a correct document into a reference to something else.
   */
  test('a research document may point at another research document', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a-task.md': task('inbox'),
      'docs/research/2026-09-01-a.md': [
        '---',
        'title: A study',
        'type: research',
        'status: active',
        'updated: 2026-10-01 00:00 +07:00',
        'related: 2026-09-01-b.md',
        '---',
        '',
      ].join('\n'),
      'docs/research/2026-09-01-b.md': [
        '---',
        'title: Another study',
        'type: research',
        'status: active',
        'updated: 2026-10-01 00:00 +07:00',
        '---',
        '',
      ].join('\n'),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  /* The half that keeps the check a check: a name nothing answers still fires. */
  test('a document naming nothing this scan reads is still reported', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a-task.md': task('inbox'),
      'docs/research/2026-09-01-a.md': [
        '---',
        'title: A study',
        'type: research',
        'status: active',
        'updated: 2026-10-01 00:00 +07:00',
        'related: 2026-09-01-nowhere.md',
        '---',
        '',
      ].join('\n'),
    });
    const [finding] = (await inspectBacklogContract({ root })).findings;
    expect(finding?.reason).toBe('unknown-reference');
    expect(finding?.hint).toContain('or the documentation roots it reads');
  });

  /*
   * A keyed reference points outside this checkout, so its target cannot be
   * verified here. Reporting it missing would be the gate mistaking the limits
   * of its own tree for a defect in the document.
   */
  test('a reference into another repository is shape-checked and not resolved', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-b.md': task(
        'inbox',
        'related: owner/repo:2026-09-01-elsewhere.md, owner/repo:docs/decisions/x.md',
      ),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  test('a stage is refused behind a key too, and repaired to the keyed name', async () => {
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/inbox/2026-09-01-b.md': task(
        'inbox',
        'related: owner/repo:docs/backlog/done/2026-09-01-a.md',
      ),
    });
    const report = await inspectBacklogContract({ root });
    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-01-b.md')).toContain(
      'related: owner/repo:2026-09-01-a.md',
    );
  });

  /*
   * The defect a whole release existed for: one field over several lines, and
   * a checker reading only the first. It reported green over a hundred and
   * sixty-eight of these across eighteen backlogs — twenty-five in this
   * project's own — because nothing in a green report says which part of the
   * document it read.
   */
  test('a stage inside a sequence is found, and the sequence stays a sequence', async () => {
    const { root, read } = await backlog({
      'docs/research/a-study.md': '# A study\n',
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/done/2026-09-01-b.md': task('done'),
      'docs/backlog/inbox/2026-09-01-c.md': [
        '---',
        'title: A task',
        'status: inbox',
        'updated: 2026-10-01 00:00 +07:00',
        'related:',
        '  - docs/research/a-study.md',
        '  - docs/backlog/done/2026-09-01-a.md',
        '  - docs/backlog/planned/2026-09-01-b.md',
        '---',
        '',
      ].join('\n'),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual([
      'stage-in-reference',
      'stage-in-reference',
    ]);
    expect(report.findings.map((finding) => finding.line)).toEqual([9, 10]);
    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-01-c.md')).toContain(
      [
        'related:',
        '  - docs/research/a-study.md',
        '  - 2026-09-01-a.md',
        '  - 2026-09-01-b.md',
      ].join('\n'),
    );
  });

  test('a flow sequence is read, and repaired inside its brackets', async () => {
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/inbox/2026-09-01-c.md': task(
        'inbox',
        'depends-on: [docs/backlog/done/2026-09-01-a.md]',
      ),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['stage-in-reference']);
    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-01-c.md')).toContain(
      'depends-on: [2026-09-01-a.md]',
    );
  });

  /*
   * A document explaining this contract has to show a bad reference, and the
   * field pass used to run over the whole file — so the explanation was a
   * finding against itself and `--write` would have corrected the example.
   */
  test('a field-shaped line in the body is prose, not a field', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/architecture/the-contract.md': [
        '---',
        'title: The contract',
        '---',
        '',
        'Do not write this:',
        '',
        '```yaml',
        'related:',
        '  - docs/backlog/done/2026-09-01-a.md',
        '```',
        '',
      ].join('\n'),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
  });

  /*
   * A phase label and a sentence about another project are legitimate
   * inhabitants of `depends-on`; twenty of the first sat in one peer
   * repository whose gate was green and correct. Judging them would be this
   * package overruling a convention it does not issue.
   */
  test("a label that names no document is none of the contract's business", async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-c.md': [
        '---',
        'title: A task',
        'status: inbox',
        'updated: 2026-10-01 00:00 +07:00',
        'related: another project ships the kernel first',
        'depends-on: [S1, S3]',
        '---',
        '',
      ].join('\n'),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
  });

  test('a name claiming to be a task without its extension is repaired', async () => {
    const { root, read } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/inbox/2026-09-01-c.md': task('inbox', 'depends-on: 2026-09-01-a'),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['malformed-task-name']);
    expect(report.findings[0]?.repairable).toBe(true);
    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-01-c.md')).toContain(
      'depends-on: 2026-09-01-a.md',
    );
  });

  test('a missing extension is not repaired when nothing answers to the name', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-c.md': task('inbox', 'depends-on: 2026-09-01-a'),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['malformed-task-name']);
    expect(report.findings[0]?.repairable).toBe(false);
  });

  test("which fields carry references is the repository's to declare", async () => {
    const files = {
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/inbox/2026-09-01-c.md': task(
        'inbox',
        'blocked-by: docs/backlog/done/2026-09-01-a.md',
      ),
    };
    const declared = await backlog(files);
    expect(
      reasons(
        (
          await inspectBacklogContract({
            root: declared.root,
            referenceFields: ['blocked-by'],
          })
        ).findings,
      ),
    ).toEqual(['stage-in-reference']);
    /*
     * Undeclared, the same field is not read as a reference — no
     * `stage-in-reference` — but it is still a field this repository never said
     * it carries, and the header shape says so. The two halves are different
     * questions and both are answered.
     */
    const undeclared = await backlog(files);
    expect(
      reasons((await inspectBacklogContract({ root: undeclared.root })).findings),
    ).toEqual(['undeclared-field']);
  });

  /*
   * Membership, not resolution. A keyed reference is still never followed, but
   * identity is issued by a registry rather than claimed by a document, so a
   * caller holding the registry can be told when a reference claims an identity
   * nobody issued. Measured on twelve live backlogs: ninety-three keyed
   * references, five distinct keys, all real — the check is meant to be silent
   * on correct data and to speak only for `Base:2026-09-01-a.md` and the URL
   * that parses as a repository keyed `https`.
   */
  const keyed = {
    'docs/backlog/inbox/2026-09-01-c.md': task(
      'inbox',
      'related: owner/repo:2026-09-01-a.md, Base:2026-09-01-b.md',
    ),
  };

  test('a key nobody issued is a finding once a registry is supplied', async () => {
    const { root } = await backlog(keyed);
    const report = await inspectBacklogContract({
      root,
      registeredKeys: ['owner/repo'],
    });
    expect(reasons(report.findings)).toEqual(['unknown-repository-key']);
    expect(report.findings[0]?.token).toBe('Base:2026-09-01-b.md');
    expect(report.findings[0]?.repairable).toBe(false);
  });

  test('every key in the registry passes, and the registry decides which', async () => {
    const { root } = await backlog(keyed);
    const report = await inspectBacklogContract({
      root,
      registeredKeys: ['owner/repo', 'Base'],
    });
    expect(report.findings).toEqual([]);
  });

  /*
   * The behaviour a repository checking itself must keep: it has no registry
   * and cannot honestly judge a key, so silence is the correct answer rather
   * than a gap.
   */
  test('with no registry supplied every key is believed, as before', async () => {
    const { root } = await backlog(keyed);
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  /*
   * Absent and empty are different answers. Folding one into the other would
   * make a registry that legitimately holds nothing indistinguishable from no
   * registry at all, and that repository would never learn anything.
   */
  test('an empty registry is a registry, not the absence of one', async () => {
    const { root } = await backlog(keyed);
    const report = await inspectBacklogContract({ root, registeredKeys: [] });
    expect(reasons(report.findings)).toEqual([
      'unknown-repository-key',
      'unknown-repository-key',
    ]);
  });
  /*
   * The contract turned on the checker. A scan that found no task prints a tick
   * that reads as "the backlog is clean" and means "I found no backlog" — which
   * is what a repository keeping its backlog under a different root was told,
   * with two hundred and eighty-five documents unread behind the tick.
   */
  test('a scan that found no task refuses instead of ticking', async () => {
    const { root } = await backlog({
      'data/docs/backlog/done/2026-09-01-a.md': task('done'),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['no-tasks-found']);
    expect(describeBacklogContract(report)).toContain('docs/backlog/<stage>/');
  });

  test('the roots the repository uses are the roots it names', async () => {
    const { root } = await backlog({
      'data/docs/backlog/done/2026-09-01-a.md': task('done'),
      'data/docs/backlog/inbox/2026-09-01-b.md': task(
        'inbox',
        'related: data/docs/backlog/done/2026-09-01-a.md',
      ),
    });
    const report = await inspectBacklogContract({
      root,
      backlogRoots: ['data/docs/backlog'],
      documentationRoots: ['data/docs'],
    });
    expect(report.tasks.size).toBe(2);
    expect(reasons(report.findings)).toEqual(['stage-in-reference']);
  });
});

/*
 * The command line starts lean. `backlog` and the other cheap commands are run by every gate
 * and every stamp, so the static graph of `semantic-cli.ts` must stay clear of the core barrel
 * (`src/index.ts`) and of the operational SDK, which updates a consumer from a release; the one
 * lane that needs it is loaded on demand. Walking the static graph is the guard, because a later
 * import restores the cost silently — everything still works, only slower.
 */
test('the command line never reaches the operational SDK', async () => {
  const source = path.join(import.meta.dir, '..', 'src');
  const barrel = path.resolve(source, '../../src/index.ts');
  const operational = path.resolve(
    source,
    '../../src/consumer-update/origin-profile-write.ts',
  );
  const staticGraph = async (entry: string): Promise<Set<string>> => {
    const seen = new Set<string>();
    const walk = async (file: string): Promise<void> => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const edge of moduleSpecifiers(file, await readFile(file, 'utf8'))) {
        if (!edge.value.startsWith('.') || edge.dynamic) continue;
        /* A relative import that is not a module (a JSON manifest) has no imports of its own. */
        const resolved = Bun.resolveSync(edge.value, path.dirname(file));
        if (resolved.endsWith('.ts')) await walk(resolved);
      }
    };
    await walk(entry);
    return seen;
  };
  const reached = await staticGraph(path.join(source, 'semantic-cli.ts'));
  expect(reached).not.toContain(barrel);
  expect(reached).not.toContain(operational);
  /* The denominator: the walk must actually reach the module that has it. */
  expect(
    await staticGraph(path.join(source, '../../release/src/node/route/registry.ts')),
  ).toContain(operational);
  expect(await staticGraph(barrel)).toContain(operational);
});

/*
 * A repair changes the shape of data that leaves this repository. The bare
 * name is the canonical form and the whole point, but a reader resolving
 * references by full path stops finding them, and its links become dead text
 * while the contract reports green. A consumer caught this with two hundred
 * and forty-two references about to be rewritten and had to teach its
 * resolver bare names first; the count is reported so nobody learns it from
 * their own interface. The number is the repairable stage findings, which is
 * exactly the set whose written shape changes.
 */
test('a repair reports how many references change shape', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/inbox/2026-09-01-b.md': task(
      'inbox',
      'related: docs/backlog/done/2026-09-01-a.md, 2026-09-01-a',
    ),
  });
  const report = await inspectBacklogContract({ root });
  const shapeChanging = report.findings.filter(
    (finding) => finding.repairable && finding.reason === 'stage-in-reference',
  );
  /* Both are repairable; only the stage one turns a path into a name. */
  expect(report.findings.filter((finding) => finding.repairable)).toHaveLength(2);
  expect(shapeChanging).toHaveLength(1);
});

const withLog = (fields: string[]) => {
  const at = fields.findIndex((line) => line.startsWith('created:')) + 1;
  const dated = fields.some((line) => line.startsWith('updated:'))
    ? fields
    : [...fields.slice(0, at), 'updated: 2026-10-01 00:00 +07:00', ...fields.slice(at)];
  return ['---', 'title: A task', 'status: inbox', ...dated, '---', ''].join('\n');
};
const closed = (fields: string[]) =>
  ['---', 'title: A task', 'status: done', ...fields, '---', ''].join('\n');
/** One worker, written as the log entry that is now the only place a name lives. */
const worked = (...who: string[]) => [
  'participants:',
  ...who.flatMap((name) => ['  - role: led', `    who: ${name}`]),
];

/*
 * A handover appends; nothing is overwritten, so there is no second statement
 * to disagree with. The line that used to name the current worker is gone from
 * the canon: being single it was overwritten on every handover, and the author
 * disappeared the moment an implementer arrived.
 */
test('a log carrying two workers states both and contradicts nothing', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': withLog([
      'created: 2026-09-01',
      'updated: 2026-10-01 00:00 +07:00',
      ...worked('runner one', 'runner two'),
    ]),
  });
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

test('a requester names a key the registry issued', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': withLog(['requested-by: owner/absent']),
  });
  expect(
    reasons(
      (await inspectBacklogContract({ root, registeredKeys: ['owner/real'] })).findings,
    ),
  ).toEqual(['unknown-repository-key']);
  /* No registry, no judgement — the same rule keys already follow. */
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

test('a requester that names this repository is writing what the reader knows', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': withLog(['requested-by: owner/self']),
  });
  expect(
    reasons(
      (await inspectBacklogContract({ root, repositoryKey: 'owner/self' })).findings,
    ),
  ).toEqual(['requester-is-this-repository']);
});

/*
 * A requirement introduced today cannot be owed by work written before it:
 * whoever authored a task six months ago cannot be recovered, and a filled-in
 * author would turn a visible gap into an invisible lie.
 */
test('a requirement is owed only from the date it began', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-08-01-old.md': withLog(['created: 2026-08-01']),
    'docs/backlog/inbox/2026-09-01-new.md': withLog(['created: 2026-09-01']),
  });
  const report = await inspectBacklogContract({
    root,
    requiredFields: [{ field: 'participants', since: '2026-09-01' }],
  });
  expect(report.findings.map((finding) => finding.file)).toEqual([
    'docs/backlog/inbox/2026-09-01-new.md',
  ]);
  expect(reasons(report.findings)).toEqual(['missing-required-field']);
});

test('the report says which threshold it applied, green or not', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-08-01-old.md': withLog(['created: 2026-08-01']),
  });
  const report = await inspectBacklogContract({
    root,
    requiredFields: [{ field: 'participants', since: '2026-09-01' }],
  });
  expect(report.findings).toEqual([]);
  expect(describeBacklogContract(report)).toContain('participants since 2026-09-01');
});

/*
 * A closed vocabulary keeps `role` searchable; `who` has none, so one
 * session appears two ways and the gate says nothing because the string is
 * not empty. Five files drifted that way in one backlog before anyone noticed.
 */

/*
 * "Needs a decision" promises a decision exists to be made. When both records
 * are closed there is none: nobody may edit either file, so the finding would
 * sit in the count forever and read as work outstanding. One consumer's only
 * finding was exactly this pair.
 */

/*
 * A reference inside a closed record cannot be repaired: the repair is
 * withheld by the stage the repository declared unwritable, so the finding
 * survives every write. One consumer carried forty-seven of them and their
 * exit code was one whether or not anything was actually wrong — a control
 * that cannot tell its two states apart.
 */
test('a reference inside a closed record is named, not counted as a finding', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/done/2026-09-01-b.md': task(
      'done',
      'related: docs/backlog/planned/2026-09-01-a.md',
    ),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(reasons(report.unsettleable)).toEqual(['stage-in-reference']);
  expect(describeBacklogContract(report)).toStartWith('\u2705');
});

/*
 * `findings` is the actionable subset and the text report says so; the
 * programmatic surface did not, so the most natural assertion a consumer
 * writes — findings is empty — read as the whole answer. One repository's gate
 * was green through forty-six stage paths in closed records, twenty-three of
 * them already rotted.
 */
test('an empty findings list is not the whole answer, and says so', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': closed([]),
    'docs/backlog/done/2026-09-01-b.md': [
      '---',
      'title: A task',
      'status: done',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'See docs/backlog/inbox/2026-09-01-a.md for the earlier decision.',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(report.unexaminedProseInClosedRecords).toBe(1);
  expect(report.outsideFindings).toBe(1);
  /*
   * Printed too. The field reached the report object and not this text, which
   * put the two surfaces back in disagreement the other way round: a reader
   * saw a green with nothing to suggest it was partial.
   */
  expect(describeBacklogContract(report)).toContain(
    'outside findings: 1 noted and not counted above, so this count is not the whole answer',
  );
});

test('a backlog with nothing noted anywhere reports zero outside findings', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': task('inbox'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(report.outsideFindings).toBe(0);
  /* The zero is the statement: a class nobody looked at reads like an empty one. */
  expect(describeBacklogContract(report)).toContain(
    'outside findings: nothing, so this count is the whole answer',
  );
});

/*
 * The declaration schema declared `writeStages` and the strict input schema
 * refused it, and the merge went through the second — so a file written
 * exactly to the published shape killed the gate with a raw list of Zod
 * issues, naming neither the file nor the fact that a declaration was being
 * read. The good message three lines above was never reached, because the
 * failure happens after the declaration has already parsed.
 */
test('a declaration naming writeStages is read, not refused', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': closed([]),
    'docs/backlog/inbox/2026-09-01-b.md': task(
      'inbox',
      'related: docs/backlog/planned/2026-09-01-a.md',
    ),
    '.passport.json': declared({ writeStages: ['inbox'] }),
  });
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).toEqual(['stage-in-reference']);
});

/*
 * A settings error surfaces in two places and only one of them had words. The
 * declaration parses on its own and says which file it is; the merge threw
 * Zod's issue list unwrapped, so a consumer met a bare JSON array naming
 * neither the file nor the fact that a declaration had been read, and went
 * looking for a fault in their own tree.
 */
test('unusable settings are refused with an address, not a dump', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': task('inbox'),
    '.passport.json': declared({ backlogRoots: ['docs/backlog'] }),
  });
  const failure = await inspectBacklogContract({ root, referenceFields: [] }).catch(
    (error: unknown) => (error instanceof Error ? error.message : ''),
  );
  expect(failure).toContain('.passport.json');
  expect(failure).toContain(root);
  expect(failure).toContain('referenceFields');
});

/*
 * A setting that changes behaviour and cannot be seen is the defect this file
 * spent a day removing from its own report. A repository that declares its
 * stages and then reads "name the stages with --write-stages" has been told to
 * repeat what it already said.
 */
test('a repair says which stages it covered and where they came from', async () => {
  const files = {
    'docs/backlog/inbox/2026-09-01-a.md': task('inbox'),
    'docs/backlog/done/2026-09-01-b.md': task(
      'done',
      'related: docs/backlog/planned/2026-09-01-a.md',
    ),
  };
  const stated = await backlog({
    ...files,
    '.passport.json': declared({ writeStages: ['inbox'] }),
  });
  const silent = await backlog(files);
  const fromDeclaration = await repairBacklogContract({
    root: stated.root,
    report: await inspectBacklogContract({ root: stated.root }),
  });
  expect(fromDeclaration.declared).toBe(true);
  expect(fromDeclaration.stages).toEqual(['inbox']);
  const fromDefault = await repairBacklogContract({
    root: silent.root,
    report: await inspectBacklogContract({ root: silent.root }),
  });
  expect(fromDefault.declared).toBe(false);
  expect(fromDefault.stages).not.toContain('done');
});

/* And it reaches the half it belongs to: the repair honours the declared stages. */
test('the declared writeStages govern what a repair may rewrite', async () => {
  const files = {
    'docs/backlog/inbox/2026-09-01-a.md': task('inbox'),
    'docs/backlog/done/2026-09-01-b.md': task(
      'done',
      'related: docs/backlog/planned/2026-09-01-a.md',
    ),
  };
  const permissive = await backlog({
    ...files,
    '.passport.json': declared({
      writeStages: ['inbox', 'planned', 'in-progress', 'icebox', 'done'],
    }),
  });
  const withheld = await backlog(files);
  expect(
    (
      await repairBacklogContract({
        root: permissive.root,
        report: await inspectBacklogContract({ root: permissive.root }),
      })
    ).written,
  ).toEqual(['docs/backlog/done/2026-09-01-b.md']);
  expect(
    (
      await repairBacklogContract({
        root: withheld.root,
        report: await inspectBacklogContract({ root: withheld.root }),
      })
    ).written,
  ).toEqual([]);
});

/*
 * `backlogRoots` and `documentationRoots` are independent settings, and the
 * code treated one as containing the other: every per-file check ran from the
 * documentation loop, so a backlog outside those roots had its tasks counted,
 * its requirements printed in the header, and none of them applied. A consumer
 * isolated it with three trees differing in one variable, which is the shape
 * asserted here.
 */
describe('a backlog is checked wherever the repository keeps it', () => {
  const undated = [
    '---',
    'title: A task',
    'status: inbox',
    'created: 2026-09-02',
    'updated: 2026-10-01 00:00 +07:00',
    '---',
    '',
  ].join('\n');
  const requirement = {
    requiredFields: [{ field: 'implementation-repository', since: '2026-09-01' }],
  };

  test('a backlog under its documentation root is checked', async () => {
    const { root } = await backlog({
      'notes/backlog/inbox/2026-09-02-a.md': undated,
      '.passport.json': declared({
        ...requirement,
        backlogRoots: ['notes/backlog'],
        documentationRoots: ['notes'],
      }),
    });
    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'missing-required-field',
    ]);
  });

  /* The case that was green: the backlog is elsewhere, and nothing asked it anything. */
  test('a backlog outside every documentation root is checked too', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': undated,
      'data/docs/note.md': '# A note\n',
      '.passport.json': declared({
        ...requirement,
        backlogRoots: ['docs/backlog'],
        documentationRoots: ['data/docs'],
      }),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.tasks.size).toBe(1);
    expect(reasons(report.findings)).toEqual(['missing-required-field']);
  });

  test('a backlog inside a documentation root is still read exactly once', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': undated,
      '.passport.json': declared({
        ...requirement,
        backlogRoots: ['docs/backlog'],
        documentationRoots: ['docs'],
      }),
    });
    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'missing-required-field',
    ]);
  });
});

/*
 * A header is written by copying the last file, so two things drift together
 * and neither is visible in one document: a field nobody reads survives
 * forever, and the order is whatever the first author typed. One declared list
 * answers both — membership and place.
 */

describe('a task header is the shape the repository declared', () => {
  const header = (lines: string[]) => {
    const created = lines.findIndex((line) => line.startsWith('created:'));
    const anchor =
      created < 0 ? lines.findIndex((line) => line.startsWith('status:')) : created;
    return [
      '---',
      ...lines.slice(0, anchor + 1),
      'updated: 2026-10-01 00:00 +07:00',
      ...lines.slice(anchor + 1),
      '---',
      '',
      '## Why',
      '',
    ].join('\n');
  };

  test('a header out of declared order is repaired into it', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-09-a.md': header([
        'status: inbox',
        'title: A task',
        'participants:',
        '  - role: authored',
        '    who: An author',
        'description: It is broken',
        'created: 2026-09-09 10:00 +07:00',
      ]),
      '.passport.json': declared({}),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings.map((finding) => finding.reason)).toEqual(['field-order']);
    expect(report.findings[0]?.repairable).toBe(true);

    await repairBacklogContract({ root, report });
    const repaired = await read('docs/backlog/inbox/2026-09-09-a.md');
    expect(repaired.split('\n').slice(1, 9)).toEqual([
      'title: A task',
      'description: It is broken',
      'status: inbox',
      'created: 2026-09-09 10:00 +07:00',
      'updated: 2026-10-01 00:00 +07:00',
      'participants:',
      '  - role: authored',
      '    who: An author',
    ]);
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  /*
   * Removing a line throws away a value somebody wrote, and no repair can know
   * whether the header states something unread or the declaration forgot a
   * field it uses. Reporting it and stopping is the honest half of the rule.
   */
  test('a field the repository never declared is reported, never removed', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-09-a.md': header([
        'title: A task',
        'type: task',
        'description: It is broken',
        'status: inbox',
      ]),
      '.passport.json': declared({}),
    });
    const before = await read('docs/backlog/inbox/2026-09-09-a.md');
    const report = await inspectBacklogContract({ root });
    expect(report.findings.map((finding) => finding.reason)).toEqual([
      'undeclared-field',
    ]);
    expect(report.findings[0]?.token).toBe('type');
    expect(report.findings[0]?.hint).toContain('type is refused in every task header');
    expect(report.findings[0]?.repairable).toBe(false);

    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-09-a.md')).toBe(before);
  });

  /*
   * The same field, one directory over, and the whole difference is whether the
   * record can still be written.
   *
   * This lane was missing and it cost the fleet its shared header. Four
   * repositories had widened their header order in their own passport; measured
   * across 2881 tasks in 19 repositories, three of those four widenings
   * protected nothing that could still be written — every occurrence of
   * `because`, `baseline`, `research`, `stitchkit` and `budget` sat in `done/`.
   * The declaration is what the fleet reads as one shape, so each widening was
   * a local dialect bought to make peace with history, and the only alternative
   * on offer was deleting sentences out of closed records.
   */
  test('a field nobody declared is refused while the task is open and named once it is closed', async () => {
    const written = header([
      'title: A task',
      'description: It is broken',
      'status: STATUS',
      'effort: an evening',
    ]);
    const { root } = await backlog({
      'docs/backlog/planned/2026-09-09-open.md': written.replace('STATUS', 'planned'),
      'docs/backlog/done/2026-09-09-closed.md': written.replace('STATUS', 'done'),
      '.passport.json': declared({}),
    });
    const report = await inspectBacklogContract({ root });
    /* The open record is the one a decision can still reach, so it is the one refused. */
    expect(report.findings.map((finding) => [finding.reason, finding.file])).toEqual([
      ['undeclared-field', 'docs/backlog/planned/2026-09-09-open.md'],
    ]);
    expect(report.unsettleable.map((finding) => [finding.reason, finding.file])).toEqual([
      ['undeclared-field', 'docs/backlog/done/2026-09-09-closed.md'],
    ]);
    expect(report.findings[0]?.hint).toContain('one rules.headerFields entry');
    /*
     * Named, not silenced: the closed record's finding carries its own reason,
     * and that reason says what NOT to do about it — because widening the
     * declaration is exactly what four repositories did instead.
     */
    expect(report.unsettleable[0]?.hint).toContain('this record is closed');
    expect(report.unsettleable[0]?.hint).toContain(
      'has earned a declaration from nobody',
    );
  });

  /*
   * The suite order carries `voices`, so a task written from a recording passes
   * in a repository that declared nothing; a field of the repository's own is one
   * `headerFields` entry and follows the whole suite order. History needs no
   * entry: `impact`, which the description replaced, is refused only where it can still be fixed.
   */
  test('voices needs no declaration, and a declared field of its own follows the suite order', async () => {
    const written = header([
      'title: A task',
      'description: It is broken',
      'status: STATUS',
      'created: 2026-09-09 10:00 +07:00',
      'origin: a recording',
      'voices:',
      '  - abcd1234',
      'feedback: report-7',
      'impact: STATUS',
    ]);
    const declaration = declared({
      headerFields: [{ field: 'feedback', reason: 'reports closed with the task' }],
    });
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-09-open.md': written.replaceAll('STATUS', 'inbox'),
      'docs/backlog/done/2026-09-09-closed.md': written.replaceAll('STATUS', 'done'),
      '.passport.json': declaration,
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings.map((finding) => [finding.reason, finding.token])).toEqual([
      ['replaced-task-field', 'impact'],
    ]);
    expect(report.unsettleable).toEqual([]);

    /* The negative control: without the entry the same `feedback` is refused too. */
    const { root: bare } = await backlog({
      'docs/backlog/inbox/2026-09-09-open.md': written.replaceAll('STATUS', 'inbox'),
      '.passport.json': declared({}),
    });
    expect(
      (await inspectBacklogContract({ root: bare })).findings
        .map((finding) => finding.token)
        .sort(),
    ).toEqual(['feedback', 'impact']);
  });

  /*
   * The falsification. A closed record that is otherwise green must be green,
   * and if naming the field also swallowed the rest of the header check this
   * test would pass while the gate stopped working.
   */
  test('closed field order is named without requiring an archive rewrite', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-09-closed.md': header([
        'title: A task',
        'status: done',
        'description: One sentence',
      ]),
      '.passport.json': declared({}),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
    expect(report.unsettleable.map((finding) => finding.reason)).toEqual(['field-order']);
  });

  /*
   * `type` is owed by an architecture note to a different gate. A rule that
   * cannot tell a task from a document under the same documentation root calls
   * thirteen correct documents wrong.
   */
  test('a document that is not a task keeps the fields its own gate demands', async () => {
    const { root } = await backlog({
      'docs/decisions/2026-09-09-a-decision.md': header([
        'title: A decision',
        'type: decision',
        'status: active',
      ]),
      'docs/backlog/inbox/2026-09-09-a.md': header([
        'title: A task',
        'description: It is broken',
        'status: inbox',
      ]),
      '.passport.json': declared({}),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  /*
   * The dash is filtered out before any reader sees the value, so the line and
   * its absence are the same answer. The case for keeping it — that a missing
   * field might mean the author forgot — does not survive its own test: an
   * author who forgets the field forgets the dash with it.
   */
  test('a reference field naming nothing is dropped, and a list is left alone', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-09-a.md': header([
        'title: A task',
        'description: It is broken',
        'status: inbox',
        'depends-on: —',
      ]),
      'docs/backlog/inbox/2026-09-09-b.md': header([
        'title: Another task',
        'description: It is broken',
        'status: inbox',
        'depends-on:',
        '  - —',
      ]),
      '.passport.json': declared({
        referenceFields: ['related', 'depends-on'],
      }),
    });
    const listed = await read('docs/backlog/inbox/2026-09-09-b.md');
    const report = await inspectBacklogContract({ root });
    expect(report.findings.map((finding) => finding.reason)).toEqual([
      'empty-reference-field',
    ]);
    expect(report.findings[0]?.repairable).toBe(true);

    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-09-a.md')).not.toContain('depends-on');
    expect(await read('docs/backlog/inbox/2026-09-09-a.md')).toContain('title: A task');
    expect(await read('docs/backlog/inbox/2026-09-09-b.md')).toBe(listed);
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  test('a declared pipeline position preserves the explicit empty prerequisite without exempting other reference fields', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-09-root.md': header([
        'title: Independent stage',
        'description: It is broken',
        'status: inbox',
        'depends-on: —',
        'pipeline: example-program',
        'order: 0',
      ]),
      'docs/backlog/inbox/2026-09-09-related.md': header([
        'title: Related stage',
        'description: It is broken',
        'status: inbox',
        'related: —',
        'pipeline: example-program',
        'order: 1',
      ]),
      '.passport.json': declared({
        referenceFields: ['related', 'depends-on'],
      }),
    });
    const report = await inspectBacklogContract({ root });
    expect(
      report.findings
        .filter((finding) => finding.reason === 'empty-reference-field')
        .map((finding) => finding.file),
    ).toEqual(['docs/backlog/inbox/2026-09-09-related.md']);
    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-09-root.md')).toContain(
      'depends-on: —',
    );
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  /*
   * Optional, this rule checked nothing anywhere: a repository either typed the
   * whole convention by hand or was told nothing at all. Being told nothing is
   * the shape the superseded declaration files were refused for — a green run
   * over rules that do not exist — so the convention ships and silence means
   * the shipped one applies.
   */
  test('a repository declaring no header shape gets the shipped one', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-09-a.md': header([
        'status: inbox',
        'type: task',
        'title: A task',
      ]),
      '.passport.json': declared({ repositoryKey: 'owner/fixture' }),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings.map((finding) => finding.reason)).toEqual([
      'undeclared-field',
    ]);
    expect(report.findings[0]?.token).toBe('type');
  });
});

/*
 * A signature was three facts written as one string, and reading it back apart
 * is what made two spellings of one address possible at all. Named as fields
 * the drift cannot occur, so the check that hunted it has nothing left to do.
 */
describe('an executor signature is fields, not a sentence', () => {
  const signed = (who: string, created = '2026-09-01 10:00 +07:00') =>
    [
      '---',
      'title: A task',
      'status: inbox',
      `created: ${created}`,
      'updated: 2026-10-01 00:00 +07:00',
      'participants:',
      '  - role: led',
      `    who: ${who}`,
      '---',
      '',
      '## Why',
      '',
    ].join('\n');

  test('the four outcomes, and nothing invented for the fifth', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': signed(
        'A Harness · A Model · runner box:one',
      ),
      'docs/backlog/inbox/2026-09-01-b.md': signed(
        'A Harness · A Model · task «A NAME» (A-HOST)',
      ),
      'docs/backlog/inbox/2026-09-01-c.md': signed('A Harness · A Model'),
      'docs/backlog/inbox/2026-09-01-d.md': signed('Somewhere'),
      'docs/backlog/inbox/2026-09-01-e.md': signed(
        'A Harness · A Model · A SESSION NAME',
      ),
      '.passport.json': declared({ repositoryKey: 'owner/fixture' }),
    });
    const report = await inspectBacklogContract({ root });
    /* No threshold declared, so history is named rather than failed. */
    expect(report.findings).toEqual([]);
    expect(report.unsettleable.map((finding) => finding.reason)).toEqual([
      'executor-prose',
      'executor-prose',
      'executor-prose',
      'executor-prose',
    ]);
    expect(report.proseExecutors).toBe(1);

    await repairBacklogContract({ root, report });
    expect(await read('docs/backlog/inbox/2026-09-01-a.md')).toContain(
      'address: box:one',
    );
    expect(await read('docs/backlog/inbox/2026-09-01-b.md')).toContain(
      'title: A NAME (A-HOST)',
    );
    expect(await read('docs/backlog/inbox/2026-09-01-b.md')).not.toContain('address:');
    expect(await read('docs/backlog/inbox/2026-09-01-c.md')).toContain('model: A Model');
    expect(await read('docs/backlog/inbox/2026-09-01-d.md')).toContain('who: Somewhere');
    /*
     * The mirror image of inventing, and it cost a real session name: keeping
     * the harness and the model while dropping what the author actually wrote
     * about where the work ran. Not adding what a string does not say is not a
     * licence to lose what it does.
     */
    expect(await read('docs/backlog/inbox/2026-09-01-e.md')).toContain(
      'title: A SESSION NAME',
    );

    const after = await inspectBacklogContract({ root });
    expect(after.unsettleable).toEqual([]);
    expect(after.proseExecutors).toBe(1);
  });

  /*
   * The threshold governs whether an unconverted line fails, never whether it
   * can be converted: a repository migrates its history with one `--write`
   * without first arguing about a date.
   */
  test('the threshold decides refusal, not conversion', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': signed(
        'A Harness · A Model · runner box:one',
      ),
      'docs/backlog/inbox/2026-09-03-b.md': signed(
        'A Harness · A Model · runner box:two',
        '2026-09-03 10:00 +07:00',
      ),
      '.passport.json': declared({
        repositoryKey: 'owner/fixture',
        executorProseSince: '2026-09-02 12:00 +07:00',
      }),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings.map((finding) => finding.file)).toEqual([
      'docs/backlog/inbox/2026-09-03-b.md',
    ]);
    expect(report.unsettleable.map((finding) => finding.file)).toEqual([
      'docs/backlog/inbox/2026-09-01-a.md',
    ]);
    expect(report.repairs.size).toBe(2);
  });

  /*
   * One value, two spellings, and only a person notices. A header carrying
   * `harness: Codex` beside `harness: "Codex Desktop"` reads identically to
   * every parser and every gate, so nothing here refuses it — and it arrives
   * the moment two writers touch one corpus, because a converter that quotes
   * always and a converter that quotes never are both correct. Measured across
   * a fleet: eight fields written both ways in one repository, `title` 208
   * quoted against 504 plain.
   *
   * The quotes come off only when the parser, asked, reads the plain form back
   * as the identical string. Nothing enumerates the characters YAML treats
   * specially: that list belongs to the parser, it moves between versions, and
   * writing it out here would be a second implementation of somebody else's
   * grammar.
   */
  test('a quoted value keeps its quotes only when they carry something', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': [
        '---',
        'title: A task',
        'status: inbox',
        'created: "2026-09-01 10:00 +07:00"',
        'updated: "2026-09-01 10:00 +07:00"',
        'participants:',
        '  - role: "authored"',
        '    harness: "Codex Desktop"',
        '    model: Opus 5',
        '    address: "node-b:workspace"',
        '    at: 2026-09-01 10:00 +07:00',
        '---',
        '',
        '## Why',
        '',
        'A body line with a "quoted" phrase stays exactly as written.',
        '',
      ].join('\n'),
      '.passport.json': declared({ repositoryKey: 'owner/fixture' }),
    });
    const report = await inspectBacklogContract({ root });
    expect(
      report.findings
        .filter((finding) => finding.reason === 'redundant-quotes')
        .map((finding) => finding.token),
    ).toEqual(['created', 'updated', 'role', 'harness', 'address']);

    await repairBacklogContract({ root, report });
    const written = await read('docs/backlog/inbox/2026-09-01-a.md');
    expect(written).toContain('created: 2026-09-01 10:00 +07:00');
    expect(written).toContain('    harness: Codex Desktop');
    expect(written).toContain('    address: node-b:workspace');
    expect(written).toContain('  - role: authored');
    /* The body is the author's, quotes and all. */
    expect(written).toContain('a "quoted" phrase');
  });

  /*
   * The half that keeps the repair honest. Every one of these values means
   * something else without its quotes — a number, a boolean, a mapping, a
   * sequence, a comment, a padded string — and a rule that cannot say «not
   * touching this» would corrupt each of them silently.
   */
  test('quotes that carry the value are left alone', async () => {
    const kept = [
      'title: "2026"',
      'description: "true"',
      'tags: "1.0"',
      'owner: "Something: with a colon"',
      'priority: "- leading dash"',
      'origin: "  padded  "',
      'pipeline: "has # a hash"',
      'order: ""',
    ];
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': [
        '---',
        'title: A task',
        'status: inbox',
        'created: 2026-09-01 10:00 +07:00',
        'updated: 2026-10-01 00:00 +07:00',
        ...kept.slice(3),
        '---',
        '',
        '## Why',
        '',
      ].join('\n'),
      '.passport.json': declared({ repositoryKey: 'owner/fixture' }),
    });
    const report = await inspectBacklogContract({ root });
    expect(
      report.findings.filter((finding) => finding.reason === 'redundant-quotes'),
    ).toEqual([]);
    await repairBacklogContract({ root, report });
    const written = await read('docs/backlog/inbox/2026-09-01-a.md');
    for (const line of kept.slice(3)) expect(written).toContain(line);
  });

  /*
   * A journal is read wherever it is written, and a task is merely the
   * commonest place. Both journal lanes sat inside the stage guard, so a
   * participants log in an architecture note was neither converted nor counted
   * — and both summary lines name the repository, not the stages they looked
   * at. A consumer found forty such signatures in thirteen documents across
   * five repositories, by searching outside the backlog by hand, after the
   * gate had reported its backlog clean. The header rules stay where they are:
   * an architecture note owes no `status` and no stage, and a rule that cannot
   * tell the two apart calls correct documents wrong.
   */
  test('a journal in a document is converted and counted like any other', async () => {
    const { root, read } = await backlog({
      'docs/architecture/a-note.md': [
        '---',
        'title: A note',
        'participants:',
        '  - role: led',
        '    who: A Harness · A Model · runner box:one',
        '---',
        '',
        '## What',
        '',
      ].join('\n'),
      'docs/backlog/inbox/2026-09-01-a.md': [
        '---',
        'title: A task',
        'status: inbox',
        'created: 2026-09-01 10:00 +07:00',
        'updated: 2026-10-01 00:00 +07:00',
        'participants:',
        '  - role: authored',
        '    harness: A Harness',
        '    model: A Model',
        '    address: box:one',
        '    at: 2026-09-01 10:00 +07:00',
        '---',
        '',
        '## Why',
        '',
      ].join('\n'),
      '.passport.json': declared({ repositoryKey: 'owner/fixture' }),
    });
    const report = await inspectBacklogContract({ root });
    expect(
      report.unsettleable
        .filter((finding) => finding.reason === 'executor-prose')
        .map((finding) => finding.file),
    ).toEqual(['docs/architecture/a-note.md']);
    /* The note carries a contributor and no author, exactly as a task would. */
    expect(report.authorlessJournals).toBe(1);

    await repairBacklogContract({ root, report });
    const written = await read('docs/architecture/a-note.md');
    expect(written).toContain('address: box:one');
    expect(written).not.toContain('who:');
    /* And it is still not a task: no header shape is demanded of it. */
    expect(report.findings.map((finding) => finding.file)).not.toContain(
      'docs/architecture/a-note.md',
    );
  });

  /*
   * A model is never written in quotation marks, so a quoted second part is a
   * name standing where a model belongs. Read positionally it became
   * `model: <a task's name>` — a field filled confidently with the wrong fact,
   * and no `title` at all, so nothing could assemble a reference to whoever did
   * the work. Thirty-three such records in one corpus.
   *
   * The signal is the quoting and nothing else. What the words say is not
   * usable: which words mean «a task» is a different vocabulary in every
   * corpus and in every language, and a list of model names is an open set that
   * grows monthly — a guess against either writes the same wrong fact with more
   * ceremony. Where two names stand and only one may be the executor's, this
   * converts nothing and the line stays as written.
   */
  test('a quoted name where a model belongs is a name, not a model', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': signed('A Harness · «A NAME» (A-HOST)'),
      'docs/backlog/inbox/2026-09-01-b.md': signed('A Harness · «A NAME» · A THIRD'),
      '.passport.json': declared({ repositoryKey: 'owner/fixture' }),
    });
    const report = await inspectBacklogContract({ root });

    await repairBacklogContract({ root, report });

    const a = await read('docs/backlog/inbox/2026-09-01-a.md');
    expect(a).toContain('harness: A Harness');
    expect(a).toContain('title: A NAME (A-HOST)');
    expect(a).not.toContain('model:');
    /* Two names and one executor: nothing here may choose, so nothing does. */
    expect(await read('docs/backlog/inbox/2026-09-01-b.md')).toContain(
      'who: A Harness · «A NAME» · A THIRD',
    );
  });

  /*
   * An address with the machine that hosts it written after it, which is how a
   * person writes one fact twice. The key already selects one session inside
   * one router's address space, and the quoted branch of this split has always
   * dropped that trailing gloss for exactly that reason. The unquoted form was
   * anchored to the end of the string, so it matched neither branch and a real,
   * routable address was kept as a human name instead — where nothing can reach
   * the session it names. Sixty records across one fleet, and the cost is the
   * one thing the fields were introduced to buy.
   */
  test('an address is still an address when a machine is written after it', async () => {
    const { root, read } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': signed(
        'A Harness · A Model · runner box:one (A-HOST)',
      ),
      'docs/backlog/inbox/2026-09-01-b.md': signed(
        'A Harness · A Model · box:two (A-HOST)',
      ),
      '.passport.json': declared({ repositoryKey: 'owner/fixture' }),
    });
    const report = await inspectBacklogContract({ root });

    await repairBacklogContract({ root, report });

    const a = await read('docs/backlog/inbox/2026-09-01-a.md');
    expect(a).toContain('address: box:one');
    expect(a).not.toContain('runner');
    expect(a).not.toContain('A-HOST');
    const b = await read('docs/backlog/inbox/2026-09-01-b.md');
    expect(b).toContain('address: box:two');
    expect(b).not.toContain('A-HOST');
  });
});

describe('a fractal backlog is declared as one layout pattern', () => {
  test('the pattern expands to every directory that carries a backlog stage', async () => {
    const { root } = await backlog({
      'data/projects/one/docs/backlog/inbox/2026-09-02-a.md': task('inbox'),
      'data/projects/two/docs/backlog/done/2026-09-02-b.md': task('done'),
      'data/projects/not-a-backlog/docs/backlog/readme.md': 'not a stage',
      '.passport.json': declared({
        backlogRoots: ['data/projects/*/docs/backlog'],
        documentationRoots: ['data'],
      }),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.tasks.size).toBe(2);
    expect(report.backlogRootExpansions).toEqual([
      {
        pattern: 'data/projects/*/docs/backlog',
        roots: ['data/projects/one/docs/backlog', 'data/projects/two/docs/backlog'],
      },
    ]);
    expect(describeBacklogContract(report)).toContain(
      'data/projects/*/docs/backlog -> data/projects/one/docs/backlog, data/projects/two/docs/backlog',
    );
  });

  /*
   * The same shape, on the other root. A repository whose documentation lives
   * one directory per project could name its backlogs by pattern and had to
   * name its documentation by hand — seventeen literal roots, and the list
   * stops being true the day somebody adds the eighteenth project. That is the
   * memory-instead-of-mechanism this whole declaration exists to remove, and
   * the asymmetry was invisible because each half is reasonable alone.
   */
  test('a documentation root may name a shape too', async () => {
    const { root } = await backlog({
      'data/projects/one/docs/note.md': [
        '---',
        'title: A note',
        'participants:',
        '  - role: led',
        '    who: A Harness · A Model · runner box:one',
        '---',
        '',
        '## What',
        '',
      ].join('\n'),
      'data/projects/two/docs/other.md': [
        '---',
        'title: Another note',
        'updated: "2026-09-02 10:00 +07:00"',
        '---',
        '',
        '## What',
        '',
      ].join('\n'),
      'data/projects/one/docs/backlog/inbox/2026-09-02-a.md': task('inbox'),
      '.passport.json': declared({
        backlogRoots: ['data/projects/*/docs/backlog'],
        documentationRoots: ['data/projects/*/docs'],
      }),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.tasks.size).toBe(1);
    /* Both matched directories were read: one journal, one quoted value. */
    expect(
      report.unsettleable
        .filter((finding) => finding.reason === 'executor-prose')
        .map((finding) => finding.file),
    ).toEqual(['data/projects/one/docs/note.md']);
    expect(
      report.findings
        .filter((finding) => finding.reason === 'redundant-quotes')
        .map((finding) => finding.file),
    ).toEqual(['data/projects/two/docs/other.md']);
  });

  /* A shape naming nothing is refused where it is written, as the other is. */
  test('a documentation pattern resolving to nothing is refused by name', async () => {
    const { root } = await backlog({
      'data/projects/one/docs/backlog/inbox/2026-09-02-a.md': task('inbox'),
      '.passport.json': declared({
        backlogRoots: ['data/projects/*/docs/backlog'],
        documentationRoots: ['data/absent/*/docs'],
      }),
    });
    await expect(inspectBacklogContract({ root })).rejects.toThrow(
      /layout\.documentationRoots pattern data\/absent\/\*\/docs resolves to no directory/,
    );
  });

  test('a pattern resolving to no backlog root is refused by name', async () => {
    const { root } = await backlog({
      'data/projects/one/docs/readme.md': 'no backlog stages',
      '.passport.json': declared({
        backlogRoots: ['data/projects/*/docs/backlog'],
        documentationRoots: ['data'],
      }),
    });
    await expect(inspectBacklogContract({ root })).rejects.toThrow(
      /layout\.backlogRoots pattern data\/projects\/\*\/docs\/backlog resolves to no backlog root/,
    );
  });

  /*
   * A star inside a segment has no lane to travel in. It is not a pattern, so
   * nothing expands it; it is a legal character in a path, so the plain lane
   * took it and carried it on as a directory name. The run then went red one
   * step later, naming a directory that never existed, and the reader spent
   * that refusal on the wrong question.
   */
  test('a star inside a path segment is refused where it is written', async () => {
    const { root } = await backlog({
      'data/projects/one/docs/backlog/inbox/2026-09-09-a.md': task('inbox'),
      '.passport.json': declared({
        backlogRoots: ['data/pro*/docs/backlog'],
        documentationRoots: ['data'],
      }),
    });
    await expect(inspectBacklogContract({ root })).rejects.toThrow(
      /pro\* uses \* inside a path segment; \* stands for one whole segment/,
    );
  });
});

/*
 * A field can be present and say nothing. `created: 2026-09-02` carries a name
 * and a day, satisfies a presence check, and cannot separate three sessions of
 * that day — which is the whole reason the hour is required.
 */
describe('a required field that must be an answer, not just a name', () => {
  const dated = (created: string) =>
    [
      '---',
      'title: A task',
      'status: inbox',
      `created: ${created}`,
      'updated: 2026-10-01',
      '---',
      '',
    ].join('\n');
  const requiredFields = [
    { field: 'created', since: '2026-09-01', shape: 'timestamp' as const },
  ];

  test('a bare date is refused where a moment was required', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': dated('2026-09-02'),
      '.passport.json': declared({}),
    });
    const report = await inspectBacklogContract({ root, requiredFields });
    expect(reasons(report.findings)).toEqual(['required-field-is-not-a-timestamp']);
    expect(report.findings[0]?.hint).toContain('the day, the hour and the zone');
  });

  test('a moment with its zone satisfies it', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': dated('2026-09-02 11:29 +07:00'),
      '.passport.json': declared({}),
    });
    expect((await inspectBacklogContract({ root, requiredFields })).findings).toEqual([]);
  });

  /* The threshold still applies: work written before the rule owes it nothing. */
  test('a task older than the rule keeps its bare date', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-08-30-a.md': dated('2026-08-30'),
      '.passport.json': declared({}),
    });
    expect((await inspectBacklogContract({ root, requiredFields })).findings).toEqual([]);
  });
});

/*
 * "Somebody is listed" and "the author is recorded, and so is whoever did the
 * work" are different requirements, and only the second survives a handover.
 */
describe('the roles a participants log must carry', () => {
  const logged = (status: string, roles: string[]) =>
    [
      '---',
      'title: A task',
      `status: ${status}`,
      'created: 2026-09-02',
      'updated: 2026-10-01 00:00 +07:00',
      'participants:',
      ...roles.flatMap((role) => [`  - role: ${role}`, '    who: runner one']),
      '---',
      '',
    ].join('\n');
  const declaration = {
    requiredParticipantRoles: [
      { roles: ['authored'], since: '2026-09-01' },
      { roles: ['implemented', 'led'], since: '2026-09-01', stages: ['done'] },
    ],
  };

  test('a closed task records missing author and executor without rewriting history', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-02-a.md': logged('done', ['reviewed']),
      '.passport.json': declared(declaration),
    });
    expect(reasons((await inspectBacklogContract({ root })).unsettleable)).toEqual([
      'missing-required-participant-role',
      'missing-required-participant-role',
    ]);
  });

  test('either executing role satisfies the alternative', async () => {
    for (const role of ['implemented', 'led']) {
      const { root } = await backlog({
        'docs/backlog/done/2026-09-02-a.md': logged('done', ['authored', role]),
        '.passport.json': declared(declaration),
      });
      expect((await inspectBacklogContract({ root })).findings).toEqual([]);
    }
  });

  /* An idea owes an author and no executor: nobody has done it yet. */
  test('an open task owes only what its stage can have', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': logged('inbox', ['authored']),
      '.passport.json': declared(declaration),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });
});

/*
 * Losing an author has two mechanisms and a contract catches one. The other
 * overwrites nothing: a one-line source cannot fill a two-fact journal, so a
 * *correct* conversion of `responsible` — which meant "who to ask" and fused
 * author with executor — leaves a journal that is formally complete and says
 * nobody wrote the task. It lands below the threshold by construction, because
 * a conversion is applied to what already exists, which is exactly where the
 * contract is silent on purpose. Two sessions measured 6 of 31 and 15 of 18 on
 * the day the field was removed, and both had read the rule about not
 * overwriting a neighbour's line as being about somebody else.
 */
describe('the mark a converted one-line source leaves', () => {
  const logged = (created: string, roles: string[]) =>
    [
      '---',
      'title: A task',
      'status: done',
      `created: ${created}`,
      'updated: 2026-10-01 00:00 +07:00',
      'participants:',
      ...roles.flatMap((role) => [`  - role: ${role}`, '    who: runner one']),
      '---',
      '',
    ].join('\n');
  const declaration = {
    requiredParticipantRoles: [{ roles: ['authored'], since: '2026-09-02' }],
  };

  test('a journal that names a lead and no author is counted, not failed', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-08-31-a.md': logged('2026-08-31', ['led']),
      '.passport.json': declared(declaration),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
    expect(report.authorlessJournals).toBe(1);
    expect(describeBacklogContract(report)).toContain('journals with no author: 1');
  });

  /* The half that keeps the number meaning something. */
  test('a journal that names its author is not counted', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-08-31-a.md': logged('2026-08-31', ['authored', 'led']),
      '.passport.json': declared(declaration),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.authorlessJournals).toBe(0);
    expect(describeBacklogContract(report)).not.toContain('journals with no author');
  });

  /*
   * Above the threshold the same journal is already a finding. Counting it here
   * too would state one fact twice — once as work to do and once as a note
   * saying it is not.
   */
  test('a journal the requirement does reach is a finding and not also a note', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-02-a.md': logged('2026-09-02', ['led']),
      '.passport.json': declared(declaration),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual([]);
    expect(reasons(report.unsettleable)).toEqual(['missing-required-participant-role']);
    expect(report.authorlessJournals).toBe(0);
  });

  /*
   * The silence that reads as a zero. The count was conditional on the role
   * being required, so a repository that never declared it got no line at all —
   * and absent reads as none, not as nobody asked. That is the third answer
   * this report exists to keep apart from the other two, dropped in the one
   * place the defect can be. Measured across sixteen repositories the day the
   * field was removed: eighty-two such journals existed, thirty-three were
   * visible, and the difference was exactly the thirteen repositories that had
   * never declared the role.
   */
  test('a repository that never asked for an author still learns the number', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-08-31-a.md': logged('2026-08-31', ['led']),
      '.passport.json': declared({}),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
    expect(report.authorlessJournals).toBe(1);
    const described = describeBacklogContract(report);
    expect(described).toContain('journals with no author: 1');
    expect(described).toContain('declares no `authored` requirement');
  });

  /* An empty journal was never converted from anything: there is no mark. */
  test('a task with no journal at all leaves no mark', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-08-31-a.md': logged('2026-08-31', []),
      '.passport.json': declared(declaration),
    });
    expect((await inspectBacklogContract({ root })).authorlessJournals).toBe(0);
  });

  /*
   * Counted is not accused. This test used to assert the count was zero here,
   * on the ground that the report already says elsewhere what it required —
   * and it does, but that line names the required *fields* and never the
   * number of journals, so a reader learned that nothing was checked and could
   * still not learn how many cases were sitting there. Withholding a
   * measurement is not the same as not lying. What must stay true is the half
   * this test was really protecting: no requirement, no finding.
   */
  test('a backlog that requires no author is not told it is missing one', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-08-31-a.md': logged('2026-08-31', ['led']),
      '.passport.json': declared({ backlogRoots: ['docs/backlog'] }),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
    expect(report.authoredRequirementDeclared).toBe(false);
  });
});

/*
 * `at` is the only time that says WHEN a participant took the work, and a bare
 * date there fails to separate two sessions of one day exactly as it does at
 * the top level. The shape reached the fields and stopped at the entries,
 * where it is needed more.
 */
describe('the moments inside the log', () => {
  const logged = (at: string) =>
    [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-02 12:00 +07:00',
      'updated: 2026-10-01 00:00 +07:00',
      'participants:',
      '  - role: authored',
      '    who: runner one',
      `    at: ${at}`,
      '---',
      '',
    ].join('\n');
  const declaration = {
    requiredFields: [{ field: 'participants', since: '2026-09-01', shape: 'timestamp' }],
  };

  test('a bare date in an entry is refused', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': logged('2026-09-02'),
      '.passport.json': declared(declaration),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['required-field-is-not-a-timestamp']);
    expect(report.findings[0]?.token).toBe('participants.at');
  });

  test('an entry carrying day, hour and zone satisfies it', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': logged('2026-09-02 12:00 +07:00'),
      '.passport.json': declared(declaration),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });
});

/*
 * `completed` is owed by a closed task and meaningless on an idea. Without a
 * stage the requirement reaches `inbox` and demands a field nobody could fill.
 */
describe('a field requirement narrowed to the stages that can meet it', () => {
  const declaration = {
    requiredFields: [{ field: 'completed', since: '2026-09-01', stages: ['done'] }],
  };

  test('a closed task owes it', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-02-a.md': closed(['created: 2026-09-02']),
      '.passport.json': declared(declaration),
    });
    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'missing-required-field',
    ]);
  });

  test('an idea does not', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': withLog(['created: 2026-09-02']),
      '.passport.json': declared(declaration),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });
});

/*
 * The field answers "the work is done somewhere else", and inside the
 * repository it names it answers nothing: the path to the file already said
 * it. Two placements make it a fact — a draft in an outbox addressed to
 * whoever will implement it, and a private working repository whose tasks are
 * implemented in the source it belongs to.
 */
describe('where the work is done, written only when that is not here', () => {
  test('naming this repository is refused as the tautology it is', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': withLog([
        'implementation-repository: owner/self',
      ]),
    });
    const report = await inspectBacklogContract({ root, repositoryKey: 'owner/self' });
    expect(reasons(report.findings)).toEqual([
      'implementation-repository-is-this-repository',
    ]);
    expect(report.findings[0]?.repairable).toBe(false);
  });

  /* Naming another repository is the whole point of the field. */
  test('naming another repository is the fact it exists to carry', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': withLog([
        'implementation-repository: owner/source',
      ]),
    });
    expect(
      (await inspectBacklogContract({ root, repositoryKey: 'owner/self' })).findings,
    ).toEqual([]);
  });

  /* Without the key the question cannot be asked, so it is not asked. */
  test('a repository that has not named itself is not judged', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': withLog([
        'implementation-repository: owner/self',
      ]),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });
});

/*
 * Three questions need the repository's own key, and without it none is asked.
 * A consumer met exactly that: the tautology in their tasks was real and their
 * run would have been silent about it whatever the value, because they had
 * declared no key. The checker knew it could not ask and said nothing.
 */
describe('the questions a repository without its own key cannot be asked', () => {
  test('a run with no declared key says which questions it skipped', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': withLog([
        'implementation-repository: owner/self',
      ]),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.repositoryKeyDeclared).toBe(false);
    expect(describeBacklogContract(report)).toContain(
      'identity.repositoryId: not declared, so nothing was asked',
    );
  });

  test('a run that has the key does not say it', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': withLog([]),
    });
    const report = await inspectBacklogContract({ root, repositoryKey: 'owner/self' });
    expect(report.repositoryKeyDeclared).toBe(true);
    expect(describeBacklogContract(report)).not.toContain(
      'identity.repositoryId: not declared',
    );
  });
});

/*
 * A key written twice is valid YAML, so the unparseable check is silent about
 * it by construction — and readers disagree about which one counts: a regular
 * expression takes the first, a parser takes the last. Every reader stays
 * internally consistent, so a gate can be green on a value nothing else reads.
 */
describe('a frontmatter key written more than once', () => {
  test('is refused rather than resolved', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': [
        '---',
        'title: A task',
        'status: inbox',
        'updated: 2026-09-01 09:00 +07:00',
        'updated: 2026-09-02 12:00 +07:00',
        '---',
        '',
      ].join('\n'),
    });
    const report = await inspectBacklogContract({ root });
    expect(reasons(report.findings)).toEqual(['duplicate-frontmatter-key']);
    expect(report.findings[0]?.token).toBe('updated');
    expect(report.findings[0]?.repairable).toBe(false);
  });

  /*
   * The negative half, and it is the one that matters: a role repeated inside
   * the log is the log doing its job, once per participant.
   */
  test('a role repeated inside the log is not a duplicate key', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-01-a.md': [
        '---',
        'title: A task',
        'status: inbox',
        'updated: 2026-10-01 00:00 +07:00',
        'participants:',
        '  - role: authored',
        '    who: runner one',
        '  - role: led',
        '    who: runner two',
        '---',
        '',
      ].join('\n'),
    });
    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });
});

/*
 * A dead pointer inside a closed record is unrepairable like the rest, and not
 * like the rest in what it means. A consumer found theirs sitting among
 * thirty-one spelling differences on one line, where the version before had
 * said plainly that the target existed nowhere: classifying by place had
 * swallowed what was already known about nature.
 */

/* The same reference in a stage that can still change stays work to do. */
test('the same reference in an open record is still a finding', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/inbox/2026-09-01-b.md': task(
      'inbox',
      'related: docs/backlog/planned/2026-09-01-a.md',
    ),
  });
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).toEqual(['stage-in-reference']);
  expect(report.unsettleable).toEqual([]);
});

/*
 * "Nothing is wrong" and "nothing was asked" printed the same green. A
 * consumer wrote a task with none of the fields they believed were required
 * and got zero findings, because no requirement had been declared.
 */
test('a report without project requirements prints the effective suite defaults', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': withLog(['created: 2026-09-01']),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(describeBacklogContract(report)).toContain(
    'participants since 2026-11-04 00:00 +07:00 by updated, category since 2026-11-04 00:00 +07:00 by updated, priority since 2026-11-04 00:00 +07:00 by updated',
  );
});

/*
 * A spelling carried only by closed records is stranded: the two can be made
 * to agree only by rewriting the live records to match one that can no longer
 * be corrected. A consumer met this exactly — they normalised their open
 * records to the right spelling, and the wrong one, frozen in `done/`, left a
 * finding demanding a decision they had already made correctly. Adopting the
 * frozen spelling would have been a repair that writes a falsehood.
 */

/*
 * Both spellings alive is the case a decision can settle, and it stays a
 * finding: there is an open record to write the chosen spelling into on either
 * side.
 */

/*
 * A task worked by several sessions lists them all, and without splitting the
 * value first every single executor reads as a drifted spelling of the list
 * containing it — measured on live trees, where that was most of what the
 * check found and none of it was drift.
 */

test('without a declared executor parser the package invents no identity', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': withLog([...worked('Alpha · M1 · runner one')]),
    'docs/backlog/inbox/2026-09-01-b.md': withLog([
      ...worked('Alpha · M1 · runner alias one'),
    ]),
  });
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

/*
 * Below three words a subset says nothing. `Codex` is contained by every
 * value that mentions Codex, and calling that a spelling of one executor
 * would fire on a corpus where nothing is wrong.
 */
test('a value too short to be an identity is not compared', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': withLog(worked('Beta')),
    'docs/backlog/inbox/2026-09-01-b.md': withLog([
      ...worked('Beta · M2 · TASK - THING'),
    ]),
  });
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

/* A difference made only of numerals is a sibling name, not a fuller one. */
test('two tasks whose names differ by a numeral are two names', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': withLog([
      ...worked('Beta · M2 · TASK - THING'),
    ]),
    'docs/backlog/inbox/2026-09-01-b.md': withLog([
      ...worked('Beta · M2 · TASK - THING 2'),
    ]),
  });
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

/*
 * The denominator, checked before anything is counted. This lane reads
 * frontmatter with regular expressions — the right tool for finding a field
 * and the wrong one for deciding a document is readable. A title carrying an
 * unquoted colon makes the whole block unparseable while every regex still
 * matches, so eighteen tasks in one backlog were counted, checked and
 * reported green while no parser could see them at all; twenty more sat the
 * same way in this project's own.
 */
test('a task whose frontmatter is not YAML is a finding, not a count', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task: with a colon',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).toContain('frontmatter-unparseable');
  /* Quoting is a repair now; the case that cannot be quoted is covered below. */
  expect(report.findings[0]?.repairable).toBe(true);
});

test('a readable task is not reported, so the check is about parsing and not colons', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: "A task: with a colon"',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).not.toContain('frontmatter-unparseable');
});

/*
 * "Every reference names a file" was true of the frontmatter and of markdown
 * links, and untrue of the document. A consumer ran the checker to green and
 * still had eleven stage paths in their bodies, three already dead — one
 * broken by their own move an hour earlier. A green report meaning "green in
 * the fields I read" is the failure this contract exists to refuse.
 */
test('a stage path written in prose is found, and not repaired', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'See docs/backlog/done/2026-09-01-b.md for the earlier decision.',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).toEqual(['stage-in-reference']);
  expect(report.findings[0]?.repairable).toBe(false);
  expect(report.findings[0]?.line).toBe(9);
});

/*
 * A bare `inbox/name.md` is the form a writer reaches for inside backticks, and
 * `(?:^|/)` could not see it: inside a global match `^` anchors to the start of
 * the line. A consumer found four after this check called their backlog green.
 */
test('a stage path without a leading directory is still a stage path', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'See `planned/2026-09-01-b.md` and ../done/2026-09-01-c.md.',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings.map((finding) => finding.token).sort()).toEqual([
    '../done/2026-09-01-c.md',
    'planned/2026-09-01-b.md',
  ]);
});

test('a word that merely ends in a stage name is not one', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'The file undone/2026-09-01-b.md is not in a stage.',
      '',
    ].join('\n'),
  });
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

/* Documenting the rule requires writing a bad reference. */
test('an example inside a fence is documentation, not a violation', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'Never write this:',
      '',
      '```',
      'docs/backlog/done/2026-09-01-b.md',
      '```',
      '',
    ].join('\n'),
  });
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

test('four-backtick and tilde fences ignore nested samples and still catch stage paths right after the closing fence', async () => {
  const body = [
    '---',
    'title: Fence contract check',
    'status: inbox',
    'updated: 2026-10-01 00:00 +07:00',
    '---',
    '',
    '````markdown',
    '```',
    'inbox/2026-09-01-inside-triple.md',
    '```',
    'docs/backlog/planned/2026-09-01-still-fenced.md',
    '````',
    '~~~',
    'inbox/2026-09-01-inside-tilde.md',
    '~~~',
    'See `inbox/2026-09-01-after-close.md` immediately after.',
    '',
  ].join('\n');
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': body,
    'docs/backlog/inbox/2026-09-01-crlf.md': body.replaceAll('\n', '\r\n'),
  });
  const findings = (await inspectBacklogContract({ root })).findings;
  expect(
    findings.map((finding) => ({
      file: finding.file,
      line: finding.line,
      token: finding.token,
      reason: finding.reason,
    })),
  ).toEqual([
    {
      file: 'docs/backlog/inbox/2026-09-01-a.md',
      line: 18,
      token: 'inbox/2026-09-01-after-close.md',
      reason: 'stage-in-reference',
    },
    {
      file: 'docs/backlog/inbox/2026-09-01-crlf.md',
      line: 18,
      token: 'inbox/2026-09-01-after-close.md',
      reason: 'stage-in-reference',
    },
  ]);
});

test('markdown links inside tilde, backtick and nested fences are skipped and kept verbatim on repair while outside links are reported and repaired', async () => {
  const link =
    '[docs/backlog/done/2026-09-01-target.md](docs/backlog/done/2026-09-01-target.md)';
  const fencedSection = [
    '~~~markdown',
    '```',
    `Tilde example: ${link}`,
    '```',
    '~~~',
    '```markdown',
    `Triple backtick example: ${link}`,
    '```',
    '````markdown',
    '```',
    `Nested triple inside quad: ${link}`,
    '```',
    '~~~',
    `Nested tilde inside quad: ${link}`,
    '~~~',
    `Still inside quad: ${link}`,
    '````',
  ].join('\n');
  const document = [
    '---',
    'title: Link fence check',
    'status: inbox',
    'updated: 2026-10-01 00:00 +07:00',
    '---',
    '',
    fencedSection,
    `Real link outside fences: ${link}`,
    '',
  ].join('\n');
  const docFile = 'docs/backlog/inbox/2026-09-01-links.md';
  const { root, read } = await backlog({
    'docs/backlog/done/2026-09-01-target.md': task('done'),
    [docFile]: document,
  });

  const report = await inspectBacklogContract({ root });
  expect(
    report.findings.map((finding) => ({
      file: finding.file,
      line: finding.line,
      token: finding.token,
      reason: finding.reason,
      repairable: finding.repairable,
    })),
  ).toEqual([
    {
      file: docFile,
      line: 26,
      token: 'docs/backlog/done/2026-09-01-target.md',
      reason: 'stage-in-reference',
      repairable: true,
    },
  ]);

  expect((await repairBacklogContract({ root, report })).written).toEqual([docFile]);
  const repaired = await read(docFile);
  expect(repaired).toContain(fencedSection);
  expect(repaired).toContain('Real link outside fences: `2026-09-01-target.md`');
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

test('fenced YAML executor examples in a task body are neither flagged nor rewritten by the journal lane', async () => {
  const example = [
    '```yaml',
    'participants:',
    '  - role: authored',
    '    who: Codex · GPT-5 · dev:app/1234',
    '    address: dev:app/1234',
    '    ref: session:dev:app/1234',
    '```',
  ].join('\n');
  const docFile = 'docs/backlog/inbox/2026-09-01-journal-fence.md';
  const { root, read } = await backlog({
    '.passport.json': declared({
      executorProseSince: '2026-09-01',
    }),
    [docFile]: [
      '---',
      'title: Journal fence check',
      'status: inbox',
      'created: 2026-10-01 00:00 +07:00',
      'updated: 2026-10-01 00:00 +07:00',
      'participants:',
      '  - role: authored',
      '    harness: Codex',
      '    model: GPT-5',
      '    at: 2026-10-01 00:00 +07:00',
      '---',
      '',
      example,
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(report.repairs.has(docFile)).toBe(false);
  expect(await read(docFile)).toContain(example);
});

/*
 * A finding nobody may act on is a gate that can only be ignored: seventy-nine
 * of them appeared in this project the moment prose was read everywhere, all
 * inside an immutable record where the path was true when written.
 */
test('a closed record is history, not a defect to fix', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: done',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'It followed docs/backlog/inbox/2026-09-01-b.md.',
      '',
    ].join('\n'),
  });
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

/*
 * The cause is the same every time it is found: a value carrying an unquoted
 * colon. Twenty files here, eighteen in one peer, three in another and
 * thirty-nine more across a fleet sweep — every owner otherwise writes the
 * same throwaway script.
 */
test('an unreadable frontmatter is repaired by quoting, and the bytes inside are unchanged', async () => {
  const { root, read } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task: with a colon',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).toEqual(['frontmatter-unparseable']);
  expect(report.findings[0]?.repairable).toBe(true);
  await repairBacklogContract({ root, report });
  expect(await read('docs/backlog/inbox/2026-09-01-a.md')).toContain(
    'title: "A task: with a colon"',
  );
  expect((await inspectBacklogContract({ root })).findings).toEqual([]);
});

test('a value that already carries a quote is left alone rather than guessed at', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A "quoted" thing: with a colon',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).toEqual(['frontmatter-unparseable']);
  expect(report.findings[0]?.repairable).toBe(false);
});

/*
 * A green report from a checker that predates a finding is indistinguishable
 * from a green report with nothing to find. One consumer's vendored copy was
 * two minor versions behind, so twenty-one unreadable files were reported as
 * "374 tasks, green" — by a checker that had never heard of the finding.
 */
test('the report says which version produced it, green or not', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
  });
  const green = describeBacklogContract(await inspectBacklogContract({ root }));
  expect(green).toMatch(/backlog contract \d+\.\d+\.\d+:/);

  const { root: broken } = await backlog({
    'docs/backlog/inbox/2026-09-01-b.md': task('inbox', 'related: nonesuch'),
  });
  const red = describeBacklogContract(await inspectBacklogContract({ root: broken }));
  expect(red).toMatch(/backlog contract \d+\.\d+\.\d+:/);
});

/*
 * The finding read as YAML hygiene and was fixed in turn. Its consequence is
 * that the file is invisible to every parser — one such file carried a
 * `waiting-on: owner` that would never have reached the owner's page.
 */
test('the unreadable-frontmatter finding names its consequence, not its grammar', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task: with a colon',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings[0]?.hint).toContain('invisible to everything that reads');
  expect(report.findings[0]?.hint).toContain('waiting on the owner');
});

/*
 * The search covers the repository and the write covers the stages allowed
 * to change, because those are different questions. One backlog carried
 * three hundred and thirty-three findings inside `done/` against ninety-one
 * outside, and a single command would have rewritten nine tenths of a record
 * nobody had agreed to touch. A second reader was equally right that a stage
 * dropped from a reference whose target still exists repairs a path without
 * changing a word — so the choice is the repository's to state.
 */
test('a closed record is not rewritten by default, and the withholding is reported', async () => {
  const { root, read } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/done/2026-09-01-b.md': task(
      'done',
      'related: docs/backlog/inbox/2026-09-01-a.md',
    ),
    'docs/backlog/inbox/2026-09-01-c.md': task(
      'inbox',
      'related: docs/backlog/inbox/2026-09-01-a.md',
    ),
  });
  const report = await inspectBacklogContract({ root });
  const applied = await repairBacklogContract({ root, report });
  expect(applied.written).toEqual(['docs/backlog/inbox/2026-09-01-c.md']);
  expect(applied.withheld).toEqual(['docs/backlog/done/2026-09-01-b.md']);
  /* Withheld means unwritten, not unreported. */
  expect(await read('docs/backlog/done/2026-09-01-b.md')).toContain(
    'related: docs/backlog/inbox/2026-09-01-a.md',
  );
});

test('a repository that wants its closed records repaired says which stages', async () => {
  const { root, read } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/done/2026-09-01-b.md': task(
      'done',
      'related: docs/backlog/inbox/2026-09-01-a.md',
    ),
  });
  const report = await inspectBacklogContract({ root });
  const applied = await repairBacklogContract({
    root,
    report,
    writeStages: ['done'],
  });
  expect(applied.written).toEqual(['docs/backlog/done/2026-09-01-b.md']);
  expect(applied.withheld).toEqual([]);
  expect(await read('docs/backlog/done/2026-09-01-b.md')).toContain(
    'related: 2026-09-01-a.md',
  );
});

test('a document outside the backlog has no stage and is always writable', async () => {
  const { root, read } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/architecture/note.md': 'See [it](docs/backlog/inbox/2026-09-01-a.md).\n',
  });
  const report = await inspectBacklogContract({ root });
  expect((await repairBacklogContract({ root, report })).written).toEqual([
    'docs/architecture/note.md',
  ]);
  expect(await read('docs/architecture/note.md')).toContain('`2026-09-01-a.md`');
});

/*
 * A finding the tool cannot repair by construction — a reference whose target
 * exists nowhere — is still there after every `--write`, and in a report that
 * shows only what shrinks it becomes indistinguishable from nothing. One
 * consumer had nineteen of them and no number that would ever move.
 */
test('the summary separates what a write fixes from what it never will', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/inbox/2026-09-01-b.md': task(
      'inbox',
      'related: docs/backlog/planned/2026-09-01-a.md, docs/backlog/planned/2026-09-01-gone.md',
    ),
  });
  const summary = describeBacklogContract(await inspectBacklogContract({ root }));
  expect(summary).toContain('1 repaired by --write');
  expect(summary).toContain('1 beyond repair (the target exists nowhere)');
  expect(summary).toContain('0 needing a decision');
});

/*
 * A keyed reference keeps its key when repaired, so the hazard is narrow: an
 * unkeyed path meant for another repository whose name happens to match a
 * local task would be "repaired" into a bare name that resolves to the wrong
 * one. It cannot be detected from here — the other repository is elsewhere —
 * so it is named where a reader will see it before running --write.
 */
test('a repairable reference without a key warns that the repair assumes this backlog', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/inbox/2026-09-01-b.md': task(
      'inbox',
      'related: docs/backlog/planned/2026-09-01-a.md',
    ),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings[0]?.hint).toContain('owner/repo:2026-09-01-a.md');
  expect(report.findings[0]?.hint).toContain('would find the wrong task');
});

test('a keyed reference keeps its key and needs no such warning', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
    'docs/backlog/inbox/2026-09-01-b.md': task(
      'inbox',
      'related: owner/repo:docs/backlog/planned/2026-09-01-a.md',
    ),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings[0]?.hint).toBe(
    'A reference names a file, never a stage: write owner/repo:2026-09-01-a.md',
  );
});

/*
 * A class nobody looked at reads exactly like a class with nothing in it.
 * Prose inside a closed record is deliberately not judged — the record is
 * immutable and a finding nobody may act on is a gate that can only be
 * ignored — but six of them sat behind one backlog's green, two already
 * dead, with no number anywhere.
 */
test('what is deliberately not examined is still counted', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: done',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'It followed docs/backlog/inbox/2026-09-01-b.md and planned/2026-09-01-c.md.',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.findings).toEqual([]);
  expect(report.unexaminedProseInClosedRecords).toBe(2);
  expect(describeBacklogContract(report)).toContain(
    'not examined: 2 stage path(s) in the prose of closed records',
  );
});

test('a backlog with nothing unexamined says nothing about it', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.unexaminedProseInClosedRecords).toBe(0);
  expect(describeBacklogContract(report)).not.toContain('not examined');
});

/*
 * The canon says "what a repository requires, it declares", and the
 * declaration existed only as flags — so the requirement belonged to whoever
 * typed the command. Anyone running the bare invocation got the defaults and
 * a green that said nothing about the repository's rules: a private working
 * repo owing `participants` from a date had nowhere to say so.
 */
test('a repository declares its contract beside its backlog', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-02-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-02',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared({
      requiredFields: [{ field: 'owner', since: '2026-09-01' }],
    }),
  });
  /* The bare call, exactly as a newcomer or a CI job would make it. */
  const report = await inspectBacklogContract({ root });
  expect(reasons(report.findings)).toEqual(['missing-required-field']);
  expect(report.appliedRequirements).toEqual([
    { field: 'owner', since: '2026-09-01', basis: 'created' },
    ...suiteRequirements,
  ]);
});

test('an explicit argument is the caller overriding, so it wins', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-02-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-02',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared({
      requiredFields: [{ field: 'owner', since: '2026-09-01' }],
    }),
  });
  /*
   * Both halves, because either alone is satisfied by the declaration never
   * being read: the declared rule must bite first, and the override must then
   * silence it.
   */
  expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
    'missing-required-field',
  ]);
  const report = await inspectBacklogContract({ root, requiredFields: [] });
  expect(report.findings).toEqual([]);
});

/*
 * An argument the caller did not give is not an argument. A spread carries an
 * explicitly-undefined key as a present one, so a caller writing
 * `{ root, requiredFields: config.requiredFields }` with an absent config wiped
 * the repository's own rules and reported green — through public API.
 */
test('an argument the caller did not give leaves the declaration standing', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-02-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-02',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared({
      requiredFields: [{ field: 'owner', since: '2026-09-01' }],
    }),
  });

  const report = await inspectBacklogContract({ root, requiredFields: undefined });

  expect(reasons(report.findings)).toEqual(['missing-required-field']);
});

/*
 * Falling back to defaults would put the repository back in the state this
 * file exists to leave, and do it while looking configured.
 */
test('a malformed declaration is refused, not ignored', async () => {
  const { root } = await backlog({
    'docs/backlog/inbox/2026-09-02-a.md': task('inbox'),
    '.passport.json': declared({ requiredFields: 'nope' }),
  });
  await expect(inspectBacklogContract({ root })).rejects.toThrow(
    'is not a repository declaration',
  );
});

/*
 * `done` is terminal, so a path from a closed record to a closed record
 * cannot rot. A path to a stage the target can still leave is alive today
 * and dies at its next move, inside a record nobody may edit.
 */
test('the unexamined count separates what can still rot from what cannot', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: done',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'It followed done/2026-09-01-b.md and planned/2026-09-01-c.md.',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.unexaminedProseInClosedRecords).toBe(2);
  /* Neither target exists in this backlog, so both are dead, not ticking. */
  expect(report.unexaminedProseDead).toBe(2);
  expect(report.unexaminedProseStillMoving).toBe(0);
  expect(describeBacklogContract(report)).toContain('2 name no task this backlog holds');
});

/*
 * Three states, not two, and the middle one is the worst: the file is not
 * where the path says, so the path is dead, while the name still resolves
 * and the whole thing reads as alive. Classifying by the stage written in
 * the path answers where the target *was*.
 */
test('the unexamined count asks where the target is, not where the path says', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-target.md': task('done'),
    'docs/backlog/planned/2026-09-01-moving.md': task('planned'),
    'docs/backlog/done/2026-09-01-record.md': [
      '---',
      'title: A closed record',
      'status: done',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'It followed inbox/2026-09-01-target.md, planned/2026-09-01-moving.md',
      'and done/2026-09-01-target.md.',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.unexaminedProseInClosedRecords).toBe(3);
  /* The target left inbox/ long ago; the name still resolves. */
  expect(report.unexaminedProseAlreadyRotted).toBe(1);
  /* planned/ is where that one actually is, and planned is not terminal. */
  expect(report.unexaminedProseStillMoving).toBe(1);
  const summary = describeBacklogContract(report);
  expect(summary).toContain('1 already rotted');
  expect(summary).toContain('1 name a stage the target can still leave');
});

/*
 * At date precision "before the rule, same day" and "after" are one value, so
 * an honest `since: today` reaches back over work written that morning. One
 * repository declared it truthfully and got thirty-four findings against
 * tasks written hours before the rule landed, with only two outs: lose half a
 * day of coverage, or invent the history the field exists to record.
 */
test('a requirement that arrived inside a day can say the hour', async () => {
  const declaration = {
    requiredFields: [{ field: 'owner', since: '2026-09-01 14:30 +07:00' }],
  };
  const morning = await backlog({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-01 09:15 +07:00',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared(declaration),
  });
  expect((await inspectBacklogContract({ root: morning.root })).findings).toEqual([]);

  const evening = await backlog({
    'docs/backlog/inbox/2026-09-01-b.md': [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-01 20:00 +07:00',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared(declaration),
  });
  expect(
    reasons((await inspectBacklogContract({ root: evening.root })).findings),
  ).toEqual(['missing-required-field']);
});

/*
 * Refining a threshold must never widen it. A date-only task on the day a
 * mid-day rule landed used to be excused as unplaceable, so a repository that
 * replaced `since: 2026-09-01` with the hour the rule actually began exempted
 * every date-only task written that day — sharpening the threshold loosened it
 * over exactly the day it was sharpened for. One repository measured that with
 * two probes; here the same task is asserted against both spellings of the
 * threshold, because a single one cannot see a difference between them.
 */
test('an hour in the threshold never exempts a day the date included', async () => {
  const files = (since: string) => ({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-01',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared({
      requiredFields: [{ field: 'owner', since }],
    }),
  });
  const dated = await backlog(files('2026-09-01'));
  const timed = await backlog(files('2026-09-01 14:30 +07:00'));
  expect(reasons((await inspectBacklogContract({ root: dated.root })).findings)).toEqual([
    'missing-required-field',
  ]);
  expect(reasons((await inspectBacklogContract({ root: timed.root })).findings)).toEqual([
    'missing-required-field',
  ]);
});

/* The day before stays green under both spellings: the rule does not reach back. */
test('a task written the day before is owed nothing under either spelling', async () => {
  const files = (since: string) => ({
    'docs/backlog/inbox/2026-08-31-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-08-31',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared({
      requiredFields: [{ field: 'owner', since }],
    }),
  });
  const dated = await backlog(files('2026-09-01'));
  const timed = await backlog(files('2026-09-01 14:30 +07:00'));
  expect((await inspectBacklogContract({ root: dated.root })).findings).toEqual([]);
  expect((await inspectBacklogContract({ root: timed.root })).findings).toEqual([]);
});

/* An hour on both sides still cuts inside the day, to the minute. */
test('an hour on both sides places a task on its own side of the rule', async () => {
  const files = (created: string) => ({
    'docs/backlog/inbox/2026-09-01-a.md': [
      '---',
      'title: A task',
      'status: inbox',
      `created: ${created}`,
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
    ].join('\n'),
    '.passport.json': declared({
      requiredFields: [{ field: 'owner', since: '2026-09-01 14:30 +07:00' }],
    }),
  });
  const before = await backlog(files('2026-09-01 14:29 +07:00'));
  const after = await backlog(files('2026-09-01 14:31 +07:00'));
  expect((await inspectBacklogContract({ root: before.root })).findings).toEqual([]);
  expect(reasons((await inspectBacklogContract({ root: after.root })).findings)).toEqual([
    'missing-required-field',
  ]);
});

/*
 * "My gate is green" and "a neighbour looked and said green" printed the same
 * tick. Several repositories declared a contract their vendored suite cannot
 * yet enforce, so every green they have is from someone else's checkout.
 */
/*
 * `inbox/2026-06-02-*.md` never resolved and never will. Counting it with a
 * lost task sends a reader looking for a file that did not exist.
 */
test('a pattern is not a lost task', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': [
      '---',
      'title: A closed record',
      'status: done',
      'updated: 2026-10-01 00:00 +07:00',
      '---',
      '',
      'It followed inbox/2026-06-02-*.md at the time.',
      '',
    ].join('\n'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.unexaminedProsePatterns).toBe(1);
  expect(report.unexaminedProseDead).toBe(0);
  expect(describeBacklogContract(report)).toContain('are patterns rather than names');
});

test('a review from outside the tree says so', async () => {
  const { root } = await backlog({
    'docs/backlog/done/2026-09-01-a.md': task('done'),
  });
  const report = await inspectBacklogContract({ root });
  expect(report.checkerOrigin).toContain('outside the tree it checked');
  expect(describeBacklogContract(report)).toContain("not this repository's gate");
});

describe('the lifecycle a task states twice', () => {
  test('the directory is the truth and a disagreeing status is a finding', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('inbox'),
    });
    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'status-contradicts-directory',
    ]);
  });

  test('one name in two stages is one identity in two places', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/inbox/2026-09-01-a.md': task('inbox'),
    });
    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'one-name-two-stages',
    ]);
  });

  test('a clean backlog says so, with the count it counted', async () => {
    const { root } = await backlog({
      'docs/backlog/done/2026-09-01-a.md': task('done'),
      'docs/backlog/inbox/2026-09-01-b.md': task('inbox', 'related: 2026-09-01-a.md'),
    });
    const report = await inspectBacklogContract({ root });
    expect(report.findings).toEqual([]);
    expect(describeBacklogContract(report)).toContain('2 tasks');
  });
});

/**
 * Quoting a scalar is how YAML is written, not what it says.
 *
 * `updated: "2026-09-09 09:53 +07:00"` and the same line without quotes are one
 * string, and reading the quotes as part of the value made the shape check
 * refuse a correct document: a timestamp carrying its day, hour and zone was
 * reported as not carrying them. The ways out were to unquote a value to satisfy
 * a parser, or to stop believing the gate. Found by running the checker over a
 * real backlog whose generator quotes timestamps.
 */
describe('a quoted frontmatter value is the value, not the quotes', () => {
  const requiredFields = [
    { field: 'updated', since: '2026-09-01', shape: 'timestamp' as const },
  ];
  const dated = (line: string) =>
    [
      '---',
      'title: A task',
      'status: inbox',
      'created: 2026-09-02',
      line,
      '---',
      '',
    ].join('\n');

  /*
   * The quotes themselves are a separate lane and a separate finding: reading
   * the value correctly is what these cases are about, and normalising how it
   * is written is what the repair is about. Both are asserted whole rather than
   * filtered, so a new finding has to be looked at rather than slipped past.
   */
  test('a quoted timestamp satisfies the shape', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': dated('updated: "2026-09-02 09:53 +07:00"'),
      '.passport.json': declared({}),
    });

    expect(
      reasons(
        await inspectBacklogContract({ root, requiredFields }).then((r) => r.findings),
      ),
    ).toEqual(['redundant-quotes']);
  });

  test('single quotes are the same', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': dated("updated: '2026-09-02 09:53 +07:00'"),
      '.passport.json': declared({}),
    });

    expect(
      reasons(
        await inspectBacklogContract({ root, requiredFields }).then((r) => r.findings),
      ),
    ).toEqual(['redundant-quotes']);
  });

  /*
   * The control: unquoting must not turn a bare date into a moment. A rule that
   * accepted everything would pass the two tests above for the wrong reason.
   */
  test('a quoted bare date is still refused', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': dated('updated: "2026-09-02"'),
      '.passport.json': declared({}),
    });

    expect(
      reasons(
        await inspectBacklogContract({ root, requiredFields }).then((r) => r.findings),
      ),
    ).toEqual(['redundant-quotes', 'required-field-is-not-a-timestamp']);
  });

  /*
   * A lone quote is not a pair, so nothing is stripped — and the document is
   * broken YAML besides, which the checker says in its own words rather than
   * only through the shape it then fails.
   */
  test('an unmatched quote is left alone, and the document is called broken', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-a.md': dated('updated: "2026-09-02 09:53 +07:00'),
      '.passport.json': declared({}),
    });

    expect(
      reasons(
        await inspectBacklogContract({ root, requiredFields }).then((r) => r.findings),
      ),
    ).toEqual([
      'frontmatter-unparseable',
      'missing-required-field',
      'missing-required-field',
      'missing-required-field',
      'required-field-is-not-a-timestamp',
    ]);
  });
});

describe('release requirements strengthen a declared dependency edge', () => {
  const dependency = 'acme/library:2026-09-01-feature.md';
  const releaseTask = (fields: string[]) =>
    [
      '---',
      'title: Wait for the published library',
      'status: inbox',
      'updated: 2026-10-01 00:00 +07:00',
      ...fields,
      '---',
      '',
    ].join('\n');
  const requirement = (overrides: string[] = []) => [
    'release-requirements:',
    `  - task: ${dependency}`,
    '    project: library',
    '    registry: npm',
    "    package: '@acme/library'",
    '    version: 2.0.0',
    ...overrides,
  ];

  test('an exact publication identity attached to depends-on is accepted', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask([
        `depends-on: ${dependency}`,
        ...requirement(),
      ]),
    });

    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  test('depends-on alone keeps its existing meaning', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask([
        `depends-on: ${dependency}`,
      ]),
    });

    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  test.each([
    ['a missing coordinate', requirement().filter((line) => !line.includes('registry:'))],
    [
      'a coordinate of the wrong type',
      requirement().map((line) => (line.includes('project:') ? '    project: 7' : line)),
    ],
    ['an unknown coordinate', [...requirement(), '    channel: stable']],
    [
      'a version range',
      requirement().map((line) =>
        line.includes('version:') ? '    version: 2.x' : line,
      ),
    ],
  ])('rejects %s', async (_about, written) => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask([
        `depends-on: ${dependency}`,
        ...written,
      ]),
    });

    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'release-requirement-invalid',
    ]);
  });

  test('a repeated coordinate is refused even though YAML keeps the last value', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask([
        `depends-on: ${dependency}`,
        ...requirement(['    registry: npm']),
      ]),
    });

    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'release-requirement-duplicate-field',
    ]);
  });

  test('a repeated coordinate in flow YAML is refused too', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask([
        `depends-on: ${dependency}`,
        `release-requirements: [{ task: ${dependency}, project: library, registry: npm, registry: npm, package: '@acme/library', version: 2.0.0 }]`,
      ]),
    });

    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'release-requirement-duplicate-field',
    ]);
  });

  test('publication coordinates cannot create an undeclared dependency edge', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask(requirement()),
    });

    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'release-requirement-missing-edge',
    ]);
  });

  test('the previous blocked-by edge remains a valid anchor when declared', async () => {
    const { root } = await backlog({
      '.passport.json': declared({
        referenceFields: ['blocked-by'],
      }),
      /* The only reference field declared, so the suite order places it after the suite's own fields. */
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask([
        ...requirement(),
        `blocked-by: ${dependency}`,
      ]),
    });

    expect((await inspectBacklogContract({ root })).findings).toEqual([]);
  });

  test('the field is a non-empty list, not one mapping with a familiar shape', async () => {
    const { root } = await backlog({
      'docs/backlog/inbox/2026-09-02-consumer.md': releaseTask([
        `depends-on: ${dependency}`,
        'release-requirements:',
        `  task: ${dependency}`,
        '  project: library',
        '  registry: npm',
        "  package: '@acme/library'",
        '  version: 2.0.0',
      ]),
    });

    expect(reasons((await inspectBacklogContract({ root })).findings)).toEqual([
      'release-requirements-not-a-list',
    ]);
  });
});
