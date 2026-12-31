import { describe, expect, test } from 'bun:test';
import {
  chartInstant,
  checkDocumentBlocks,
  exportDocumentBlockJsonSchemas,
  readDocumentBlock,
} from 'stitchdevkit/quality/document-blocks';

const said = {
  title: 'Queue',
  unit: 'min',
  source: { from: 'the log of the node', at: '2026-01-14 12:00 +00:00' },
};
const line = {
  kind: 'line',
  ...said,
  scale: 'time',
  x: ['2026-01-10', '2026-01-11', '2026-01-14'],
  series: [
    { name: 'waited', values: [4, 0, 2.5] },
    { name: 'ran', values: [9, 8, 7] },
  ],
};
const columns = { ...line, kind: 'columns', series: line.series.slice(0, 1) };
const bars = {
  kind: 'bars',
  ...said,
  rows: [
    { name: 'build', value: 40, note: 'cold' },
    { name: 'tests', value: 60 },
  ],
};
const parts = {
  kind: 'bars',
  ...said,
  parts: ['passed', 'failed'],
  rows: [{ name: 'Monday', values: [7, 0] }],
};
const mixed = {
  ...parts,
  rows: [...parts.rows, { name: 'Tuesday', value: 5 }, { name: 'Sunday', value: null }],
  absent: 'no record',
};

const read = (data: unknown) => readDocumentBlock('chart', JSON.stringify(data));

/** What the reader is told of a refused chart: the field and the reason. */
function refused(data: unknown): string {
  const verdict = read(data);
  return verdict.ok ? 'accepted' : verdict.reason;
}

const at = (...x: string[]) => ({
  ...columns,
  x,
  series: [{ name: 'waited', values: x.map(() => 1) }],
});

