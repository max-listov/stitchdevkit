import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { passportProjectOf } from '../src/product/passport-project.ts';

const tempRoot = temporaryRoots();

/**
 * A public repository keeps no passport of its own: its private working half, checked out beside
 * it, declares it as its source. A run in the public checkout, and a run in a scratch clone of it
 * taken for a verification, entered the node's line with no project, and an observer showed a
 * heavy run nobody owned.
 */
async function publicCheckout(root: string, withPrivateHalf: boolean): Promise<string> {
  const publicRoot = path.join(root, 'shop-kit');
  await mkdir(publicRoot, { recursive: true });
  await git(publicRoot, 'init', '-b', 'main');
  await git(publicRoot, 'config', 'user.name', 'Fixture');
  await git(publicRoot, 'config', 'user.email', 'fixture@example.invalid');
  await git(
    publicRoot,
    'remote',
    'add',
    'origin',
    'https://github.com/example/shop-kit.git',
  );
  await writeFile(path.join(publicRoot, 'README.md'), 'shop kit\n');
  await git(publicRoot, 'add', 'README.md');
  await git(publicRoot, 'commit', '-m', 'initial');
  if (withPrivateHalf) {
    await mkdir(path.join(root, 'shop-kit-dev'));
    await writeFile(
      path.join(root, 'shop-kit-dev', '.passport.json'),
      JSON.stringify({
        identity: { repositoryId: 'example/shop-kit-dev', project: 'shop-kit' },
        source: { repositoryId: 'example/shop-kit', policy: 'public-source' },
      }),
    );
  }
  return publicRoot;
}

test('a public checkout and a local clone of it belong to the project its private half names', async () => {
  const root = await tempRoot('public-checkout-project-');
  const publicRoot = await publicCheckout(path.join(root, 'src'), true);
  const scratch = path.join(root, 'scratch', 'shop-kit');
  await mkdir(path.dirname(scratch), { recursive: true });
  await git(path.dirname(scratch), 'clone', '--quiet', publicRoot, scratch);
  await mkdir(path.join(scratch, 'packages', 'web'), { recursive: true });

  expect(await passportProjectOf(publicRoot)).toBe('shop-kit');
  expect(await passportProjectOf(scratch)).toBe('shop-kit');
  expect(await passportProjectOf(path.join(scratch, 'packages', 'web'))).toBe('shop-kit');
});

test('without a private half, or for a clone of a clone, no project is guessed', async () => {
  const root = await tempRoot('public-checkout-no-project-');
  const alone = await publicCheckout(path.join(root, 'alone'), false);
  expect(await passportProjectOf(alone)).toBeNull();

  const publicRoot = await publicCheckout(path.join(root, 'src'), true);
  const first = path.join(root, 'first', 'shop-kit');
  const second = path.join(root, 'second', 'shop-kit');
  await mkdir(path.dirname(first), { recursive: true });
  await mkdir(path.dirname(second), { recursive: true });
  await git(path.dirname(first), 'clone', '--quiet', publicRoot, first);
  await git(path.dirname(second), 'clone', '--quiet', first, second);
  expect(await passportProjectOf(first)).toBe('shop-kit');
  expect(await passportProjectOf(second)).toBeNull();
  expect(await passportProjectOf(path.join(root, 'nowhere'))).toBeNull();
});

test('two private halves that claim one public checkout name no project', async () => {
  const root = await tempRoot('public-checkout-conflict-');
  const publicRoot = await publicCheckout(root, true);
  await mkdir(path.join(root, 'shop-kit-ops'));
  await writeFile(
    path.join(root, 'shop-kit-ops', '.passport.json'),
    JSON.stringify({
      identity: { repositoryId: 'example/shop-kit-ops', project: 'shop-ops' },
      source: { repositoryId: 'example/shop-kit' },
    }),
  );
  expect(await passportProjectOf(publicRoot)).toBeNull();
});
