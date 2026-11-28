import { expect, test } from 'bun:test';
import {
  interpretNodeAnswer,
  interpretSurface,
  readSurfaces,
  type SurfaceReading,
} from '../scripts/status-surface.ts';

const serving = (label: string, installed: string): SurfaceReading => ({
  label,
  installed,
  expected: '1.2.3',
  present: true,
});

test('a surface every node serves at the published version is one short line', () => {
  const line = interpretSurface({
    subject: 'apps',
    readings: [serving('publisher', '1.2.3'), serving('remote', '1.2.3')],
  });
  expect(line.state).toBe('ok');
  expect(line.detail).toBe('1.2.3 on publisher, remote');
});

test('a node behind the published version is named, and so is what it owes', () => {
  const line = interpretSurface({
    subject: 'apps',
    readings: [serving('publisher', '1.2.3'), serving('remote', '1.2.2')],
  });
  expect(line.state).toBe('bad');
  expect(line.detail).toBe('remote 1.2.2, expected 1.2.3');
});

test('a surface that is simply not there is a fault, never an absence of news', () => {
  const line = interpretSurface({
    subject: 'apps',
    readings: [{ label: 'remote', installed: null, expected: '1.2.3' }],
  });
  expect(line.state).toBe('bad');
  expect(line.detail).toBe('remote has none, expected 1.2.3');
});

test('owner commands on a node with no owner profile are a fault of the other kind', () => {
  const line = interpretSurface({
    subject: 'readers',
    readings: [
      { label: 'publisher', installed: '1.2.3', expected: '1.2.3' },
      { label: 'remote', installed: '0.18.11', expected: null },
    ],
  });
  expect(line.state).toBe('bad');
  expect(line.detail).toBe(
    'remote carries 0.18.11 it cannot serve: no owner profile on that node',
  );
});

test('two nodes owing different things do not share one trailing expectation', () => {
  const line = interpretSurface({
    subject: 'readers',
    readings: [
      { label: 'publisher', installed: '1.2.2', expected: '1.2.3' },
      { label: 'remote', installed: '0.18.11', expected: null },
    ],
  });
  expect(line.detail).toBe(
    'publisher 1.2.2, expected 1.2.3; remote carries 0.18.11 it cannot serve: no owner profile on that node',
  );
});

test('absence is reported as absence when absence is what the node owes', () => {
  const line = interpretSurface({
    subject: 'readers',
    readings: [
      { label: 'publisher', installed: '1.2.3', expected: '1.2.3' },
      { label: 'remote', installed: null, expected: null },
    ],
  });
  expect(line.state).toBe('ok');
  expect(line.detail).toBe('1.2.3 on publisher; none on remote');
});

test('a set whose own manifest disagrees with the link it is reached through is bad', () => {
  const line = interpretSurface({
    subject: 'readers',
    readings: [
      { label: 'publisher', installed: '1.2.3', expected: '1.2.3', claimed: '1.2.2' },
    ],
  });
  expect(line.state).toBe('bad');
  expect(line.detail).toBe(
    'publisher resolves to 1.2.3 and the set there calls itself 1.2.2',
  );
});

test('a node that could not be asked is unknown, and a fault outranks it', () => {
  const unreadable: SurfaceReading = {
    label: 'remote',
    installed: null,
    expected: null,
    unreadable: 'node did not answer',
  };
  const quiet = interpretSurface({
    subject: 'apps',
    readings: [serving('publisher', '1.2.3'), unreadable],
  });
  expect(quiet.state).toBe('unknown');
  expect(quiet.detail).toBe('remote: node did not answer');
  const loud = interpretSurface({
    subject: 'apps',
    readings: [serving('publisher', '1.2.2'), unreadable],
  });
  expect(loud.state).toBe('bad');
  expect(loud.detail).toContain('remote: node did not answer');
});

test('a node ahead of the published version is a fault too, not a bonus', () => {
  const line = interpretSurface({
    subject: 'apps',
    readings: [serving('publisher', '1.2.3'), serving('remote', '1.3.0')],
  });
  expect(line.state).toBe('bad');
  expect(line.detail).toBe('remote 1.3.0, expected 1.2.3');
});

