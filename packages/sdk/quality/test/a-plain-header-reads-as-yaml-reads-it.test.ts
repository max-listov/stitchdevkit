import { expect, test } from 'bun:test';
import { isNode, isScalar } from 'yaml';
import { parseTaskHeader } from '../src/task-header.ts';
import { readPlainHeader } from '../src/task-header-plain.ts';

/** What a header may hold, the ordinary beside everything that has a second meaning in YAML. */
const VALUES = [
  'word',
  'two words',
  'ends with a colon:',
  'one: two',
  'a:b',
  'https://example.com/a#b',
  'cut here #8309',
  'cut#not',
  '# all of it',
  '"quoted: # value"',
  '"an \\"escape\\""',
  '"open',
  "'single'",
  "'it''s'",
  "'a' b",
  '[a, b]',
  '[a, "b"]',
  '[ a , 7 ]',
  '[]',
  '[a,]',
  '[a, [b]]',
  '[a: b]',
  '[a',
  '{a: b}',
  '7',
  '-7',
  '+7',
  '007',
  '1.5',
  '.5',
  '1e3',
  '0x1F',
  '0o17',
  '1_000',
  '.inf',
  '-.inf',
  '.nan',
  'NaN',
  'Infinity',
  'null',
  'Null',
  '~',
  'true',
  'FALSE',
  'yes',
  '2026-12-24',
  '2026-12-24 10:00 +00:00',
  '12:30',
  '-',
  '- a',
  '-a',
  '? a',
  '?a',
  ':a',
  '&anchor a',
  '*alias',
  '!tag a',
  '|',
  '>-',
  '%a',
  '@a',
  '`a`',
  'a, b',
  'a]',
  'a}',
  'a\ttab',
  'trailing   ',
  'слово — с тире',
  '«#»',
  '«a» #',
  ' nbsp',
  '﻿bom',
  '👩‍👩‍👧 family',
  '',
];
const KEYS = ['title', 'related', 'waiting-on', 'x_1', 'true', 'a'];
const INDENTS = ['', '  ', '    ', ' '];

/** A repeatable sequence, so a red run names the same header again. */
function sequence(seed: number) {
  let state = seed;
  const next = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
  const pick = (from: readonly string[]) => from[next(from.length)] ?? '';
  return { next, pick };
}

function header({ next, pick }: ReturnType<typeof sequence>): string {
  const lines: string[] = [];
  for (let field = 0; field <= next(4); field += 1) {
    const key = pick(KEYS);
    const shape = next(8);
    if (shape < 4) lines.push(`${key}: ${pick(VALUES)}`);
    if (shape === 4)
      lines.push(`${key}: ${pick(VALUES)}`, `${pick(INDENTS)}${pick(VALUES)}`);
    if (shape < 5) continue;
    lines.push(`${key}:${next(6) === 0 ? ' ' : ''}`);
    const indent = pick(INDENTS);
    for (let item = 0; item <= next(3); item += 1) {
      const lead = next(12) === 0 ? pick(INDENTS) : indent;
      const gap = next(6) === 0 ? '   ' : ' ';
      if (shape === 5) lines.push(`${lead}-${gap}${pick(VALUES)}`);
      else {
        lines.push(`${lead}-${gap}ref: ${pick(VALUES)}`);
        const margin = next(12) === 0 ? pick(INDENTS) : `${lead} ${gap}`;
        lines.push(`${margin}${pick(['relation', 'ref', 'kind'])}: ${pick(VALUES)}`);
      }
      if (next(20) === 0) lines.push('');
    }
  }
  return lines.join('\n');
}

/** The path of every value that is written: a reader that forgets a place reports it as line 1. */
function pathsOf(value: unknown, path = ''): string[] {
  if (value === null || typeof value !== 'object') return value === null ? [] : [path];
  const inside = Object.entries(value).flatMap(([key, held]) =>
    pathsOf(held, path === '' ? key : `${path}.${key}`),
  );
  return path === '' ? inside : [path, ...inside];
}

test('whatever the plain reader accepts, YAML reads to the same values at the same places', () => {
  let accepted = 0;
  for (let seed = 1; seed <= 200_000; seed += 1) {
    const text = header(sequence(seed));
    const plain = readPlainHeader(text);
    if (plain === null) continue;
    accepted += 1;
    const { document, lines } = parseTaskHeader(text);
    const damage = [...document.errors, ...document.warnings].map(
      ({ message }) => message,
    );
    expect({ text, damage, values: plain.values }).toEqual({
      text,
      damage: [],
      values: document.toJS(),
    });
    expect({ text, paths: [...plain.places.keys()].sort() }).toEqual({
      text,
      paths: pathsOf(plain.values).sort(),
    });
    for (const [path, place] of plain.places) {
      const steps = path
        .split('.')
        .map((step) => (/^\d+$/.test(step) ? Number(step) : step));
      const node = document.getIn(steps, true);
      const at = lines.linePos(isNode(node) ? (node.range?.[0] ?? 0) : 0);
      const quoted = isScalar(node) && node.type?.startsWith('QUOTE') === true;
      expect({ text, path, ...place }).toEqual({
        text,
        path,
        line: at.line,
        column: at.col,
        quoted,
      });
    }
  }
  /* A reader that refuses everything would agree with YAML on nothing. */
  expect(accepted).toBeGreaterThan(10_000);
});

test('the header of an ordinary task is read without YAML', () => {
  const text = [
    'title: Example task',
    'order: 7',
    'participants:',
    '  - role: authored',
    '    model: ""',
    '    address: host-a:session',
    '    at: 2026-12-01 10:00 +00:00',
    'related:',
    '  - 2026-11-01-first.md',
    'voices: [abcd1234]',
  ].join('\n');
  expect(readPlainHeader(text)?.values).toEqual({
    title: 'Example task',
    order: 7,
    participants: [
      {
        role: 'authored',
        model: '',
        address: 'host-a:session',
        at: '2026-12-01 10:00 +00:00',
      },
    ],
    related: ['2026-11-01-first.md'],
    voices: ['abcd1234'],
  });
});
