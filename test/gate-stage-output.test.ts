import { expect, test } from 'bun:test';
import { stageLineWriter } from '../scripts/gate-stage-output.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const KEY = String.fromCodePoint(0x043a, 0x043b, 0x044e, 0x0447);

const bytes = (text: string) => new TextEncoder().encode(text);

function writer() {
  const written: string[] = [];
  return { written, stage: stageLineWriter('lint', (line) => written.push(line)) };
}

/*
 * Stages that run together share one terminal. A line is the unit that must stay whole, because
 * a reader of the log learns who said it from the mark in front of it.
 */
test('every complete line is written whole with the name of its stage', () => {
  const { written, stage } = writer();
  stage.write(bytes('first\nsecond\n'));
  expect(written).toEqual(['[lint] first\n', '[lint] second\n']);
});

test('a line that arrives in pieces is written once, when it is complete', () => {
  const { written, stage } = writer();
  stage.write(bytes('half of'));
  expect(written).toEqual([]);
  stage.write(bytes(' a line\nand the'));
  expect(written).toEqual(['[lint] half of a line\n']);
  stage.write(bytes(' next\n'));
  expect(written).toEqual(['[lint] half of a line\n', '[lint] and the next\n']);
});

test('a character cut across two chunks is not broken, and an empty line stays a line', () => {
  const { written, stage } = writer();
  const encoded = bytes(`${KEY}\n\nend\n`);
  stage.write(encoded.slice(0, 3));
  stage.write(encoded.slice(3));
  expect(written).toEqual([`[lint] ${KEY}\n`, '[lint] \n', '[lint] end\n']);
});

test('the end writes a last line that had no newline, and writes nothing when there is none', () => {
  const { written, stage } = writer();
  stage.write(bytes('done\nunterminated'));
  stage.end();
  expect(written).toEqual(['[lint] done\n', '[lint] unterminated\n']);
  stage.end();
  expect(written).toHaveLength(2);
  const quiet = writer();
  quiet.stage.write(bytes('whole\n'));
  quiet.stage.end();
  expect(quiet.written).toEqual(['[lint] whole\n']);
});