describe('a chart in a document', () => {
  test('is read in each of its kinds, and the usual look is said for the reader', () => {
    for (const chart of [line, columns])
      expect(read(chart)).toMatchObject({ ok: true, lang: 'chart', data: chart });
    for (const chart of [bars, parts, mixed])
      expect(read(chart)).toMatchObject({ ok: true, data: { ...chart, look: 'bars' } });
    expect(read({ ...bars, unit: '%', look: 'cells' })).toMatchObject({ ok: true });
    expect(read({ ...parts, look: 'cells' })).toMatchObject({ ok: true });
    expect(
      read({ ...line, scale: 'names', x: ['small', 'middle', 'large'] }),
    ).toMatchObject({ ok: true });
  });

  test('says what it is of and where it comes from, and has no field of its own making', () => {
    for (const field of ['title', 'unit', 'source'])
      expect(refused({ ...bars, [field]: undefined })).toContain(`${field} — `);
    expect(refused({ ...bars, color: 'red' })).toContain('"color"');
    expect(
      refused({ ...bars, rows: [{ ...bars.rows[0], tone: 'danger' }, bars.rows[1]] }),
    ).toMatch(/rows\.0 — .*"tone"/);
    expect(
      refused({ ...columns, series: [{ ...columns.series[0], axis: 'right' }] }),
    ).toMatch(/series\.0 — .*"axis"/);
    expect(refused({ ...bars, kind: 'pie' })).toContain('kind — ');
  });

  test('its source is what was read and when, not a line of words', () => {
    const { from, at: read } = said.source;
    for (const [source, reason] of [
      ['the log of the node, read at noon', 'source — '],
      [{ from }, 'source.at — '],
      [{ at: read }, 'source.from — '],
      [{ from, at: 'yesterday' }, 'source.at — not a time'],
      [{ from, at: read, by: 'hand' }, '"by"'],
    ] as const)
      expect(refused({ ...bars, source })).toContain(reason);
  });

  test('a gap has its word, and what was never measured is left out', () => {
    const gap = { ...columns, series: [{ name: 'waited', values: [4, null, 2] }] };
    expect(refused(gap)).toContain('absent — a value is null');
    expect(read({ ...gap, absent: 'no record' })).toMatchObject({ ok: true });
    const none = { ...columns, series: [{ name: 'waited', values: [null, null, null] }] };
    expect(refused({ ...none, absent: 'no record' })).toContain(
      'series.0.values — nothing was measured here',
    );
    const rows = [{ name: 'build', value: null }, bars.rows[1]];
    expect(refused({ ...bars, rows })).toContain('absent — a value is null');
    expect(
      refused({ ...parts, rows: [{ name: 'Monday', values: [7, null] }] }),
    ).toContain('rows.0.values.1 — ');
  });

  test('has a value for every point and every part, within its limits', () => {
    expect(
      refused({ ...columns, series: [{ name: 'waited', values: [4, 2] }] }),
    ).toContain('series.0.values — 2 values for 3 points of x');
    expect(
      refused({ ...parts, rows: [{ name: 'Monday', values: [7, 0, 1] }] }),
    ).toContain('rows.0.values — 3 values for 2 parts');
    expect(refused({ ...parts, rows: [{ name: 'Monday', values: [0, 0] }] })).toContain(
      'rows.0.values — the whole is zero',
    );
    expect(refused({ ...columns, series: line.series })).toContain('series — ');
    expect(
      refused({ ...bars, rows: [{ name: 'build', value: -1 }, bars.rows[1]] }),
    ).toContain('rows.0.value — ');
    expect(refused(at(...Array.from({ length: 61 }, (_, day) => String(day))))).toContain(
      'x — ',
    );
  });

  test('stands by its time: real, in order and written in one form', () => {
    expect(read(at('2026-01-10 09:00 +04:00', '2026-01-10 06:00 +00:00'))).toMatchObject({
      ok: true,
    });
    expect(read(at('2026-01-10 01:00 -03:00', '2026-01-10 09:00 +00:00'))).toMatchObject({
      ok: true,
    });
    for (const [x, reason] of [
      [['2026-02-28', '2026-02-30'], 'x.1 — "2026-02-30" is not a time'],
      [['yesterday', '2026-02-28'], 'x.0 — "yesterday" is not a time'],
      [['2026-01-10', '2026-01-10 09:00'], 'x.1 — all times of a chart'],
      [['2026-01-10 09:00', '2026-01-10 10:00:00'], 'x.1 — all times of a chart'],
      [['2026-01-11', '2026-01-10'], 'x.1 — "2026-01-10" does not come after'],
      [['2026-01-10', '2026-01-10'], 'x.1 — "2026-01-10" does not come after'],
      /* An hour later on the clock, two hours earlier in truth. */
      [['2026-01-10 09:00 +00:00', '2026-01-10 10:00 +03:00'], 'x.1 — "2026-01-10 10:00'],
    ] as const)
      expect(refused(at(...x))).toContain(reason);
  });

  test('a time is one instant for the check and for the program that draws', () => {
    expect(chartInstant('2026-01-10')).toBe(Date.UTC(2026, 0, 10));
    expect(chartInstant('2026-01-10 09:00')).toBe(Date.UTC(2026, 0, 10, 9));
    expect(chartInstant('2026-01-10 09:00:30 +04:00')).toBe(
      Date.UTC(2026, 0, 10, 5, 0, 30),
    );
    for (const time of [
      '2026-02-30',
      '2026-13-01',
      '2026-01-10 24:00',
      '2026-01-10 09:61',
      '',
    ])
      expect(chartInstant(time), time).toBeNull();
  });

  test('names nothing twice', () => {
    const twice = (name: string) => `"${name}" is named twice`;
    expect(refused({ ...line, scale: 'names', x: ['a', 'b', 'a'] })).toContain(
      `x.2 — ${twice('a')}`,
    );
    expect(refused({ ...line, series: [line.series[0], line.series[0]] })).toContain(
      `series.1 — ${twice('waited')}`,
    );
    expect(refused({ ...bars, rows: [bars.rows[0], bars.rows[0]] })).toContain(
      `rows.1 — ${twice('build')}`,
    );
    expect(refused({ ...parts, parts: ['passed', 'passed'] })).toContain(
      `parts.1 — ${twice('passed')}`,
    );
  });

  test('a row has one number or its parts, and says so once', () => {
    const [monday] = parts.rows;
    const tuesday = { name: 'Tuesday', value: 5 };
    for (const [chart, reason] of [
      [
        { rows: [{ ...monday, value: 7 }, tuesday] },
        'rows.0 — has both value and values',
      ],
      [{ rows: [monday, { name: 'Tuesday' }] }, 'rows.1 — has no number'],
      [{ parts: undefined }, 'parts — a row has values'],
      [{ rows: bars.rows }, 'parts — no row has values'],
      [{ rows: [{ ...monday, values: [7, 0, 1] }, tuesday] }, 'rows.0.values — 3 values'],
      [{ rows: [monday, { name: 'Tuesday', value: null }] }, 'absent — a value is null'],
      [{ rows: [monday, { name: 'Monday', value: 5 }] }, 'rows.1 — "Monday" is named'],
      [
        { rows: [monday, tuesday], look: 'cells' },
        'look — cells need value in every row',
      ],
    ] as const)
      expect(refused({ ...parts, ...chart })).toContain(reason);
    expect(refused({ ...bars, rows: bars.rows.slice(0, 1) })).toContain(
      'rows — one number is not compared',
    );
    const lost = [monday, { name: 'Sunday', value: null }];
    expect(read({ ...parts, rows: lost, absent: 'no record' })).toMatchObject({
      ok: true,
    });
  });

  test('the kind parts of an earlier version is shown, and is not written again', () => {
    const earlier = { ...parts, kind: 'parts', look: 'cells' };
    expect(read(earlier)).toEqual(read({ ...parts, look: 'cells' }));
    expect(read(earlier)).toMatchObject({ ok: true, data: { kind: 'bars' } });
    expect(refused({ ...earlier, rows: [{ name: 'Monday', values: [0, 0] }] })).toContain(
      'rows.0.values — the whole is zero',
    );
    const document = `# Day\n\n\`\`\`chart\n${JSON.stringify(earlier)}\n\`\`\`\n`;
    expect(checkDocumentBlocks(document)).toEqual([
      {
        line: 3,
        lang: 'chart',
        message: expect.stringContaining(
          'kind — parts is written as bars now: "kind": "bars", with the same parts and rows',
        ),
      },
    ]);
    expect(refused({ ...bars, kind: 'pie' })).toContain(
      'kind — is one of line, columns or bars',
    );
    expect(refused({ ...bars, kind: undefined })).toContain('kind — is one of');
  });

  test('cells of bars are a share of a hundred', () => {
    const reason = 'look — cells show a share of a hundred';
    expect(refused({ ...bars, look: 'cells' })).toContain(reason);
    const over = [{ name: 'build', value: 101 }, bars.rows[1]];
    expect(refused({ ...bars, unit: '%', look: 'cells', rows: over })).toContain(reason);
  });

  test('is checked in a document by its line, and has a JSON Schema', () => {
    const fence = (data: unknown) =>
      `# Day\n\n\`\`\`chart\n${JSON.stringify(data)}\n\`\`\`\n`;
    expect(checkDocumentBlocks(fence(bars))).toEqual([]);
    expect(checkDocumentBlocks(fence({ ...bars, unit: undefined }))).toEqual([
      { line: 3, lang: 'chart', message: expect.stringContaining('unit — ') },
    ]);
    const { chart } = exportDocumentBlockJsonSchemas();
    expect(JSON.stringify(chart)).toContain('"const":"columns"');
  });
});

