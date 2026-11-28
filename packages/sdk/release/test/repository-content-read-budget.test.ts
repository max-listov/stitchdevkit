import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../src/engine/command.ts';
import { analyzeReleaseImpact } from '../src/plan/impact.ts';
import { classifyReleaseMetadataPaths } from '../src/release/metadata-impact.ts';
import { assertGateWorkspaceFits } from '../src/transports/direct-gate-evidence.ts';

const tempRoot = temporaryRoots();

async function repository(): Promise<string> {
  const root = await tempRoot('devkit-content-read-');
  await git(root, 'init', '-q');
  await git(root, 'config', 'user.email', 'test@example.test');
  await git(root, 'config', 'user.name', 'test');
  return root;
}

async function commit(root: string, message: string): Promise<string> {
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

/**
 * Repository content is read whole, whatever a consumer's tree holds: the plan admits a list of
 * changed paths and a committed file past `STAGE_OUTPUT_MAX_BYTES`, which bounds a stage
 * command's diagnostics, not the data it reads.
 */
test('a changed path list past the stage output budget is read whole', async () => {
  const root = await repository();
  await Bun.write(path.join(root, 'seed.txt'), 'seed');
  const from = await commit(root, 'test: seed');
  const count = 1_400;
  const segment = 'd'.repeat(200);
  for (let index = 0; index < count; index += 1) {
    const file = path.join(
      root,
      segment,
      segment,
      segment,
      segment,
      `f${String(index).padStart(5, '0')}`,
    );
    await mkdir(path.dirname(file), { recursive: true });
    await Bun.write(file, String(index));
  }
  const to = await commit(root, 'test: many paths');
  expect(
    Buffer.byteLength(await git(root, 'diff', '--name-only', from, to)),
  ).toBeGreaterThan(STAGE_OUTPUT_MAX_BYTES);
  const impact = await analyzeReleaseImpact({
    projectRoot: root,
    branch: 'main',
    fromSha: from,
    toSha: to,
    policy: { ignoredPaths: [] },
  });
  expect(impact.decision).toBe('release');
  expect(impact.changedPaths.length).toBe(count);
  /* The gate-workspace sizing reads the same list (`ls-tree -r -l`) and admits it whole. */
  await assertGateWorkspaceFits({
    projectRoot: root,
    scratch: root,
    sha: to,
    freeBytes: async () => 8 * 1024 ** 3,
  });
}, 60_000);

test('a committed file past the stage output budget is read whole', async () => {
  const root = await repository();
  const manifest = path.join(root, 'packages/x/package.json');
  await mkdir(path.dirname(manifest), { recursive: true });
  const note = 'x'.repeat(STAGE_OUTPUT_MAX_BYTES + 2_048);
  await Bun.write(manifest, JSON.stringify({ version: '1.0.0', note }));
  const from = await commit(root, 'test: manifest 1.0.0');
  await Bun.write(manifest, JSON.stringify({ version: '1.0.1', note }));
  const to = await commit(root, 'test: manifest 1.0.1');
  const classified = await classifyReleaseMetadataPaths({
    root,
    from,
    to,
    paths: ['packages/x/package.json'],
    unit: {
      id: 'x',
      kind: 'package',
      manifest: 'packages/x/package.json',
      tagPrefix: 'x/v',
      changelog: 'packages/x/CHANGELOG.md',
      shippingPaths: ['packages/x/**'],
      targets: ['x'],
      members: [],
      zeroMajorBreaking: 'minor',
    },
    graph: { components: [] },
  });
  expect(classified).toEqual(['packages/x/package.json']);
}, 60_000);
