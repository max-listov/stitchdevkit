import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  bindReleaseStateDirectories,
  createReleaseLayout,
} from '../src/engine/layout.ts';
import { threeReleases } from './fixtures/three-releases.ts';

describe('a refused release does not hold the trash', () => {
  test('one release refused, the other removed: the pass is partial and the trash is drained', async () => {
    const { first, second, serving, layout, root, releases, trash, cleanup } =
      await threeReleases();
    /* What an earlier pass quarantined and never deleted. */
    const leftover = path.join(layout.gcTrashRoot, `${'7'.repeat(40)}.fee97b65.removing`);
    await mkdir(path.join(leftover, 'node_modules'), { recursive: true });
    await writeFile(path.join(leftover, 'node_modules/big'), 'x');
    await writeFile(path.join(root(first.sha), 'somebody-only-copy.sql'), 'data\n');

    await expect(cleanup()).rejects.toThrow(
      /Release cleanup partial: .*somebody-only-copy\.sql/,
    );

    expect(await releases()).toEqual([first.sha, serving].sort());
    expect(await releases()).not.toContain(second);
    expect(await trash()).toEqual([]);
  }, 60_000);

  test('the state link an older declaration wrote is the placement, not unknown content', async () => {
    const { first, serving, layout, releases, trash, cleanup } = await threeReleases();
    /* The project declared `spool` when this release was prepared and has stopped since:
     * the engine's own binding writes the link, under the declaration of that day. */
    await bindReleaseStateDirectories(
      createReleaseLayout({
        ...first,
        project: {
          ...first.project,
          stateDirectories: [...first.project.stateDirectories, 'spool'],
        },
      }),
    );
    await writeFile(path.join(layout.stateRoot, 'spool/live-entry'), 'live\n');

    const report = await cleanup();

    expect(await releases()).toEqual([serving]);
    expect(report.candidates.find((one) => one.sha === first.sha)).toMatchObject({
      outcome: 'removed',
    });
    expect(await trash()).toEqual([]);
    /* The state the link meant outlives the release that linked it. */
    expect(await Bun.file(path.join(layout.stateRoot, 'spool/live-entry')).text()).toBe(
      'live\n',
    );
  }, 60_000);

  test('a link of the same shape pointing anywhere else still refuses', async () => {
    const { first, root, releases, cleanup } = await threeReleases();
    await symlink('../../elsewhere/spool', path.join(root(first.sha), 'spool'), 'dir');

    await expect(cleanup()).rejects.toThrow(/Release cleanup partial: .*\?\? spool/);
    expect(await releases()).toContain(first.sha);
  }, 60_000);

  test('a file under the name of a retired state directory still refuses', async () => {
    const { first, root, releases, cleanup } = await threeReleases();
    await writeFile(path.join(root(first.sha), 'spool'), 'somebody-only-copy\n');

    await expect(cleanup()).rejects.toThrow(/Release cleanup partial: .*\?\? spool/);
    expect(await releases()).toContain(first.sha);
  }, 60_000);
});
