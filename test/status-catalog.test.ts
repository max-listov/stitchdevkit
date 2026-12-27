import { expect, test } from 'bun:test';
import path from 'node:path';
import { writeFileExactMode } from '../packages/sdk/src/exact-mode-file.ts';
import { readCatalogs } from '../scripts/status-catalog.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('catalog smoke requires a valid snapshot, not a successful wrapper or version', async () => {
  const nodes = [{ label: 'owner' }, { label: 'secondary' }];
  const out = JSON.stringify({
    schema: 'host-apps-snapshot/v2',
    catalogRevision: 42,
    revisionSha256: 'a'.repeat(64),
    capturedAt: new Date().toISOString(),
    outcome: 'ok',
    rows: [],
    errors: [],
  });
  expect(
    (
      await readCatalogs(async (argv) => {
        const command = argv.at(-1) ?? '';
        expect(command).toContain('timeout 8');
        expect(command).toContain('systemctl show stitchdevkit-node-read.service');
        expect(command).toContain('readlink /proc/');
        expect(command).toContain('/usr/local/bin/apps list --json');
        return { code: 0, out };
      }, nodes)
    ).state,
  ).toBe('ok');
  /* Nodes of recent releases print `v3` or `v4`; both are read the same way. */
  const v3 = JSON.stringify({ ...JSON.parse(out), schema: 'host-apps-snapshot/v3' });
  expect((await readCatalogs(async () => ({ code: 0, out: v3 }), nodes)).state).toBe(
    'ok',
  );
  const v4 = JSON.stringify({ ...JSON.parse(out), schema: 'host-apps-snapshot/v4' });
  expect((await readCatalogs(async () => ({ code: 0, out: v4 }), nodes)).state).toBe(
    'ok',
  );
  expect((await readCatalogs(async () => ({ code: 0, out: '{}' }), nodes)).state).toBe(
    'bad',
  );
  expect((await readCatalogs(async () => ({ code: 1, out }), nodes)).state).toBe('bad');
  expect((await readCatalogs(async () => ({ code: 255, out: '' }), nodes)).state).toBe(
    'unknown',
  );
  expect((await readCatalogs(async () => ({ code: 0, out }), [])).state).toBe('unknown');
});

test('the actual shell predicate rejects a stopped, stale or vanished reader before the CLI can fall back', async () => {
  const root = await tempRoot('catalog-status-');
  await writeFileExactMode(
    path.join(root, 'systemctl'),
    '#!/bin/sh\nprintf "%s\\n" "$FIXTURE_PID"\n',
    { mode: 0o755 },
  );
  await writeFileExactMode(
    path.join(root, 'readlink'),
    '#!/bin/sh\ncase "$1" in /proc/*) test -n "$FIXTURE_EXE" || exit 1; printf "%s\\n" "$FIXTURE_EXE";; *) printf "%s\\n" /version/new/stitchdevkit-node;; esac\n',
    { mode: 0o755 },
  );
  await writeFileExactMode(
    path.join(root, 'fixture-apps'),
    '#!/bin/sh\nprintf "catalog read\\n"\n',
    { mode: 0o755 },
  );
  let question = '';
  await readCatalogs(
    async (argv) => {
      question = (argv.at(-1) ?? '').replace('/usr/local/bin/apps', 'fixture-apps');
      return { code: 1, out: '' };
    },
    [{ label: 'fixture' }],
  );
  for (const [pid, executable, allowed] of [
    ['42', '/version/new/stitchdevkit-node', true],
    ['0', '/version/new/stitchdevkit-node', false],
    ['42', '/version/old/stitchdevkit-node', false],
    ['42', '', false],
  ] satisfies Array<[string, string, boolean]>) {
    const { exitCode: code, stdout: out } = await runProcess(
      ['sh', '-c', question],
      process.cwd(),
      {
        environment: {
          PATH: `${root}:/usr/bin:/bin`,
          FIXTURE_PID: pid,
          FIXTURE_EXE: executable,
        },
        exact: true,
      },
    );
    expect(code === 0).toBe(allowed);
    expect(out).toBe(allowed ? 'catalog read\n' : '');
  }
});
