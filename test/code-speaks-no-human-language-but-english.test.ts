import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from 'stitchdevkit/fs';
import { runProcessSync } from './fixtures/run-process.ts';

/*
 * Everything this repository writes and ships speaks English: code, comments, scripts, templates,
 * documents, the changelog and the consumer register. A project that speaks another language keeps
 * its own words, and the only place the package holds a language other than English is the ready
 * vocabulary of task and journal markup, which is data a repository declares, and the tests that
 * prove a backlog in such a vocabulary reads the same as an English one.
 *
 * So a letter of any script but Latin — Cyrillic, Han, Arabic, Greek, any of them — is refused in
 * every file Git lists, tracked or not yet (what is ignored is no source, and a binary is skipped by
 * its NUL byte). The exceptions are listed below by path, each with its reason, and an exception
 * that excuses nothing is refused as well: an allowance outlives its reason silently otherwise.
 */

const ROOT = path.resolve(import.meta.dir, '..');

/**
 * A letter of a script other than Latin. Marks, digits, punctuation and symbols are no language, and
 * neither is a letter no script owns (`ℹ`, `µ`, `ℓ` are of the Common script): every alphabet a
 * person writes in is a script of its own.
 */
const FOREIGN_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

interface Exemption {
  /** A repository path, or a directory when it ends with `/`. */
  readonly path: string;
  readonly reason: string;
}

/** The files that hold another language on purpose. */
export const EXEMPTIONS: readonly Exemption[] = [
  {
    path: 'packages/sdk/quality/src/locales/ru.ts',
    reason:
      'the ready Russian vocabulary of task and journal markup: a language a repository declares, as data',
  },
  {
    path: 'packages/sdk/quality/test/fixtures/language-vocabularies.ts',
    reason:
      'vocabularies of Chinese, Kazakh and Tajik a project declares for its own backlog: the subject of the any-language tests',
  },
  {
    path: 'packages/sdk/quality/test/a-backlog-in-any-language.test.ts',
    reason:
      'tasks written wholly in Chinese, Kazakh and Tajik, and the Russian twin of an English backlog: the subject of the test',
  },
  {
    path: 'packages/sdk/quality/test/a-vocabulary-is-declared-by-the-passport.test.ts',
    reason: 'Russian and Chinese labels whose vocabulary the passport must name',
  },
  {
    path: 'packages/sdk/test/fixtures/epoch-journals/',
    reason: "journals written in the ready Russian vocabulary, the parser's corpus",
  },
  {
    path: 'packages/sdk/test/epoch-journal.test.ts',
    reason:
      'edits the Russian corpus journals and guards the regex word boundary, which never fires beside a Cyrillic letter',
  },
];

function exemptionOf(file: string): Exemption | undefined {
  return EXEMPTIONS.find((entry) =>
    entry.path.endsWith('/') ? file.startsWith(entry.path) : file === entry.path,
  );
}

/** Every line of `text` that holds a letter of another script, as `line: letter`. */
export function foreignLetters(text: string): string[] {
  return text.split('\n').flatMap((line, index) => {
    const letter = FOREIGN_LETTER.exec(line)?.[0];
    return letter ? [`${index + 1}: ${letter}`] : [];
  });
}

function listedFiles(): string[] {
  const listed = runProcessSync(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    ROOT,
  );
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split('\0').filter((file) => file !== '');
}

/** The listed files with a letter of another script, each with the lines that hold one. */
async function filesInAnotherLanguage(): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  for (const file of listedFiles()) {
    // tolerates: a tracked file deleted from the working tree (ENOENT only) holds no text.
    const bytes = await readFile(path.join(ROOT, file)).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (bytes === null || bytes.subarray(0, 8_192).includes(0)) continue;
    const lines = foreignLetters(bytes.toString('utf8'));
    if (lines.length > 0) found.set(file, lines);
  }
  return found;
}

/* The samples are built from code points, so this file itself speaks only English. */
const word = (...points: number[]) => String.fromCodePoint(...points);
const CYRILLIC = word(0x0412, 0x044b, 0x043f, 0x0443, 0x0441, 0x043a);
const HAN = word(0x7f3a, 0x5c11);
const KAZAKH = word(0x049b, 0x0430, 0x0434, 0x0430, 0x043c);
const TAJIK = word(0x04b3, 0x0430, 0x043c, 0x0430);
const GREEK = word(0x0391, 0x03bb, 0x03c6, 0x03b1);
const first = (sample: string) => String.fromCodePoint(sample.codePointAt(0) ?? 0);

describe('the detector', () => {
  test('finds a letter of any other script, in code, in a comment and in prose', () => {
    expect(foreignLetters(`const title = '${CYRILLIC}';`)).toEqual([
      `1: ${first(CYRILLIC)}`,
    ]);
    expect(foreignLetters(`const a = 1;\n// ${HAN}`)).toEqual([`2: ${first(HAN)}`]);
    expect(foreignLetters(`# ${KAZAKH}`)).toEqual([`1: ${first(KAZAKH)}`]);
    expect(foreignLetters(`/* ${TAJIK} */`)).toEqual([`1: ${first(TAJIK)}`]);
    expect(foreignLetters(`{"title": "${GREEK}"}`)).toEqual([`1: ${first(GREEK)}`]);
  });

  test('passes Latin letters of any language, symbols and letters no script owns', () => {
    expect(
      foreignLetters(
        [
          "const café = 'naïve façade, Ærø, ğ, ș, ñ';",
          "const icon = 'ℹ'; const unit = 'µs, ℓ';",
          'const line = `a → b · ✓ — № «quoted» “quoted” 📦`;',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  test('an exemption names a repository path and its reason', () => {
    for (const entry of EXEMPTIONS) {
      expect(entry.path).not.toStartWith('/');
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });
});

describe('the repository', () => {
  test('every exemption excuses a file that holds another language', async () => {
    const found = [...(await filesInAnotherLanguage()).keys()];
    const idle = EXEMPTIONS.filter(
      (entry) => !found.some((file) => exemptionOf(file) === entry),
    ).map((entry) => entry.path);
    expect(idle).toEqual([]);
  });

  test('speaks no human language but English', async () => {
    const files = listedFiles();
    expect(files.length).toBeGreaterThan(2_000);
    expect(files.some((file) => file.startsWith('docs/'))).toBe(true);
    const offenders = [...(await filesInAnotherLanguage())]
      .filter(([file]) => exemptionOf(file) === undefined)
      .map(([file, lines]) => `${file}: ${lines.length} line(s), first ${lines[0]}`);
    expect(offenders).toEqual([]);
  });
});
