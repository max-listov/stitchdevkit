import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { parsePassport } from '../quality/src/passport.ts';
import { DEFAULT_FIELD_ORDER } from '../quality/src/repository-layout-schema.ts';
import {
  type ConsumerPassportMigration,
  passportMigrationRefusal,
} from '../src/consumer-update/passport-migration-record.ts';
import {
  assertPassportMigrated,
  planPassportMigration,
} from '../src/consumer-update/plan-passport.ts';

const tempRoot = temporaryRoots();

/*
 * An update from a suite before the whole header order was retired applied the new suite, ran
 * its quality plugins, and failed there on the passport's `rules.fieldOrder`: the suite was in,
 * the verdict said only "exited 1", and the operator removed the key and ran the update again.
 * The passport is now read by the suite being installed before anything is written.
 */
async function consumer(passport: unknown | null): Promise<string> {
  const root = await tempRoot('devkit-update-passport-');
  if (passport !== null)
    await writeFile(
      path.join(root, '.passport.json'),
      typeof passport === 'string' ? passport : `${JSON.stringify(passport, null, 2)}\n`,
    );
  return root;
}

const identity = { schemaVersion: 1, identity: { repositoryId: 'owner/repo' } };

describe('an update reads the passport before it applies', () => {
  test('no passport, or one the suite reads as written, asks nothing', async () => {
    for (const passport of [null, identity]) {
      const contents = new Map<string, string>();
      const root = await consumer(passport);
      expect(
        await planPassportMigration({
          consumerRoot: root,
          packageContents: contents,
          apply: true,
        }),
      ).toEqual({ passport: null, vocabulary: null });
      expect(contents.size).toBe(0);
    }
  });

  test('a retired whole order that only needs deleting is reported, and removed under --align', async () => {
    const text = `{
  // the project's own declaration
  "schemaVersion": 1,
  "identity": { "repositoryId": "owner/repo" },
  "rules": { "fieldOrder": ${JSON.stringify(DEFAULT_FIELD_ORDER)}, "biomeProfile": "strict" }
}
`;
    const root = await consumer(text);
    const file = path.join(root, '.passport.json');

    const reported = new Map<string, string>();
    const { passport: preview } = await planPassportMigration({
      consumerRoot: root,
      packageContents: reported,
      apply: false,
    });
    expect(preview).toMatchObject({ removed: ['rules.fieldOrder'], applied: false });
    expect(preview?.note).toContain('nothing here needs an entry of its own');
    expect(reported.size).toBe(0);

    const aligned = new Map<string, string>();
    const { passport: applied } = await planPassportMigration({
      consumerRoot: root,
      packageContents: aligned,
      apply: true,
    });
    expect(applied?.applied).toBe(true);
    const written = aligned.get(file) ?? '';
    expect(written).not.toContain('fieldOrder');
    expect(written).toContain("// the project's own declaration");
    expect(written).toContain('"biomeProfile": "strict"');
    expect(() => parsePassport({ text: written, root })).not.toThrow();
  });

  test('rules left empty by the removal go with it', async () => {
    const root = await consumer({
      ...identity,
      rules: { fieldOrder: ['title', 'status'] },
    });
    const contents = new Map<string, string>();
    await planPassportMigration({
      consumerRoot: root,
      packageContents: contents,
      apply: true,
    });
    const written = contents.get(path.join(root, '.passport.json')) ?? '';
    expect(JSON.parse(written)).toEqual(identity);
  });

  test('a whole order holding a field of its own needs a reason nobody but the project can give: refused before applying', async () => {
    const root = await consumer({
      ...identity,
      rules: { fieldOrder: [...DEFAULT_FIELD_ORDER, 'target'] },
    });
    const contents = new Map<string, string>();
    const refusal = planPassportMigration({
      consumerRoot: root,
      packageContents: contents,
      apply: true,
    });
    await expect(refusal).rejects.toThrow('move target into rules.headerFields');
    await expect(refusal).rejects.toThrow('Nothing was applied');
    expect(contents.size).toBe(0);
  });

  test('entries that repeat the suite go in the same step, and the words around them stay', async () => {
    const text = `{
  // the project's own declaration
  "schemaVersion": 1,
  "identity": { "repositoryId": "owner/repo" },
  "rules": {
    "requiredFields": [
      { "field": "participants", "since": "2026-09-01" },
      // asked by the owner
      { "field": "completed", "since": "2026-09-01", "stages": ["done"] },
      { "field": "description", "since": "2026-09-01" }
    ],
    "headerFields": [{ "field": "impact", "reason": "what a reader gets" }],
    "biomeProfile": "strict"
  }
}
`;
    const root = await consumer(text);
    const contents = new Map<string, string>();
    const { passport } = await planPassportMigration({
      consumerRoot: root,
      packageContents: contents,
      apply: true,
    });
    expect(passport).toMatchObject({
      applied: true,
      removed: [
        'rules.headerFields impact',
        'rules.requiredFields participants',
        'rules.requiredFields description',
      ],
    });
    const written = contents.get(path.join(root, '.passport.json')) ?? '';
    expect(written).toContain("// the project's own declaration");
    expect(written).toContain('// asked by the owner');
    expect(parsePassport({ text: written, root }).rules).toEqual({
      requiredFields: [{ field: 'completed', since: '2026-09-01', stages: ['done'] }],
      biomeProfile: 'strict',
    });
  });

  test('any other refusal of the passport stops the update in the suite’s own words', async () => {
    const root = await consumer({ ...identity, unknownSection: true });
    await expect(
      planPassportMigration({
        consumerRoot: root,
        packageContents: new Map(),
        apply: true,
      }),
    ).rejects.toThrow(/refuses the project's \.passport\.json.*unknownSection/s);
  });

  test('an apply without --align refuses before it touches the consumer', async () => {
    const migration: ConsumerPassportMigration = {
      file: '.passport.json',
      removed: ['rules.fieldOrder'],
      applied: false,
      note: 'rules.fieldOrder is removed',
    };
    expect(() =>
      assertPassportMigrated({ passport: migration, vocabulary: null }),
    ).toThrow(passportMigrationRefusal(migration));
    expect(passportMigrationRefusal(migration)).toContain('add --align');
    /* The control: a removed key, or none, lets the apply go on. */
    expect(() =>
      assertPassportMigrated({
        passport: { ...migration, applied: true },
        vocabulary: null,
      }),
    ).not.toThrow();
    expect(() =>
      assertPassportMigrated({ passport: null, vocabulary: null }),
    ).not.toThrow();
    /* The transaction asks it first, before any precondition or path is read. */
    const transaction = await Bun.file(
      new URL('../src/consumer-update/locked-transaction.ts', import.meta.url),
    ).text();
    expect(transaction.indexOf('assertPassportMigrated(plan)')).toBeLessThan(
      transaction.indexOf('plan.preconditions'),
    );
  });
});
