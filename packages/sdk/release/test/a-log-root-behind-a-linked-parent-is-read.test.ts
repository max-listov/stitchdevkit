import { expect } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { needs, testRequiring } from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readHostAppsFileLog } from '../src/host-apps/log-file-reader.ts';

/*
 * On Linux each step of a log path is opened through the descriptor of the directory already
 * held, so a link above the root changes nothing that is read. A catalog row registered before
 * runtime roots had to be canonical names such a root, and its logs stayed readable.
 */

const tempRoot = temporaryRoots();

testRequiring(needs.linux())(
  'a log root reached through a linked parent directory is read on Linux',
  async () => {
    const real = await tempRoot('log-root-real-');
    await mkdir(path.join(real, 'state/logs'), { recursive: true });
    await writeFile(path.join(real, 'state/logs/out.log'), 'line one\nline two\n');
    const linked = path.join(await tempRoot('log-root-link-'), 'srv');
    await symlink(real, linked);

    const read = await readHostAppsFileLog({
      root: path.join(linked, 'state'),
      relativePath: 'logs/out.log',
      lines: 10,
    });

    expect(read).toMatchObject({ status: 'ok', lines: ['line one', 'line two'] });
  },
);
