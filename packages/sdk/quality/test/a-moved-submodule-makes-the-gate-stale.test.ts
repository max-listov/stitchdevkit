import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  inspectGateFreshness,
  recordGateFreshnessReceipt,
} from '../../src/gate-freshness.ts';

const tempRoot = temporaryRoots();

const git = (cwd: string, ...args: string[]) =>
  requireProcess(
    ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    cwd,
  );

async function commitIn(root: string, file: string, text: string): Promise<void> {
  await writeFile(path.join(root, file), text);
  await git(root, 'add', file);
  await git(root, 'commit', '-q', '-m', file);
}

test('a submodule moved to another commit after the receipt makes the tree stale', async () => {
  const library = await tempRoot('gate-freshness-library-');
  await git(library, 'init', '-q', '-b', 'main');
  await commitIn(library, 'a.ts', 'export const a = 1;\n');
  const root = await tempRoot('gate-freshness-super-');
  await git(root, 'init', '-q', '-b', 'main');
  await commitIn(root, 'plain.ts', 'export const p = 1;\n');
  await git(
    root,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    library,
    'lib',
  );
  await git(root, 'commit', '-q', '-m', 'lib');
  const environment = { XDG_STATE_HOME: await tempRoot('gate-freshness-state-') };

  await recordGateFreshnessReceipt({ root, environment });
  expect((await inspectGateFreshness({ root, environment })).status).toBe('fresh');

  await commitIn(path.join(root, 'lib'), 'b.ts', 'export const b = 2;\n');
  const moved = await inspectGateFreshness({ root, environment });
  expect(moved.status).toBe('stale');
});
