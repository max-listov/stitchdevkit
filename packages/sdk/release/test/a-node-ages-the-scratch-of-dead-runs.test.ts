import { describe, expect, test } from 'bun:test';
import { chown, mkdir, readFile, rmdir, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import {
  installScratchRetention,
  nodeScratchRoots,
  renderScratchRetention,
  SCRATCH_RETENTION_FILE,
} from '../src/host-apps/install/scratch-retention.ts';

/*
 * The policy of a run's scratch is the package's: its runs lock their directories, its sweep
 * removes what dead runs left, and its node installer writes the age rule the system's cleaner
 * applies.
 */

const tempRoot = temporaryRoots();
const uid = process.getuid?.() ?? 0;

describe('the scratch retention a node installs', () => {
  test('ages the contents of each scratch root, which the locks of living runs keep', () => {
    expect(
      renderScratchRetention(['/tmp/stitchdevkit-0', '/tmp/stitchdevkit-1000']),
    ).toBe(
      [
        '# StitchDevKit run scratch: a live run holds a flock on its directory, which the cleaner skips.',
        'e /tmp/stitchdevkit-0 - - - 72h',
        'e /tmp/stitchdevkit-1000 - - - 72h',
        '',
      ].join('\n'),
    );
  });

  test('names the roots owned by the uid they are named after, and root’s always', async () => {
    const temporary = await tempRoot('scratch-retention-tmp-');
    await mkdir(path.join(temporary, `stitchdevkit-${uid}`));
    await mkdir(path.join(temporary, 'stitchdevkit-not-a-uid'));
    await mkdir(path.join(temporary, 'unrelated'));
    /* Named for another uid but owned by this one: not a root this node made. */
    await mkdir(path.join(temporary, `stitchdevkit-${uid + 4242}`));
    await symlink(temporary, path.join(temporary, `stitchdevkit-${uid + 1}`));
    const roots = await nodeScratchRoots(temporary);
    expect(roots).toContain(path.join(temporary, 'stitchdevkit-0'));
    expect(roots).toContain(path.join(temporary, `stitchdevkit-${uid}`));
    expect(roots).not.toContain(path.join(temporary, `stitchdevkit-${uid + 4242}`));
    expect(roots).not.toContain(path.join(temporary, `stitchdevkit-${uid + 1}`));
    expect(roots.every((root) => path.basename(root).startsWith('stitchdevkit-'))).toBe(
      true,
    );
  });

  test('is written under the target root, naming the paths the system sees', async () => {
    const targetRoot = await tempRoot('scratch-retention-root-');
    /* A root is one owned by the uid it names: root can make one for another account, anyone else has its own. */
    const owner = uid === 0 ? 1000 : uid;
    const owned = path.join(targetRoot, `tmp/stitchdevkit-${owner}`);
    await mkdir(owned, { recursive: true });
    if (uid === 0) await chown(owned, owner, owner);
    /* Negative control: named for another uid but owned by this one. */
    await mkdir(path.join(targetRoot, `tmp/stitchdevkit-${owner + 4242}`));
    const file = await installScratchRetention({ targetRoot });
    expect(file).toBe(path.join(targetRoot, SCRATCH_RETENTION_FILE));
    const written = await readFile(file, 'utf8');
    expect(written).toContain('e /tmp/stitchdevkit-0 - - - 72h');
    expect(written).toContain(`e /tmp/stitchdevkit-${owner} - - - 72h`);
    expect(written).not.toContain(`stitchdevkit-${owner + 4242}`);
    expect(written).not.toContain(targetRoot);
    expect((await stat(file)).mode & 0o777).toBe(0o644);
  });

  test('rejects leading-zero UIDs and tolerates a scratch directory disappearing between readdir and lstat', async () => {
    const temporary = await tempRoot('scratch-retention-edge-');
    const leadingZero = path.join(temporary, 'stitchdevkit-0001000');
    const doubleZero = path.join(temporary, 'stitchdevkit-00');
    const paddedCurrent = path.join(
      temporary,
      uid === 0 ? 'stitchdevkit-000' : `stitchdevkit-0${uid}`,
    );
    const fleeting = path.join(temporary, `stitchdevkit-${uid}`);
    await mkdir(leadingZero);
    await mkdir(doubleZero);
    await mkdir(paddedCurrent);
    await mkdir(fleeting);

    let disappearedObserved = false;
    const roots = await nodeScratchRoots(temporary, async (target) => {
      if (target === fleeting) {
        await rmdir(fleeting);
        const result = await lstatOrNull(target);
        expect(result).toBeNull();
        disappearedObserved = true;
        return result;
      }
      return lstatOrNull(target);
    });
    expect(disappearedObserved).toBe(true);
    expect(roots).toEqual([path.join(temporary, 'stitchdevkit-0')]);
    expect(roots).not.toContain(leadingZero);
    expect(roots).not.toContain(doubleZero);
    expect(roots).not.toContain(paddedCurrent);

    // Negative control: non-ENOENT stat errors fail closed instead of being swallowed.
    await mkdir(fleeting);
    await expect(
      nodeScratchRoots(temporary, async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }),
    ).rejects.toThrow('permission denied');
  });
});
