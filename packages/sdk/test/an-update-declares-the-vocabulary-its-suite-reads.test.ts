import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  documentVocabulary,
  labelWithColon,
  writtenLabel,
} from '../quality/src/document-vocabulary.ts';
import { parsePassport } from '../quality/src/passport.ts';
import { DEFAULT_FIELD_ORDER } from '../quality/src/repository-layout-schema.ts';
import { vocabularyDeclarationNotice } from '../src/consumer-update/passport-migration-record.ts';
import {
  assertPassportMigrated,
  planPassportMigration,
} from '../src/consumer-update/plan-passport.ts';

const tempRoot = temporaryRoots();

/*
 * A suite that reads task bodies and epoch journals in the vocabulary the passport declares
 * refuses a repository that declares none, and a suite before it refuses the key: no passport
 * could declare it ahead of the update, and an update that left it out turned the consumer's gate
 * red on the very suite it had just installed. The update declares it when the labels decide it.
 */

const identity = { schemaVersion: 1, identity: { repositoryId: 'owner/repo' } };
const readsBodies = { ...identity, rules: { taskBodySince: '2026-11-02' } };

/** A task written in the labels of a ready vocabulary, so this file speaks only English. */
function task(name: 'en' | 'ru'): string {
  const words = documentVocabulary(name);
  return [
    '---',
    'title: Ship the thing',
    'status: done',
    '---',
    '',
    `## ${writtenLabel(words, 'plan')}`,
    '',
    '- [x] Ship it',
    `  ${labelWithColon(words, 'done')} src/thing.ts`,
    '',
    `## ${writtenLabel(words, 'acceptance')}`,
    '',
    '- [x] It ships',
    `  ${labelWithColon(words, 'verified')} bun test, 3 pass / 0 fail`,
    '',
  ].join('\n');
}

async function consumer(input: {
  passport: unknown;
  tasks?: Partial<Record<string, 'en' | 'ru'>>;
  journals?: Partial<Record<string, 'en' | 'ru'>>;
}): Promise<{ root: string; file: string }> {
  const root = await tempRoot('devkit-update-vocabulary-');
  const file = path.join(root, '.passport.json');
  await writeFile(
    file,
    typeof input.passport === 'string'
      ? input.passport
      : `${JSON.stringify(input.passport, null, 2)}\n`,
  );
  const done = path.join(root, 'docs/backlog/done');
  await mkdir(done, { recursive: true });
  for (const [name, language] of Object.entries(input.tasks ?? {}))
    if (language) await writeFile(path.join(done, name), task(language));
  const epochs = path.join(root, 'docs/epochs');
  await mkdir(epochs, { recursive: true });
  for (const [name, language] of Object.entries(input.journals ?? {})) {
    const words = documentVocabulary(language ?? 'en');
    await writeFile(
      path.join(epochs, name),
      `# Epoch 1\n\n## ${writtenLabel(words, 'slice')} 1\n\nWhat moved.\n`,
    );
  }
  return { root, file };
}

async function plan(root: string, apply: boolean) {
  const contents = new Map<string, string>();
  const planned = await planPassportMigration({
    consumerRoot: root,
    packageContents: contents,
    apply,
  });
  return { ...planned, contents };
}