test('a link that names a generation nobody kept is never green', () => {
  const line = interpretSurface({
    subject: 'apps',
    readings: [
      { label: 'remote', installed: '1.2.3', expected: '1.2.3', present: false },
    ],
  });
  expect(line.state).toBe('bad');
  expect(line.detail).toBe('remote resolves to 1.2.3, and nothing is there');
});

test('a dangling link is read as dangling rather than as the version it names', () => {
  const answer = interpretNodeAnswer(
    [
      'apps=/usr/local/lib/stitchdevkit/apps/1.2.3',
      'appsPresent=',
      'readers=',
      'readersPresent=',
      'claim=',
      'owner=no',
    ].join('\n'),
  );
  expect(answer.apps).toBe('1.2.3');
  expect(answer.appsPresent).toBe(false);
});

test('no node to ask is not a green surface', () => {
  expect(interpretSurface({ subject: 'apps', readings: [] })).toEqual({
    subject: 'apps',
    state: 'unknown',
    detail: 'no node to ask',
  });
});

test('one answer carries six facts, and an unreadable manifest claims nothing', () => {
  expect(
    interpretNodeAnswer(
      [
        'apps=/usr/local/lib/stitchdevkit/apps/1.2.3',
        'appsPresent=/usr/local/lib/stitchdevkit/apps/1.2.3',
        'readers=/usr/local/lib/stitchdevkit/release-observation/1.2.3',
        'readersPresent=/usr/local/lib/stitchdevkit/release-observation/1.2.3',
        'claim={"schema":"release-owner-command-set/v1","version":"1.2.3"}',
        'owner=yes',
      ].join('\n'),
    ),
  ).toEqual({
    apps: '1.2.3',
    appsPresent: true,
    readers: '1.2.3',
    readersPresent: true,
    claim: '1.2.3',
    owner: true,
  });
  expect(
    interpretNodeAnswer(['apps=', 'readers=', 'claim=not json', 'owner=no'].join('\n')),
  ).toEqual({
    apps: null,
    appsPresent: false,
    readers: null,
    readersPresent: false,
    claim: null,
    owner: false,
  });
  expect(interpretNodeAnswer('')).toEqual({
    apps: null,
    appsPresent: false,
    readers: null,
    readersPresent: false,
    claim: null,
    owner: null,
  });
});

test('the reader asks the publisher without a hop and every replica with one', async () => {
  const calls: string[][] = [];
  const lines = await readSurfaces(
    async (argv) => {
      calls.push([...argv]);
      const owner = argv[0] === 'sh' ? 'yes' : 'no';
      return {
        code: 0,
        out: [
          'apps=/usr/local/lib/stitchdevkit/apps/1.2.3',
          'appsPresent=/usr/local/lib/stitchdevkit/apps/1.2.3',
          owner === 'yes'
            ? 'readers=/usr/local/lib/stitchdevkit/release-observation/1.2.3'
            : 'readers=',
          owner === 'yes'
            ? 'readersPresent=/usr/local/lib/stitchdevkit/release-observation/1.2.3'
            : 'readersPresent=',
          owner === 'yes' ? 'claim={"version":"1.2.3"}' : 'claim=',
          `owner=${owner}`,
        ].join('\n'),
      };
    },
    {
      published: '1.2.3',
      nodes: [{ label: 'publisher' }, { label: 'remote', host: 'h' }],
    },
  );
  expect(lines.map((line) => line.state)).toEqual(['ok', 'ok']);
  expect(calls[0]?.[0]).toBe('sh');
  expect(calls[1]?.slice(0, 2)).toEqual(['ssh', '-o']);
  expect(calls[1]?.at(-2)).toBe('h');
});

test('a node that answers with a failure code is unknown in both rows', async () => {
  const lines = await readSurfaces(async () => ({ code: 255, out: '' }), {
    published: '1.2.3',
    nodes: [{ label: 'remote', host: 'h' }],
  });
  expect(lines.map((line) => line.state)).toEqual(['unknown', 'unknown']);
  expect(lines[0]?.detail).toBe('remote: node did not answer');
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
  expect(lines.map((line) => line.state)).toEqual(['unknown', 'unknown']);
  expect(lines[0]?.detail).toBe('published version unreadable');
});
