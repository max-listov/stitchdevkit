import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { readPassport } from '../packages/sdk/quality/src/passport.ts';
import {
  declaredScripts,
  foreignProseLines,
  inspectProseScripts,
} from '../packages/sdk/quality/src/prose-scripts.ts';

/*
 * This repository declares that its documents and comments are in the Latin script
 * (`rules.proseScripts` of its passport), and holds itself to it with the check the package ships.
 * The dictionary of ready vocabularies and the samples of tests are data and may hold any words.
 */

const LATIN = declaredScripts(['Latin']);
const ROOT = path.resolve(import.meta.dir, '..');

const word = (...points: number[]) => String.fromCodePoint(...points);
const SAMPLES: Readonly<Record<string, string>> = {
  Cyrillic: word(0x0412, 0x044b, 0x043f, 0x0443, 0x0441, 0x043a),
  Han: word(0x7f3a, 0x5c11),
  Greek: word(0x0391, 0x03bb, 0x03c6, 0x03b1),
};

describe('the detector', () => {
  test('finds a line of prose in any other language, and passes the same word as data', () => {
    for (const sample of Object.values(SAMPLES)) {
      expect(foreignProseLines('a.ts', `const a = 1;\n// ${sample}`, LATIN)).toEqual([2]);
      expect(foreignProseLines('a.md', `# Title\n\n${sample}\n`, LATIN)).toEqual([3]);
      expect(foreignProseLines('a.yml', `a: 1 # ${sample}\n`, LATIN)).toEqual([1]);
      expect(
        foreignProseLines('a.html', `<!--\n${sample}\n-->\n${sample}`, LATIN),
      ).toEqual([2]);
      expect(foreignProseLines('a.ts', `const title = '${sample}';`, LATIN)).toEqual([]);
      expect(foreignProseLines('a.md', `The word ${sample} is a name.`, LATIN)).toEqual(
        [],
      );
    }
  });

  test('passes Latin letters of any language, symbols and single letters', () => {
    const text = [
      '// caf\u00e9, na\u00efve fa\u00e7ade, \u00c6r\u00f8',
      `// \u2139 \u00b5s \u2192 \u2713 \u2014 \u2116 ${word(0x03bb)} ${word(0x4e2d)}`,
    ].join('\n');
    expect(foreignProseLines('a.ts', text, LATIN)).toEqual([]);
  });
});

test('the repository keeps to the script it declares', async () => {
  const scripts = (await readPassport(ROOT))?.rules?.proseScripts;
  expect(scripts).toEqual(['Latin']);
  const report = await inspectProseScripts({ root: ROOT, scripts: scripts ?? [] });
  expect(report.checkedFiles).toBeGreaterThan(2_000);
  expect(report.findings).toEqual([]);
});
