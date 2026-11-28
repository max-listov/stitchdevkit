import { describe, expect, test } from 'bun:test';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  documentVocabulary,
  writtenLabel,
} from '../packages/sdk/quality/src/document-vocabulary.ts';
import {
  assertedBacklogRefusal,
  backlogDenominator,
  backlogVerdict,
  checkDocumentation,
  documentationFailures,
  researchPass,
  stampIsInTheFuture,
} from '../scripts/docs-gate.ts';
import { absentPath, temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/** The Russian acceptance heading, from the ready vocabulary that holds the language. */
const RUSSIAN_ACCEPTANCE = writtenLabel(documentVocabulary('ru'), 'acceptance');

async function fixture(): Promise<string> {
  const root = await tempRoot('devkit-docs-gate-');
  await mkdir(path.join(root, 'docs/architecture'), { recursive: true });
  await mkdir(path.join(root, 'docs/research'), { recursive: true });
  await mkdir(path.join(root, 'docs/decisions'), { recursive: true });
  await Bun.write(
    path.join(root, 'README.md'),
    '[latest](https://example.com/releases/latest) [architecture](docs/architecture/system.md)\n',
  );
  await Bun.write(
    path.join(root, 'docs/architecture/system.md'),
    '---\ntitle: System\ndescription: Current system.\ntype: architecture\nstatus: active\ncreated: 2026-08-14\nupdated: 2026-08-14\n---\n',
  );
  return root;
}

describe('documentation gate', () => {
  test('source-only documentation needs no internal research or backlog', async () => {
    const root = await fixture();
    await rm(path.join(root, 'docs/research'), { recursive: true });
    await rm(path.join(root, 'docs/decisions'), { recursive: true });
    expect(await documentationFailures(root, new Date('2026-08-14'))).toEqual([]);
  });

  test('missing required architecture and invalid optional directories fail closed', async () => {
    const root = await fixture();
    await rm(path.join(root, 'docs/research'), { recursive: true });
    await Bun.write(path.join(root, 'docs/research'), 'not a directory');
    await expect(documentationFailures(root)).rejects.toThrow();
    await rm(path.join(root, 'docs/research'));
    await mkdir(path.join(root, 'docs/backlog'), { recursive: true });
    await Bun.write(path.join(root, 'docs/backlog/inbox'), 'not a directory');
    await expect(documentationFailures(root)).rejects.toThrow();
    await rm(path.join(root, 'docs/backlog/inbox'));
    await rm(path.join(root, 'docs/architecture'), { recursive: true });
    await expect(documentationFailures(root)).rejects.toThrow();
  });

  test('rejects a stale current version pin', async () => {
    const root = await fixture();
    await Bun.write(path.join(root, 'README.md'), 'Current release: v0.5.0\n');
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      ),
    ).toContain('current release must use releases/latest, not a version pin');
  });

  test('rejects a broken internal link', async () => {
    const root = await fixture();
    await Bun.write(
      path.join(root, 'README.md'),
      '[missing](docs/architecture/missing.md)\n',
    );
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      ),
    ).toContain('broken local link: docs/architecture/missing.md');
  });

  test('rejects a finished task that never left its stage', async () => {
    const root = await fixture();
    await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
    await Bun.write(
      path.join(root, 'docs/backlog/inbox/2026-08-24-shipped.md'),
      '---\ntitle: Shipped\ndescription: Work that shipped.\ntype: task\nstatus: inbox\ncreated: 2026-08-14\nupdated: 2026-08-14\n---\n\n## Plan\n\n- [x] Build the thing.\n  Done: `src/thing.ts`\n',
    );
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      ),
    ).toContain(
      'every box is closed and the work is recorded, but the task never left inbox/',
    );
  });

  test('rejects a status that contradicts the directory', async () => {
    const root = await fixture();
    await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
    await Bun.write(
      path.join(root, 'docs/backlog/done/2026-08-24-mislabelled.md'),
      '---\ntitle: Mislabelled\ndescription: Closed but labelled otherwise.\ntype: task\nstatus: in-progress\ncreated: 2026-08-14\nupdated: 2026-08-14\n---\n',
    );
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      ),
    ).toContain('status is in-progress but the task sits in done/');
  });

  /**
   * Which unticked line in a closed task is a defect, and which is the record.
   *
   * Refusing every open box made the rule unusable against a real backlog: a
   * closed task records what it deliberately did not build under its record of
   * what was done, and that gap is worth more than a file which ticks everything and explains
   * the holes underneath. The plan section is the same kind of line — a route, not a
   * result, and a step dropped while working belongs in the record.
   *
   * Acceptance is the one section where the box contradicts the file it sits
   * in: it is the contract of doneness, so an unproven line there and
   * `status: done` cannot both be true.
   */
  async function closedTask(root: string, name: string, body: string): Promise<void> {
    await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
    await Bun.write(
      path.join(root, `docs/backlog/done/${name}`),
      `---\ntitle: Half\ndescription: Closed with work left.\ntype: task\nstatus: done\ncreated: 2026-08-14\nupdated: 2026-08-14\n---\n\n${body}`,
    );
  }

  test('rejects an unproven acceptance line in a closed task', async () => {
    const root = await fixture();
    await closedTask(root, '2026-08-24-half.md', '## Acceptance\n\n- [ ] Not proven.\n');
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      )[0],
    ).toContain('unticked line under Acceptance');
  });

  test('quoted acceptance is provenance, but a real open step still refuses closure', async () => {
    const root = await fixture();
    const quoted =
      '## Origin\n\n````markdown\n## Acceptance\n- [ ] Original request.\n```\n- [ ] Still quoted.\n````\n\n## Acceptance\n- [x] Delivered.\n';
    await closedTask(root, '2026-08-24-quoted.md', quoted);
    expect(await documentationFailures(root, new Date('2026-08-14'))).toEqual([]);
    await closedTask(root, '2026-08-24-quoted.md', `${quoted}  - [ ] Not verified.\n`);
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      ),
    ).toEqual([
      'a closed task leaves an unticked line under Acceptance, so it claims to be finished with work it never proved',
    ]);
  });

  /*
   * The Cyrillic heading is the case, not decoration. The first version of this
   * rule ended its pattern with a `\b`, which JavaScript defines through the
   * ASCII-only `\w` and so never fires after a Cyrillic letter: it matched
   * `Acceptance`, silently skipped its Russian spelling, and would have reported
   * a subset of the findings while looking like it had checked for all of them.
   */
  test('rejects an unproven acceptance line under a Cyrillic heading', async () => {
    const root = await fixture();
    await closedTask(
      root,
      '2026-08-24-cyrillic.md',
      `## ${RUSSIAN_ACCEPTANCE}\n\n- [ ] Not proven.\n`,
    );
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      )[0],
    ).toContain(`unticked line under ${RUSSIAN_ACCEPTANCE}`);
  });

  /*
   * A plan is a route and acceptance is the result. Plans change while the work
   * is done, so a step dropped along the way is the record doing its job; an
   * unproven acceptance line in the same file would contradict `status: done`.
   */
  test('permits an unbuilt plan line when the acceptance is proven', async () => {
    const root = await fixture();
    await closedTask(
      root,
      '2026-08-24-route.md',
      '## Plan\n\n- [ ] Not built: the route changed.\n\n## Acceptance\n\n- [x] Proven.\n',
    );
    expect(await documentationFailures(root, new Date('2026-08-14'))).toEqual([]);
  });

  test('permits the gap a closed task records under what was done', async () => {
    const root = await fixture();
    await closedTask(
      root,
      '2026-08-24-honest.md',
      '## What was done\n\n- [x] Made.\n\n### What was not done\n\n- [ ] Not done on purpose: it went into a separate task.\n',
    );
    expect(await documentationFailures(root, new Date('2026-08-14'))).toEqual([]);
  });

  test('rejects future released metadata', async () => {
    const root = await fixture();
    const file = path.join(root, 'docs/architecture/system.md');
    await Bun.write(
      file,
      (await Bun.file(file).text()).replace(
        'updated: 2026-08-14\n',
        'updated: 2026-08-14\nreleased: 2026-08-15\n',
      ),
    );
    expect(
      (await documentationFailures(root, new Date('2026-08-14'))).map(
        (item) => item.detail,
      ),
    ).toContain('released is in the future: 2026-08-15');
  });

  test('a stamp with an offset is a moment, not a date in UTC', () => {
    /* 00:52 in +07:00 is 17:52 UTC the day before: now, not the future. */
    const now = new Date('2026-09-22T17:53:00Z');
    expect(stampIsInTheFuture('2026-09-23 00:52 +07:00', now)).toBe(false);
    /* Negative control: an hour ahead in the same zone is the future. */
    expect(stampIsInTheFuture('2026-09-23 01:53 +07:00', now)).toBe(true);
    /* A bare date is future only once no zone has reached it. */
    expect(stampIsInTheFuture('2026-09-23', now)).toBe(false);
    expect(stampIsInTheFuture('2026-09-24', now)).toBe(true);
  });
});

