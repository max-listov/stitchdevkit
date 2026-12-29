import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { NodeCliUsageError } from '../src/node/release/cli-arguments.ts';
import { runReleaseHistoryCli } from '../src/release-history/cli.ts';
import {
  NodeReleaseHistoryPageSchema,
  type TransferredRelease,
} from '../src/release-history/contract.ts';

const tempRoot = temporaryRoots();

const RELEASE: TransferredRelease = {
  id: '0b79d089-178c-46dd-b310-a8241ac19bed',
  kind: 'deployment',
  identity: {
    schemaVersion: 1,
    projectId: 'shop',
    deploymentId: 'shop-web',
    environment: 'production',
  },
  version: '1.4.0',
  tag: null,
  sha: '8'.repeat(40),
  previousSha: null,
  command: 'deploy',
  attemptNumber: 1,
  outcome: 'failed',
  stage: 'verify',
  reason: 'the page answered 502\nand kept answering it',
  actor: { kind: 'human', name: 'Release Owner' },
  startedAt: '2026-08-22T09:00:00.000Z',
  updatedAt: '2026-08-22T09:03:00.000Z',
  finishedAt: '2026-08-22T09:03:00.000Z',
  durationMs: 180_000,
  stages: [{ name: 'verify', state: 'failed', durationMs: 60_000 }],
  availability: { status: 'measured', interruptionMs: 4_000 },
  timing: {
    scope: 'full-pipeline',
    gateMs: 90_000,
    buildMs: null,
    publishMs: null,
    deployMs: 60_000,
    totalMs: 180_000,
  },
  migrations: { status: 'applied', count: 1, names: ['20260822_orders'], reason: null },
  recovery: { state: 'manual-required', reasons: ['rollback-incomplete'] },
  commitSubject: 'feat: open orders faster',
  purpose: null,
  contents: [{ unit: 'web', version: '1.4.0', summary: 'Faster orders', notes: '- one' }],
  workItems: [],
  nodeId: 'node-1',
};

test('devkit release-history lists, shows and takes releases in', async () => {
  const root = await tempRoot('release-history-cli-');
  const place = { root: path.join(root, 'history'), ownNames: ['node-1'] };
  const ask = async (...args: string[]) => {
    const lines: string[] = [];
    const code = await runReleaseHistoryCli({
      args,
      place,
      write: (line) => lines.push(line),
    });
    return { code, text: lines.join('\n') };
  };
  expect(await ask()).toMatchObject({
    code: 0,
    text: expect.stringContaining('keeps no history of its releases yet'),
  });

  const file = path.join(root, 'releases.ndjson');
  await writeFile(file, `${JSON.stringify(RELEASE)}\n`);
  expect(await ask('accept', file, '--from', 'the old keeper', '--dry-run')).toEqual({
    code: 0,
    text: 'would take in 1 release(s) from the old keeper: 1 new, 0 changed, 0 known already',
  });
  await ask('accept', file, '--from', 'the old keeper');

  const list = await ask('--project', 'shop', '--outcome', 'failed,rejected');
  expect(list.text).toContain('1 release(s), the oldest of 2026-08-22 09:00Z');
  expect(list.text).toContain('failed at verify');
  expect(list.text).toContain('the page answered 502');
  expect(list.text).not.toContain('and kept answering it');
  const page = await ask('list', '--until', '2026-08-22', '--json');
  expect(NodeReleaseHistoryPageSchema.parse(JSON.parse(page.text)).total).toBe(0);

  const everything = await ask('--after', 'start');
  expect(everything.text).toContain('failed at verify');
  const mark = /--after (rhm1_\S+)/.exec(everything.text)?.[1] ?? '';
  expect((await ask('--after', mark)).text).toContain('0 release(s)');

  const shown = await ask('show', RELEASE.id);
  expect(shown.code).toBe(0);
  for (const said of [
    'and kept answering it',
    '✗ verify',
    'web 1.4.0: Faster orders',
    'the old keeper',
    'gates 1 min 30 s, deploy 1 min 0 s',
    'at most 4.0 s',
    '1 migration(s): 20260822_orders',
    'manual-required, rollback-incomplete',
    'feat: open orders faster',
  ])
    expect(shown.text).toContain(said);
  expect(await ask('show', crypto.randomUUID())).toMatchObject({
    code: 1,
    text: expect.stringContaining('release-not-in-history'),
  });

  const publishedRelease: TransferredRelease = {
    ...RELEASE,
    id: '2c79d089-178c-46dd-b310-a8241ac19bed',
    kind: 'publication',
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'monitor',
      registry: 'github',
      packageName: 'monitor',
    },
    version: '0.12.0',
    tag: 'v0.12.0',
    command: null,
    outcome: 'verified',
    stage: 'publish',
    reason: null,
    availability: null,
    migrations: null,
    recovery: null,
    repository: 'example/monitor',
    releaseUrl: null,
    contents: [],
  };
  const pubFile = path.join(root, 'published.ndjson');
  await writeFile(pubFile, `${JSON.stringify(publishedRelease)}\n`);
  await ask('accept', pubFile, '--from', 'the old keeper');

  const pubPage = await ask('list', '--kind', 'publication', '--json');
  expect(pubPage.code).toBe(0);
  const parsedPubPage = NodeReleaseHistoryPageSchema.parse(JSON.parse(pubPage.text));
  expect(parsedPubPage.releases[0]).toMatchObject({
    id: publishedRelease.id,
    repository: 'example/monitor',
    releaseUrl: 'https://github.com/example/monitor/releases/tag/v0.12.0',
  });

  const shownPub = await ask('show', publishedRelease.id);
  expect(shownPub.code).toBe(0);
  expect(shownPub.text).toContain('example/monitor');
  expect(shownPub.text).toContain(
    'https://github.com/example/monitor/releases/tag/v0.12.0',
  );
});

test('a command line it cannot take is refused with what it takes', async () => {
  for (const args of [
    ['--kind', 'rollout'],
    ['--outcome', 'broken'],
    ['--since', 'yesterday'],
    ['--limit', '501'],
    ['--node', 'node-1', '--all-nodes'],
    ['--cursor', 'not-one'],
    ['--after', 'yesterday'],
    ['--after', 'start', '--cursor', 'rhc1_bm9uZQ'],
    ['show'],
    ['accept', 'file.ndjson'],
    ['forget'],
  ])
    await expect(
      runReleaseHistoryCli({ args, write: () => undefined }),
    ).rejects.toBeInstanceOf(NodeCliUsageError);
  let said = '';
  const code = await runDevkitCli({
    args: ['release-history', '--kind', 'rollout'],
    env: { CI: '1' },
    stdout: () => undefined,
    stderr: (text) => {
      said += text;
    },
  });
  expect(code).toBe(2);
  expect(said).toContain('--kind');
  expect(said).toContain('devkit release-history --help');
});
