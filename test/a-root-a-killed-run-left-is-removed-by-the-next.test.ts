import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from './fixtures/run-process.ts';
import { sweepRootsOfDeadRuns, temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const HELPER = path.resolve(import.meta.dir, 'fixtures/temp-root.ts');

/*
 * A run killed before its hook cannot remove what it made under `/tmp`: the root of a process that
 * exits without removing its short root stands for it. The next process that asks for such a root
 * removes it, and leaves the roots of processes that are alive.
 */
test('a short root whose process is gone is removed by the next one; a living owner keeps its own', async () => {
  const scratch = await tempRoot('killed-run-');
  const ownerRecordsDir = path.join(scratch, 'owner-records');
  const entry = path.join(scratch, 'leaves-a-root.ts');
  await writeFile(
    entry,
    [
      `import { temporaryRoots } from ${JSON.stringify(HELPER)};`,
      `const roots = temporaryRoots({ outsideRunner: 'caller-owns', ownerRecordsDir: ${JSON.stringify(ownerRecordsDir)} });`,
      "const root = await roots.shortRoot('devkit-killed-run-');",
      "await Bun.write(root + '/left.txt', 'what the killed run held');",
      'console.log(root);',
      'process.exit(0);',
      '',
    ].join('\n'),
  );
  const isolated = temporaryRoots({ outsideRunner: 'caller-owns', ownerRecordsDir });
  try {
    /* This process's own root is registered first and never taken by another process or by sweep. */
    const own = await isolated.shortRoot('devkit-living-run-');
    const left = (await requireProcess([process.execPath, entry], scratch)).trim();
    expect(left).toStartWith(path.join(path.dirname(left), 'devkit-killed-run-'));
    expect(existsSync(path.join(left, 'left.txt'))).toBe(true);
    expect(existsSync(own)).toBe(true);

    /* Negative control: the same root while its owner counts as alive stays where it is. */
    expect(await sweepRootsOfDeadRuns(() => true, ownerRecordsDir)).not.toContain(left);
    expect(existsSync(left)).toBe(true);

    /* This process's own root is never taken, whatever is said about its id. */
    const removed = await sweepRootsOfDeadRuns(() => false, ownerRecordsDir);
    expect(removed).toContain(left);
    expect(removed).not.toContain(own);
    expect(existsSync(left)).toBe(false);
    expect(existsSync(own)).toBe(true);

    /* Removed once: the record went with the root. */
    expect(await sweepRootsOfDeadRuns(() => false, ownerRecordsDir)).not.toContain(left);
  } finally {
    await sweepRootsOfDeadRuns(() => false, ownerRecordsDir);
    await isolated.removeAll();
  }
});
