import { expect, test } from 'bun:test';
import { cp, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { loadOnDemand } from '../src/load-on-demand.ts';
import { appIconIcns, embedAppIcon } from '../src/package-app-icon.ts';

const tempRoot = temporaryRoots();
const BUNDLE = 'release/src/host-apps/macos-bundle';
const pictures = path.join(import.meta.dir, '..', BUNDLE, 'app-icon');

test('a release carries the approved icon and a working tree the one marked DEV', async () => {
  for (const build of ['release', 'tree'] as const) {
    const staged = await tempRoot('app-icon-');
    const directory = path.join(staged, BUNDLE);
    await mkdir(directory, { recursive: true });
    await cp(pictures, path.join(directory, 'app-icon'), { recursive: true });
    const module = path.join(directory, 'app-icon-bytes.js');
    await writeFile(module, 'export function appIconBytes() {}\n');
    await embedAppIcon(staged, build);
    /* The pictures are not shipped beside the bytes made of them. */
    expect(await readdir(directory)).toEqual(['app-icon-bytes.js']);
    const packed = await loadOnDemand(() => import(module));
    expect(packed.APP_ICON_BUILD).toBe(build);
    expect(packed.appIconBytes()).toEqual(appIconIcns(path.join(pictures, build)));
  }
  expect(appIconIcns(path.join(pictures, 'release'))).not.toEqual(
    appIconIcns(path.join(pictures, 'tree')),
  );
});
