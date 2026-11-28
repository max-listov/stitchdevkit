import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sweepAbandonedBuildSlices } from '../src/build/build-resource-host.ts';

const temp = temporaryRoots();
const slice = (digit: string) => `devkitbuild${digit.repeat(16)}.slice`;

/*
 * A slice is stopped only when the root that registered it is gone. A registry entry that cannot
 * be read, or a root that cannot be inspected, is no evidence of that: a live build may be
 * running there, and stopping its slice kills it.
 */
test('only a registered root that is missing releases its slice', async () => {
  const registry = await temp('devkit-build-slices-');
  const live = await temp('devkit-build-live-root-');
  const gone = path.join(await temp('devkit-build-gone-parent-'), 'removed');
  await writeFile(path.join(registry, slice('a')), live);
  await writeFile(path.join(registry, slice('b')), gone);
  /* A directory where the entry's file belongs: the read fails for every user. */
  await mkdir(path.join(registry, slice('c')));
  /* A root below a file: the inspection fails with ENOTDIR, which is not "gone". */
  const notADirectory = path.join(await temp('devkit-build-file-parent-'), 'a-file');
  await writeFile(notADirectory, 'x');
  await writeFile(path.join(registry, slice('d')), path.join(notADirectory, 'root'));

  const stopped: string[] = [];
  const swept = await sweepAbandonedBuildSlices({
    registry,
    cgroupRoot: await temp('devkit-build-cgroups-'),
    stop: async (name) => {
      stopped.push(name);
    },
  });

  expect(swept).toEqual([slice('b')]);
  expect(stopped).toEqual([slice('b')]);
});
