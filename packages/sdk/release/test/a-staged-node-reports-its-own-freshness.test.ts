import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

/*
 * A node staged under `DEVKIT_NODE_ROOT` answers about itself. The freshness used to read
 * the installed engine from the staged root and the signed authority from the machine's `/etc`,
 * so `apps status` there named the machine's channel. The process below sees only the
 * environment, the way the command does; the staged root holds an unreadable authority profile,
 * which is an answer only that root can give.
 */

const tempRoot = temporaryRoots();
const MODULE = path.resolve(import.meta.dir, '../src/node/update/engine-freshness.ts');

test('freshness reads the authority of the staged root the environment names', async () => {
  const root = await tempRoot('staged-node-freshness-');
  await mkdir(path.join(root, 'etc/stitchdevkit'), { recursive: true });
  await writeFile(path.join(root, 'etc/stitchdevkit/origin-profile.json'), '{ not json');
  const result = await runProcess(
    [
      process.execPath,
      '-e',
      `const { readNodeEngineFreshness } = await import(${JSON.stringify(MODULE)});
       console.log(JSON.stringify(await readNodeEngineFreshness({ platform: 'linux' })));`,
    ],
    root,
    {
      environment: {
        PATH: Bun.env.PATH ?? '/usr/bin:/bin',
        DEVKIT_NODE_ROOT: root,
      },
    },
  );
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: 'unavailable',
    detail: 'the bound authority profile is corrupt',
  });
});
