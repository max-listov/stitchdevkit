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

test('a lagging node with an active update timer reports self-update time instead of a fault', () => {
  const now = new Date('2026-12-03T13:26:10.000Z');
  const nextRunAt = '2026-12-03T13:30:00.000Z';
  const result = interpretSurface({
    subject: 'apps',
    readings: [
      { label: 'publisher', installed: '0.300.0', expected: '0.300.0', present: true },
      {
        label: 'workstation',
        installed: '0.299.0',
        expected: '0.300.0',
        present: true,
        automaticUpdates: {
          manager: 'launchd',
          status: 'scheduled',
          intervalSeconds: 900,
          nextRunAt,
        },
        hold: null,
        sourceConfigured: true,
        now,
      },
    ],
  });
  expect(result.state).toBe('unknown');
  expect(result.detail).toBe(
    `workstation 0.299.0 → 0.300.0: will update itself at ${nextRunAt}`,
  );
  expect(result.detail).not.toContain('cannot');

  /* Negative control: a held node or one whose timer is inactive stays bad. */
  const inactive = interpretSurface({
    subject: 'apps',
    readings: [
      {
        label: 'workstation',
        installed: '0.299.0',
        expected: '0.300.0',
        present: true,
        automaticUpdates: {
          manager: 'launchd',
          status: 'inactive',
          intervalSeconds: 900,
          nextRunAt: null,
        },
        hold: null,
        sourceConfigured: true,
        now,
      },
    ],
  });
  expect(inactive.state).toBe('bad');
  expect(inactive.detail).toBe('workstation 0.299.0, expected 0.300.0');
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
  expect(calls[0]?.argv[2]).toContain('status --json');
  expect(calls[0]?.privileged).toBe(true);
});

test('readSurfaces populates scheduler, hold, source and lastCheckedAt from devkit status --json', async () => {
  const nextRunAt = '2026-12-04T15:30:00.000Z';
  const now = new Date('2026-12-04T15:20:00.000Z');
  const statusLine = (payload: unknown) => `statusJson=${JSON.stringify(payload)}`;

  /* Scheduled lagging node with configured source and no hold -> unknown + will update itself at <time>. */
  const scheduledLines = await readSurfaces(
    async () => ({
      code: 0,
      out: [
        'apps=/usr/local/lib/stitchdevkit/apps/0.300.0',
        'appsPresent=/usr/local/lib/stitchdevkit/apps/0.300.0',
        statusLine({
          schema: 'node-update-status/v1',
          automaticUpdates: {
            manager: 'systemd',
            unit: '/etc/systemd/system/stitchdevkit-apps-update.timer',
            status: 'scheduled',
            intervalSeconds: 900,
            nextRunAt,
            detail: 'The systemd timer is enabled and active.',
          },
          hold: null,
          source: { kind: 'github-releases', repository: 'example/devkit' },
          lastUpdate: { checkedAt: '2026-12-04T15:15:00.000Z' },
        }),
        'answered=yes',
      ].join('\n'),
    }),
    { published: '0.301.0', nodes: [{ label: 'publisher' }], now },
  );
  expect(scheduledLines).toEqual([
    {
      subject: 'apps',
      state: 'unknown',
      detail: `publisher 0.300.0 → 0.301.0: will update itself at ${nextRunAt}`,
    },
  ]);

  /* Earlier node omitting nextRunAt still projects systemd cadence from lastUpdate.checkedAt. */
  const legacyLines = await readSurfaces(
    async () => ({
      code: 0,
      out: [
        'apps=/usr/local/lib/stitchdevkit/apps/0.300.0',
        'appsPresent=/usr/local/lib/stitchdevkit/apps/0.300.0',
        statusLine({
          schema: 'node-update-status/v1',
          automaticUpdates: {
            manager: 'systemd',
            unit: '/etc/systemd/system/stitchdevkit-apps-update.timer',
            status: 'scheduled',
            intervalSeconds: 900,
            detail: 'The systemd timer is enabled and active.',
          },
          hold: null,
          source: { kind: 'github-releases', repository: 'example/devkit' },
          lastUpdate: { checkedAt: '2026-12-04T15:14:00.000Z' },
        }),
        'answered=yes',
      ].join('\n'),
    }),
    { published: '0.301.0', nodes: [{ label: 'publisher' }], now },
  );
  expect(legacyLines).toEqual([
    {
      subject: 'apps',
      state: 'unknown',
      detail:
        'publisher 0.300.0 → 0.301.0: will update itself at 2026-12-04T15:29:00.000Z',
    },
  ]);

  /* Negative controls: held node, inactive scheduler, missing source, or unparseable statusJson fall back to bad. */
  const badStatusCases: readonly string[] = [
    statusLine({
      schema: 'node-update-status/v1',
      automaticUpdates: {
        manager: 'systemd',
        status: 'scheduled',
        intervalSeconds: 900,
        nextRunAt,
      },
      hold: { reason: 'inspecting' },
      source: { kind: 'github-releases', repository: 'example/devkit' },
      lastUpdate: null,
    }),
    statusLine({
      schema: 'node-update-status/v1',
      automaticUpdates: {
        manager: 'systemd',
        status: 'inactive',
        intervalSeconds: 900,
        nextRunAt: null,
      },
      hold: null,
      source: { kind: 'github-releases', repository: 'example/devkit' },
      lastUpdate: null,
    }),
    statusLine({
      schema: 'node-update-status/v1',
      automaticUpdates: {
        manager: 'systemd',
        status: 'scheduled',
        intervalSeconds: 900,
        nextRunAt,
      },
      hold: null,
      source: null,
      lastUpdate: null,
    }),
    'statusJson={broken json',
    statusLine({ schema: 'wrong-schema/v0' }),
  ];
  for (const statusJsonLine of badStatusCases) {
    const lines = await readSurfaces(
      async () => ({
        code: 0,
        out: [
          'apps=/usr/local/lib/stitchdevkit/apps/0.300.0',
          'appsPresent=/usr/local/lib/stitchdevkit/apps/0.300.0',
          statusJsonLine,
          'answered=yes',
        ].join('\n'),
      }),
      { published: '0.301.0', nodes: [{ label: 'publisher' }], now },
    );
    expect(lines).toEqual([
      { subject: 'apps', state: 'bad', detail: 'publisher 0.300.0, expected 0.301.0' },
    ]);
  }

  /* Unparseable statusJson on an already-current node never fails the surface read. */
  const currentWithBadJson = await readSurfaces(
    async () => ({
      code: 0,
      out: [
        'apps=/usr/local/lib/stitchdevkit/apps/0.301.0',
        'appsPresent=/usr/local/lib/stitchdevkit/apps/0.301.0',
        'statusJson={not valid json',
        'answered=yes',
      ].join('\n'),
    }),
    { published: '0.301.0', nodes: [{ label: 'publisher' }], now },
  );
  expect(currentWithBadJson).toEqual([
    { subject: 'apps', state: 'ok', detail: '0.301.0 on publisher' },
  ]);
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