/**
 * A verdict may not claim what it never read.
 *
 * The line used to end with «and backlog lifecycle verified» whatever it had
 * found, and in the source checkout it had found nothing at all: the backlog is
 * kept outside it, so five stage reads returned empty and every backlog rule
 * ran over zero files. The sentence was true about the rules and false about
 * this repository, and it printed on every release for weeks while closed tasks
 * carried unproven acceptance one directory away. The count is what makes the
 * difference visible, so it travels with the claim.
 */
describe('the backlog denominator the verdict rests on', () => {
  test('an empty scan is reported as a measurement not taken', () => {
    expect(backlogVerdict(0)).toContain('NOT examined');
  });

  test('a real scan says how many task files it judged', () => {
    expect(backlogVerdict(12)).toContain('12 task file(s)');
  });

  test('the verdict over a checkout without a backlog does not claim one', async () => {
    const root = await fixture();
    const lines: string[] = [];
    await checkDocumentation(root, { log: (line) => lines.push(line) });
    expect(lines[0]).toStartWith('?');
    expect(lines[0]).toContain('NOT examined');
  });

  test('the backlog rules read the root they are given, not the source root', async () => {
    const root = await fixture();
    const elsewhere = await fixture();
    await mkdir(path.join(elsewhere, 'docs/backlog/done'), { recursive: true });
    await Bun.write(
      path.join(elsewhere, 'docs/backlog/done/2026-08-24-unproven.md'),
      '---\ntitle: Half\ndescription: Closed with work left.\ntype: task\nstatus: done\ncreated: 2026-08-14\nupdated: 2026-08-14\n---\n\n## Acceptance\n\n- [ ] Not proven.\n',
    );

    expect(await backlogDenominator(root)).toBe(0);
    expect(await backlogDenominator(elsewhere)).toBe(1);
    /* The defect is invisible from the source root and named from the real one. */
    expect(await documentationFailures(root, new Date('2026-08-14'))).toEqual([]);
    expect(
      (await documentationFailures(root, new Date('2026-08-14'), elsewhere)).map(
        (item) => item.detail,
      )[0],
    ).toContain('unticked line under Acceptance');
  });
});

