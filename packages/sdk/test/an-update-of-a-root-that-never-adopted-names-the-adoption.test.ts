import { expect, test } from 'bun:test';
import { readdir } from 'node:fs/promises';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerUpdateLaunch } from '../src/consumer-update/owner-launch.ts';

const tempRoot = temporaryRoots();

/*
 * An update run on a root that never adopted a suite failed on a missing receipt with a raw
 * ENOENT, after writing owner state into that root. It is refused first, naming the adoption.
 */
test('a root without a receipt is refused before anything is written, naming --install', async () => {
  const root = await tempRoot('not-a-consumer-');
  await expect(
    createConsumerUpdateLaunch({ root, issuerNode: 'issuer', nodeId: 'node' }),
  ).rejects.toThrow(
    `consumer-update-not-adopted: ${root} has no .devkit/dependencies.json; adopt the suite first with \`devkit consumer-update '${root}'\` (one installation boundary at the root) or \`--install <declaration.json>\` (several)`,
  );
  expect(await readdir(root)).toEqual([]);
});
