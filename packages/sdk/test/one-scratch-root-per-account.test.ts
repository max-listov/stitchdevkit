import { describe, expect, test } from 'bun:test';
import { chmod, chown, mkdir, realpath, stat, symlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { acquireRunScratch } from '../src/run-scratch.ts';
import { runScratchRoot, takeRunScratchRoot } from '../src/run-scratch-root.ts';
import { sweepRunScratch } from '../src/run-scratch-sweep.ts';
import { DEAD_PID, writeRunScratchOwner } from './fixtures/run-scratch-owner.ts';

const temp = temporaryRoots();
const privileged = testRequiring(missingFrom(needs.linux(), needs.root()));
/** An account that exists on every Linux host and owns nothing here. */
const OTHER_ACCOUNT = { uid: 65_534, gid: 65_534 };

const modeOf = async (target: string) => (await stat(target)).mode & 0o777;

/**
 * Run scratch used to be a scatter of `<prefix>-XXXXXX` directories in the shared temporary
 * directory. Everything an account's runs leave is now under one directory of its own, so a
 * footprint reading, a retention rule and a sweep each have one place to look, and no other
 * user's runs share it.
 */
describe('all of an account’s run scratch lives under one private root', () => {
  test('the root is created 0700, named by uid, and taken again as it is', async () => {
    const temporary = await temp('devkit-scratch-root-');
    const root = await takeRunScratchRoot({ temporary });

    expect(root).toBe(path.join(temporary, `stitchdevkit-${process.getuid?.()}`));
    expect(root).toBe(runScratchRoot(temporary));
    expect(await modeOf(root)).toBe(0o700);
    expect(await takeRunScratchRoot({ temporary })).toBe(root);
  });

  test('a root of the account’s own with a looser mode is tightened, not trusted', async () => {
    const temporary = await temp('devkit-scratch-root-mode-');
    const root = await takeRunScratchRoot({ temporary });
    await chmod(root, 0o755);

    await takeRunScratchRoot({ temporary });

    expect(await modeOf(root)).toBe(0o700);
  });

  test('a link planted where the root belongs is refused, not followed', async () => {
    const temporary = await temp('devkit-scratch-root-link-');
    const elsewhere = path.join(temporary, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, runScratchRoot(temporary));

    await expect(takeRunScratchRoot({ temporary })).rejects.toThrow(
      'run-scratch-root-not-a-directory',
    );
  });

  privileged('a root that belongs to another uid is refused', async () => {
    const temporary = await temp('devkit-scratch-root-foreign-');
    const root = await takeRunScratchRoot({ temporary });
    await chown(root, OTHER_ACCOUNT.uid, OTHER_ACCOUNT.gid);

    await expect(takeRunScratchRoot({ temporary })).rejects.toThrow(
      'run-scratch-root-foreign',
    );
  });

  test('runs of different prefixes are siblings in that one root', async () => {
    const first = await acquireRunScratch({ prefix: 'lane-a' });
    const second = await acquireRunScratch({ prefix: 'lane-b' });
    try {
      const root = await realpath(runScratchRoot());
      expect(path.dirname(first.root)).toBe(root);
      expect(path.dirname(second.root)).toBe(root);
      expect(path.basename(first.root)).toStartWith('lane-a-');
      expect(await modeOf(root)).toBe(0o700);
    } finally {
      await first.release();
      await second.release();
    }
  });

  test('a sweep without a base reads that one root and takes a dead run from it', async () => {
    const root = await takeRunScratchRoot({});
    const dead = await temp.under(root, 'lane-swept-');
    await writeRunScratchOwner(dead, { pid: DEAD_PID, prefix: 'lane-swept' });
    /* A dead run outside the root is nobody’s to take: the sweep reads the one directory. */
    const outside = await temp('lane-swept-');
    await writeRunScratchOwner(outside, { pid: DEAD_PID, prefix: 'lane-swept' });
    await utimes(outside, new Date(0), new Date(0));

    const swept = await sweepRunScratch({ prefix: 'lane-swept', graceMs: 0 });

    expect(swept.map((entry) => entry.directory)).toEqual([dead]);
    expect((await stat(outside)).isDirectory()).toBe(true);
  });

  privileged(
    'a run taken for another account lives in that account’s root, handed over at once',
    async () => {
      const scratch = await acquireRunScratch({
        prefix: 'lane-handed',
        owner: OTHER_ACCOUNT,
      });
      try {
        const root = path.dirname(scratch.root);
        expect(path.basename(root)).toBe(`stitchdevkit-${OTHER_ACCOUNT.uid}`);
        expect(await modeOf(root)).toBe(0o700);
        expect((await stat(root)).uid).toBe(OTHER_ACCOUNT.uid);
        expect((await stat(scratch.root)).uid).toBe(OTHER_ACCOUNT.uid);
      } finally {
        await scratch.release();
      }
    },
  );
});