/**
 * Naming a root is a claim, and an unmet claim is red.
 *
 * Measured before this existed, by exit code rather than by reading the line:
 * a path that does not exist produced the same `?` and the same exit 0 as a checkout
 * that genuinely keeps no external backlog. So a typo in any caller bought a
 * green run that examined nothing, and the gate could not say which of the two
 * it meant. Worse, a person who aimed at the `docs/backlog` directory itself —
 * one level below what this reads — was told "no task files were found" about a
 * tree holding thirty of them, and believed it twice, because the sentence is
 * exactly what an empty checkout legitimately prints.
 */
describe('a named backlog root is a claim the gate holds the caller to', () => {
  test('a root that does not exist is refused, not reported as empty', async () => {
    const root = absentPath(await tempRoot('devkit-docs-gate-absent-'), 'path');
    const refusal = assertedBacklogRefusal({
      asserted: true,
      root,
      exists: false,
      examined: 0,
    });

    expect(refusal).toContain(root);
    expect(refusal).toContain('does not exist');
  });

  /* The likelier mistake, and a different one: the root is real, just too deep. */
  test('a root holding no task files says where the gate actually looked', () => {
    const refusal = assertedBacklogRefusal({
      asserted: true,
      root: '/somewhere/docs/backlog',
      exists: true,
      examined: 0,
    });

    expect(refusal).toContain('holds no task files');
    expect(refusal).toContain('docs/backlog/<stage>');
  });

  test('a root that holds task files is no refusal at all', () => {
    expect(
      assertedBacklogRefusal({
        asserted: true,
        root: '/somewhere',
        exists: true,
        examined: 473,
      }),
    ).toBeNull();
  });

  /*
   * The control that keeps this a fork rather than a new blanket refusal: with
   * no argument nobody claimed a backlog exists, so an empty scan stays the
   * honest unknown it has always been. A rule that reddened this case too would
   * fail every checkout that keeps its backlog elsewhere and says so.
   */
  test('an unnamed root is not a claim, so an empty scan stays unknown', () => {
    expect(
      assertedBacklogRefusal({
        asserted: false,
        root: '/somewhere',
        exists: true,
        examined: 0,
      }),
    ).toBeNull();
  });

  test('the gate itself refuses a named root it cannot read', async () => {
    const root = await fixture();

    await expect(
      checkDocumentation(root, {
        backlogRoot: path.join(root, 'no-such-backlog'),
        log: () => undefined,
      }),
    ).rejects.toThrow(/does not exist/u);
  });

  test('the gate still answers unknown when no root was named', async () => {
    const root = await fixture();
    const lines: string[] = [];

    await checkDocumentation(root, { log: (line) => lines.push(line) });

    expect(lines[0]).toStartWith('?');
  });
});

