import { expect, spyOn, test } from 'bun:test';
import type { BigIntStats, PathLike, StatOptions, Stats } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { createUpdaterRuntimeDigest } from '../src/consumer-update/updater-runtime-digest.ts';
import { loadOnDemand } from '../src/load-on-demand.ts';
import { PACKED_UPDATER_BIN } from '../src/package-supply-contract.ts';
import {
  AuthorPackageSchema,
  packedPackageMetadata,
} from '../src/packed-package-metadata.ts';

const tempRoot = temporaryRoots();

/*
 * The runtime digest reads a directory's entries together. The directory measurement walks them one
 * after another, so it has no siblings to settle and reports the first error its listing reaches
 * (`directory-bytes.test.ts`, the `eio` and `eacces` controls).
 */
test('the runtime digest settles sibling observations and reports the first listing error', async () => {
  const root = await tempRoot('filesystem-observation-batch-');
  const directory = path.join(root, 'src');
  await mkdir(directory);
  // The digest reads the supply a package declares before it walks any directory.
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify(
      packedPackageMetadata(
        AuthorPackageSchema.parse({
          name: 'stitchdevkit',
          version: '0.0.1',
          files: ['src'],
          exports: {},
          bin: {},
          entrypoints: { update: PACKED_UPDATER_BIN },
        }),
      ),
    ),
  );
  await writeFile(path.join(directory, 'one'), 'first');
  await writeFile(path.join(directory, 'two'), 'second');
  const names = await readdir(directory);
  const first = path.join(directory, names[0] ?? 'unavailable');
  const second = path.join(directory, names[1] ?? 'unavailable');
  const firstFailure = Object.assign(new Error('first observation unavailable'), {
    code: 'EIO',
  });
  const laterFailure = Object.assign(new Error('later observation refused'), {
    code: 'EACCES',
  });
  const sibling = Promise.withResolvers<void>();
  let firstFailureSeen = false;
  let siblingEntered = false;
  let siblingSettled = false;
  let returned = false;
  const namespace = await loadOnDemand(() => import('node:fs/promises'));
  const realLstat = namespace.lstat;
  function observe(
    file: PathLike,
    options?: StatOptions & { bigint?: false },
  ): Promise<Stats>;
  function observe(
    file: PathLike,
    options: StatOptions & { bigint: true },
  ): Promise<BigIntStats>;
  function observe(file: PathLike, options?: StatOptions): Promise<Stats | BigIntStats>;
  async function observe(
    file: PathLike,
    options?: StatOptions,
  ): Promise<Stats | BigIntStats> {
    const metadata = await realLstat(file, options);
    if (file === first) {
      firstFailureSeen = true;
      throw firstFailure;
    }
    if (file === second) {
      siblingEntered = true;
      await sibling.promise;
      siblingSettled = true;
      throw laterFailure;
    }
    return metadata;
  }
  const observed = spyOn(namespace, 'lstat').mockImplementation(observe);
  const result = createUpdaterRuntimeDigest()(root)
    .then(
      () => undefined,
      (cause: unknown) => cause,
    )
    .finally(() => {
      returned = true;
    });
  try {
    await until(
      () => firstFailureSeen && siblingEntered,
      2_000,
      'the first observation failed and its sibling started',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(returned).toBe(false);
    expect(siblingSettled).toBe(false);
    sibling.resolve();
    const failure = await result;
    expect(siblingSettled).toBe(true);
    expect(failure).toBe(firstFailure);
  } finally {
    sibling.resolve();
    await result;
    observed.mockRestore();
  }
});