describe('a chart in a tile of metrics', () => {
  const source: unknown = said.source;
  const tile = (chart: unknown, from = source) =>
    readDocumentBlock(
      'metrics',
      JSON.stringify({ items: [{ label: 'Failures', value: '0', chart }], source: from }),
    );

  test('needs the source of its numbers, and a tile without a chart does not', () => {
    const chart = { kind: 'line', values: [1, 2] };
    const bare = (data: unknown) => readDocumentBlock('metrics', JSON.stringify(data));
    const item = { label: 'Failures', value: '0' };
    expect(bare({ items: [item] })).toMatchObject({ ok: true });
    expect(bare({ items: [item], source: said.source })).toMatchObject({ ok: true });
    expect(bare({ items: [item, { ...item, chart }] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('source — a tile has a chart'),
    });
    expect(tile(chart, 'the log')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('source — '),
    });
  });

  test('is optional, and a run of zeros is a measured run', () => {
    expect(tile(undefined)).toMatchObject({ ok: true });
    for (const chart of [
      { kind: 'line', values: [0, 0, 0] },
      { kind: 'columns', values: [3, null, 4], mark: 0 },
      { kind: 'bars', values: [3, 4] },
      { kind: 'parts', values: [3, 0] },
    ])
      expect(tile(chart)).toMatchObject({ ok: true, data: { items: [{ chart }] } });
  });

  test('is refused by its field and reason', () => {
    for (const [chart, reason] of [
      [
        { kind: 'bars', values: [1, 2, 3, 4, 5, 6, 7] },
        'values — bars in a tile has at most 6',
      ],
      [{ kind: 'line', values: [null, null] }, 'values — nothing was measured'],
      [{ kind: 'parts', values: [1, null] }, 'values — a whole has no part'],
      [{ kind: 'parts', values: [0, 0] }, 'values — the whole is zero'],
      [{ kind: 'parts', values: [1, 2], mark: 0 }, 'mark — parts have no marked value'],
      [{ kind: 'line', values: [1, null], mark: 1 }, 'mark — there is no value there'],
      [{ kind: 'line', values: [1, 2], mark: 2 }, 'mark — there is no value there'],
      [{ kind: 'line', values: [1, 2], unit: '%' }, '"unit"'],
    ] as const) {
      const verdict = tile(chart);
      expect(verdict.ok ? 'accepted' : verdict.reason).toContain(reason);
      expect(verdict.ok ? '' : verdict.reason).toContain('items.0.chart');
    }
  });
});
