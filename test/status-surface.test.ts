import { expect, test } from 'bun:test';
import {
  interpretNodeAnswer,
  interpretSurface,
  readSurfaces,
} from '../scripts/status-surface.ts';

/*
 * The surface line answers «what does this node run», against what DevKit published. A node a
 * version behind is the fault this line exists for; a link that resolves to nothing is the same
 * fault wearing a version number.
 */
test('nodes at the published version read green, grouped by version', () => {
  expect(
    interpretSurface({
      subject: 'apps',
      readings: [
        { label: 'publisher', installed: '1.2.3', expected: '1.2.3', present: true },
        { label: 'remote', installed: '1.2.3', expected: '1.2.3', present: true },
      ],
    }),
  ).toEqual({ subject: 'apps', state: 'ok', detail: '1.2.3 on publisher, remote' });
});

test('a node behind the published version, without a surface, or with a dangling link is bad', () => {
  expect(
    interpretSurface({
      subject: 'apps',
      readings: [
        { label: 'publisher', installed: '1.2.2', expected: '1.2.3', present: true },
      ],
    }),
  ).toEqual({ subject: 'apps', state: 'bad', detail: 'publisher 1.2.2, expected 1.2.3' });
  expect(
    interpretSurface({
      subject: 'apps',
      readings: [{ label: 'publisher', installed: null, expected: '1.2.3' }],
    }),
  ).toEqual({
    subject: 'apps',
    state: 'bad',
    detail: 'publisher has none, expected 1.2.3',
  });
  expect(
    interpretSurface({
      subject: 'apps',
      readings: [
        { label: 'publisher', installed: '1.2.3', expected: '1.2.3', present: false },
      ],
    }),
  ).toEqual({
    subject: 'apps',
    state: 'bad',
    detail: 'publisher resolves to 1.2.3, and nothing is there',
  });
});

test('a node that could not be asked is unknown, a fault outranks it, and no node is unknown', () => {
  const silent = {
    label: 'remote',
    installed: null,
    expected: null,
    unreadable: 'node did not answer',
  };
  expect(interpretSurface({ subject: 'apps', readings: [silent] })).toEqual({
    subject: 'apps',
    state: 'unknown',
    detail: 'remote: node did not answer',
  });
  expect(
    interpretSurface({
      subject: 'apps',
      readings: [
        { label: 'publisher', installed: '1.2.2', expected: '1.2.3', present: true },
        silent,
      ],
    }),
  ).toEqual({
    subject: 'apps',
    state: 'bad',
    detail: 'publisher 1.2.2, expected 1.2.3; remote: node did not answer',
  });
  expect(interpretSurface({ subject: 'apps', readings: [] })).toEqual({
    subject: 'apps',
    state: 'unknown',
    detail: 'no node to ask',
  });
});

test('one answer carries the link, whether it lands, and that the node answered at all', () => {
  expect(
    interpretNodeAnswer(
      [
        'apps=/usr/local/lib/stitchdevkit/apps/1.2.3',
        'appsPresent=/usr/local/lib/stitchdevkit/apps/1.2.3',
        'answered=yes',
      ].join('\n'),
    ),
  ).toEqual({ apps: '1.2.3', appsPresent: true, answered: true });
  expect(
    interpretNodeAnswer(['apps=', 'appsPresent=', 'answered=yes'].join('\n')),
  ).toEqual({ apps: null, appsPresent: false, answered: true });
  expect(interpretNodeAnswer('')).toEqual({
    apps: null,
    appsPresent: false,
    answered: false,
  });
});

test('the reader asks the publisher locally with privileged sh', async () => {
  const calls: Array<{ argv: string[]; privileged?: boolean }> = [];
  const lines = await readSurfaces(
    async (argv, options) => {
      calls.push({
        argv: [...argv],
        ...(options ? { privileged: options.privileged } : {}),
      });
      return {
        code: 0,
        out: [
          'apps=/usr/local/lib/stitchdevkit/apps/1.2.3',
          'appsPresent=/usr/local/lib/stitchdevkit/apps/1.2.3',
          'answered=yes',
        ].join('\n'),
      };
    },
    { published: '1.2.3', nodes: [{ label: 'publisher' }] },
  );
  expect(lines).toEqual([{ subject: 'apps', state: 'ok', detail: '1.2.3 on publisher' }]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.argv.slice(0, 2)).toEqual(['sh', '-c']);
  expect(calls[0]?.privileged).toBe(true);
});

test('a node that fails, or prints nothing, is unknown and never a missing surface', async () => {
  for (const reply of [
    { code: 255, out: '' },
    { code: 0, out: '' },
  ]) {
    const lines = await readSurfaces(async () => reply, {
      published: '1.2.3',
      nodes: [{ label: 'remote' }],
    });
    expect(lines).toEqual([
      { subject: 'apps', state: 'unknown', detail: 'remote: node did not answer' },
    ]);
  }
});

test('no published version means no hop is taken and nothing reads green', async () => {
  let asked = 0;
  const lines = await readSurfaces(
    async () => {
      asked += 1;
      return { code: 0, out: '' };
    },
    { published: null, nodes: [{ label: 'publisher' }] },
  );
  expect(asked).toBe(0);
  expect(lines).toEqual([
    { subject: 'apps', state: 'unknown', detail: 'published version unreadable' },
  ]);
});
