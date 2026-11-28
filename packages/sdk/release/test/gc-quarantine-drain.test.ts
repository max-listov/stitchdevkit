import { expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  drainQuarantine,
  readLeftoverQuarantine,
} from '../src/engine/stages/cleanup/quarantine.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

test('two drainers of one trash entry both finish and the entry is gone', async () => {
  const trash = path.join(await tempRoot('gc-drain-'), 'trash');
  const entry = path.join(trash, `${'7'.repeat(40)}.fee97b65.removing`);
  for (let index = 0; index < 200; index += 1) {
    const directory = path.join(entry, `d${index}`);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'f'), 'x');
  }
  const deferred = [
    { target: entry, artifactId: 'quarantine:7', expectedIdentity: '0'.repeat(64) },
  ];
  await Promise.all([drainQuarantine(deferred), drainQuarantine(deferred)]);
  expect(await readdir(trash)).toEqual([]);
});

test('an entry another drainer already took is skipped, not reported as a removal failure', async () => {
  const trash = path.join(await tempRoot('gc-drain-'), 'trash');
  await mkdir(trash, { recursive: true });
  await drainQuarantine([
    {
      target: path.join(trash, 'gone.removing'),
      artifactId: 'quarantine:gone',
      expectedIdentity: '0'.repeat(64),
    },
  ]);
  expect(await readdir(trash)).toEqual([]);
});

test('a later pass that takes over an entry still being drained does not fail either drainer', async () => {
  const fixture = await createReleaseFixture();
  const layout = createReleaseLayout(fixture.options);
  const entry = path.join(layout.gcTrashRoot, `${'7'.repeat(40)}.fee97b65.removing`);
  for (let index = 0; index < 400; index += 1) {
    const directory = path.join(entry, `d${index}`);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'f'), 'x');
  }
  const first = drainQuarantine(await readLeftoverQuarantine(layout));
  const second = (async () => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const leftovers = await readLeftoverQuarantine(layout);
      if (leftovers.some((one) => one.target.endsWith('.draining')))
        return drainQuarantine(leftovers);
      await Bun.sleep(0); // sleeps: yields to the first drainer until it has claimed its entry.
    }
  })();
  await Promise.all([first, second]);
  expect(await readdir(layout.gcTrashRoot)).toEqual([]);
});
