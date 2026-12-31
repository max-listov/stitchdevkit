import { expect, test } from 'bun:test';
import path from 'node:path';
import { RuntimeResourceSchema as narrowSchema } from 'stitchdevkit/release/node-control';
import {
  type HostAppsPlatformPaths,
  hostAppsPlatformPaths as narrowPaths,
} from 'stitchdevkit/release/read-only';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { RuntimeResourceSchema } from '../src/contract/runtime-owner.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';

/*
 * A resident program that needed one path of a node imported `stitchdevkit/release` for it, and held about ninety
 * megabytes of schemas nobody asked. The narrow entries carry both names, and cost no more for them.
 */

const SOURCE = path.resolve(import.meta.dir, '../src');

/** How many objects a fresh process holds once it has loaded these modules. */
async function objectsOf(...files: string[]): Promise<number> {
  const script = `
    const { heapStats } = await import('bun:jsc');
    for (const file of ${JSON.stringify(files.map((file) => path.join(SOURCE, file)))}) await import(file);
    Bun.gc(true);
    console.log(heapStats().objectCount);`;
  const said = await requireProcess(
    [process.execPath, '--no-env-file', '-e', script],
    SOURCE,
  );
  return Number(said.trim());
}

test('the paths of a node and the runtime resource come from the narrow entries', async () => {
  expect(narrowPaths).toBe(hostAppsPlatformPaths);
  expect(narrowSchema).toBe(RuntimeResourceSchema);
  const paths: HostAppsPlatformPaths = narrowPaths({
    platform: 'linux',
    targetRoot: '/staged',
  });
  expect(paths.stateRoot).toStartWith('/staged/');
  const [narrow, whole] = await Promise.all([
    objectsOf('read-only.ts'),
    objectsOf('index.ts'),
  ]);
  expect(narrow).toBeGreaterThan(0);
  expect(narrow).toBeLessThan(whole / 3);
});