describe('an update declares the vocabulary the suite it installs reads', () => {
  test('a Russian backlog whose rules read bodies is declared "ru" under --align, and reported by the preview', async () => {
    const { root, file } = await consumer({
      passport: readsBodies,
      tasks: { '2026-11-03-one.md': 'ru', '2026-11-04-two.md': 'ru' },
    });

    const preview = await plan(root, false);
    expect(preview.vocabulary).toMatchObject({
      declared: 'rules.vocabulary',
      readers: ['task-bodies'],
      vocabulary: 'ru',
      editable: true,
      applied: false,
    });
    expect(preview.contents.size).toBe(0);
    /* An apply without --align refuses before it writes, saying what --align would write. */
    expect(() => assertPassportMigrated(preview)).toThrow(
      'add --align to the same command to have "rules": { "vocabulary": "ru" } written. Nothing was applied',
    );

    const aligned = await plan(root, true);
    expect(aligned.vocabulary).toMatchObject({ vocabulary: 'ru', applied: true });
    const written = aligned.contents.get(file) ?? '';
    expect(parsePassport({ text: written, root }).rules).toEqual({
      taskBodySince: '2026-11-02',
      vocabulary: 'ru',
    });
    expect(() => assertPassportMigrated(aligned)).not.toThrow();
    expect(vocabularyDeclarationNotice(aligned.vocabulary ?? fail())).toBe(
      '.passport.json: rules.vocabulary "ru" declared, which the suite requires to read task bodies and which owns every label they carry',
    );
  });

  test('an English backlog is declared "en"', async () => {
    const { root, file } = await consumer({
      passport: readsBodies,
      tasks: { '2026-11-03-one.md': 'en' },
    });
    const aligned = await plan(root, true);
    expect(aligned.vocabulary).toMatchObject({ vocabulary: 'en', applied: true });
    expect(parsePassport({ text: aligned.contents.get(file) ?? '', root }).rules).toEqual(
      {
        taskBodySince: '2026-11-02',
        vocabulary: 'en',
      },
    );
  });

  test('a backlog in two vocabularies writes nothing, names the command and the ready vocabularies, and lets the update go on', async () => {
    const { root } = await consumer({
      passport: readsBodies,
      tasks: { '2026-11-03-one.md': 'en', '2026-11-04-two.md': 'ru' },
    });
    const aligned = await plan(root, true);
    expect(aligned.vocabulary).toMatchObject({
      vocabulary: null,
      editable: false,
      ready: ['en', 'zh', 'ru'],
      applied: false,
    });
    expect(aligned.contents.size).toBe(0);
    const notice = vocabularyDeclarationNotice(aligned.vocabulary ?? fail());
    expect(notice).toContain('belong to no single ready vocabulary');
    expect(notice).toContain(
      'declare "rules": { "vocabulary": "en" } or "rules": { "vocabulary": "zh" } or "rules": { "vocabulary": "ru" } in .passport.json',
    );
    expect(notice).toContain('run `devkit quality backlog --write`');
    /* No passport could have declared it to the suite being replaced: the update is not refused. */
    expect(() => assertPassportMigrated(aligned)).not.toThrow();
  });

  test('a passport that already declares a vocabulary is left as written', async () => {
    const { root } = await consumer({
      passport: { ...identity, rules: { taskBodySince: '2026-11-02', vocabulary: 'en' } },
      tasks: { '2026-11-03-one.md': 'ru' },
    });
    const aligned = await plan(root, true);
    expect(aligned.vocabulary).toBeNull();
    expect(aligned.contents.size).toBe(0);
  });

  test('a repository whose rules read no body and which keeps no journal owes nothing', async () => {
    const { root } = await consumer({
      passport: identity,
      tasks: { '2026-11-03-one.md': 'ru' },
    });
    const aligned = await plan(root, true);
    expect(aligned.vocabulary).toBeNull();
    expect(aligned.contents.size).toBe(0);
  });

  test('epoch journals owe it without any rule, and their labels decide it', async () => {
    const { root, file } = await consumer({
      passport: identity,
      journals: { '2026-11-01-first.md': 'ru' },
    });
    const aligned = await plan(root, true);
    expect(aligned.vocabulary).toMatchObject({
      readers: ['epoch-journals'],
      vocabulary: 'ru',
      applied: true,
    });
    expect(parsePassport({ text: aligned.contents.get(file) ?? '', root }).rules).toEqual(
      { vocabulary: 'ru' },
    );
  });

  test('a retired key and an owed vocabulary are settled in one write of the passport', async () => {
    const text = `{
  // the project's own declaration
  "schemaVersion": 1,
  "identity": { "repositoryId": "owner/repo" },
  "rules": {
    "fieldOrder": ${JSON.stringify(DEFAULT_FIELD_ORDER)},
    "taskBodySince": "2026-11-02"
  }
}
`;
    const { root, file } = await consumer({
      passport: text,
      tasks: { '2026-11-03-one.md': 'ru' },
    });
    const aligned = await plan(root, true);
    expect(aligned.passport).toMatchObject({
      removed: ['rules.fieldOrder'],
      applied: true,
    });
    expect(aligned.vocabulary).toMatchObject({ vocabulary: 'ru', applied: true });
    const written = aligned.contents.get(file) ?? '';
    expect(written).not.toContain('fieldOrder');
    expect(written).toContain("// the project's own declaration");
    expect(parsePassport({ text: written, root }).rules).toEqual({
      taskBodySince: '2026-11-02',
      vocabulary: 'ru',
    });
  });
});

function fail(): never {
  throw new Error('expected a vocabulary declaration');
}
