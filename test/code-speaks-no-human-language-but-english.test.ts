import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { englishTextPlaces } from '../packages/sdk/quality/src/cli-english-text.ts';
import {
  foreignLines,
  inspectEnglishText,
} from '../packages/sdk/quality/src/english-text.ts';
import { readPassport } from '../packages/sdk/quality/src/passport.ts';

/*
 * Everything this repository writes and ships speaks English: code, comments, scripts, templates,
 * documents, the changelog and the consumer register. The package ships the check to every public
 * repository (`devkit quality english-text`, and `check` where the passport says `public-source`),
 * and is held to it here. The one place with other languages is the dictionary of ready vocabularies,
 * named in the passport: English, Chinese and Russian words of task markup.
 */

const ROOT = path.resolve(import.meta.dir, '..');

/* The samples are built from code points, so this file itself speaks only English. */
const word = (...points: number[]) => String.fromCodePoint(...points);
const SAMPLES: Readonly<Record<string, string>> = {
  Cyrillic: word(0x0412, 0x044b, 0x043f, 0x0443, 0x0441, 0x043a),
  Han: word(0x7f3a, 0x5c11),
  Kazakh: word(0x049b, 0x0430, 0x0434, 0x0430, 0x043c),
  Tajik: word(0x04b3, 0x0430, 0x043c, 0x0430),
  Greek: word(0x0391, 0x03bb, 0x03c6, 0x03b1),
};

describe('the detector', () => {
  test('finds a letter of any other script, in code, in a comment and in prose', () => {
    for (const sample of Object.values(SAMPLES)) {
      const letter = `U+${(sample.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
      expect(foreignLines(`const title = '${sample}';`)).toEqual([{ line: 1, letter }]);
      expect(foreignLines(`const a = 1;\n// ${sample}`)).toEqual([{ line: 2, letter }]);
      expect(foreignLines(`# Title\n\n${sample}\n`)).toEqual([{ line: 3, letter }]);
    }
  });

  test('passes Latin letters of any language, symbols and letters no script owns', () => {
    expect(
      foreignLines(
        [
          "const café = 'naïve façade, Ærø, ğ, ș, ñ';",
          "const icon = 'ℹ'; const unit = 'µs, ℓ';",
          'const line = `a → b · ✓ — № «quoted» “quoted” 📦`;',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

test('the repository speaks no human language but English', async () => {
  const allow = englishTextPlaces(await readPassport(ROOT));
  expect(allow).toEqual(['packages/sdk/quality/src/locales']);
  const report = await inspectEnglishText({ root: ROOT, allow });
  expect(report.checkedFiles).toBeGreaterThan(2_000);
  expect(report).toMatchObject({ findings: [], idle: [] });
});