describe('the research pass', () => {
  async function research(root: string, name: string, header: string): Promise<void> {
    await mkdir(path.join(root, 'docs/research'), { recursive: true });
    await Bun.write(path.join(root, `docs/research/${name}`), `${header}\nbody\n`);
  }

  test('counts documents that predate the form and fails on none of them', async () => {
    const root = await fixture();
    await research(
      root,
      '2026-01-02-old.md',
      '---\ntitle: Old\ndescription: d\ntype: research\nstatus: active\ncreated: 2026-01-02\nupdated: 2026-01-02\n---',
    );
    const pass = await researchPass({ root, backlogRoot: root });
    expect(pass.failures).toEqual([]);
    expect(pass.notes).toEqual([
      '2 finding(s) across 1 research document(s); 1 predate the form and need marking',
    ]);
  });

  test('enforces the form from the date the repository declares', async () => {
    const root = await fixture();
    await Bun.write(
      path.join(root, '.passport.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'example/fixture',
            project: 'fixture',
            policy: 'own-private',
          },
          rules: { researchSince: '2026-09-01' },
        },
        null,
        2,
      )}\n`,
    );
    await research(
      root,
      '2026-01-02-old.md',
      '---\ntitle: Old\ndescription: d\ntype: research\nstatus: active\ncreated: 2026-01-02\nupdated: 2026-01-02\n---',
    );
    await research(
      root,
      '2026-09-14-concluded.md',
      '---\ntitle: New\ndescription: d\ntype: research\nkind: question\nstatus: concluded\nquestion: does it hold\ncreated: 2026-09-14\nupdated: 2026-09-14\n---',
    );
    const pass = await researchPass({ root, backlogRoot: root });
    /* The historical document is still only counted; the new one is judged. */
    expect(pass.failures.map((failure) => failure.file)).toEqual([
      'docs/research/2026-09-14-concluded.md',
    ]);
    expect(pass.failures[0]?.detail).toMatch(
      /verdict: a concluded document owes a verdict/,
    );
    expect(pass.notes[0]).toMatch(/1 predate the form/);
  });

  test('a checkout with no research documents says nothing about research', async () => {
    const root = await fixture();
    const pass = await researchPass({ root, backlogRoot: root });
    expect(pass).toEqual({ failures: [], notes: [] });
  });
});
