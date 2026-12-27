import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  assertCommandByName,
  readCommandByName,
} from '../scripts/dev-delivery/command-by-name.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const roots = temporaryRoots();

/** An account whose profile puts its own `~/.local/bin` first, as the usual `~/.profile` does. */
async function account(profile = 'PATH="$HOME/.local/bin:$PATH"\n') {
  const homedir = await roots('delivery-command-');
  const own = path.join(homedir, '.local/bin/devkit');
  const node = path.join(homedir, 'node/devkit');
  for (const file of [own, node]) {
    await mkdir(path.dirname(file), { recursive: true });
  }
  await writeFileAtomic(node, '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(path.join(homedir, '.profile'), profile);
  const read = (shell = '/bin/sh') =>
    readCommandByName({ shell, homedir, username: 'fixture' });
  return { own, node, read };
}

describe('the devkit a terminal starts after a delivery', () => {
  test('is read from a login shell, whatever its profile prints', async () => {
    const { own, read } = await account(
      'echo welcome\nPATH="$HOME/.local/bin:$PATH"\necho /usr/bin/other\n',
    );
    await writeFileAtomic(own, '#!/bin/sh\n', { mode: 0o755 });
    expect(await read()).toEqual({ status: 'found', command: own });
  });

  test('is another program: the delivery refuses and names both', async () => {
    const { own, node, read } = await account();
    await writeFileAtomic(own, '#!/bin/sh\n', { mode: 0o755 });
    const refusal = assertCommandByName({ targetRoot: '/', installed: node, read });
    await expect(refusal).rejects.toThrow('dev-delivery-command-shadowed');
    await expect(refusal).rejects.toThrow(`starts ${own} for`);
    await expect(refusal).rejects.toThrow(`not ${node}`);
  });

  test('is the installed one through a link of the account', async () => {
    const { own, node, read } = await account();
    await symlink(node, own);
    expect(await assertCommandByName({ targetRoot: '/', installed: node, read })).toBe(
      own,
    );
  });

  test('cannot be named: the answer says so and the delivery stands', async () => {
    const { own, node, read } = await account('exit 5\n');
    expect(await assertCommandByName({ targetRoot: '/', installed: node, read })).toBe(
      'not read: /bin/sh -lc exited 5',
    );
    expect(
      await assertCommandByName({
        targetRoot: '/',
        installed: node,
        read: () => read('/no/such/shell'),
      }),
    ).toMatch(/^not read: /);
    expect(
      await assertCommandByName({
        targetRoot: '/',
        installed: node,
        read: async () => ({ status: 'absent' }),
      }),
    ).toBe('absent from PATH of a login shell');
    const fallback = await account();
    await writeFileAtomic(fallback.own, '#!/bin/sh\n', { mode: 0o755 });
    expect(await fallback.read('unknown')).toEqual({
      status: 'found',
      command: fallback.own,
    });
    expect(own).not.toBe(fallback.own);
  });

  test('is nobody\u2019s under a root that is not the machine', async () => {
    const { node } = await account();
    expect(
      await assertCommandByName({ targetRoot: '/staged', installed: node }),
    ).toBeUndefined();
  });
});
