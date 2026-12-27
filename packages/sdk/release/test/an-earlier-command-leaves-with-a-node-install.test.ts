import { describe, expect, test } from 'bun:test';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import { retireEarlierCommand } from '../src/host-apps/install/earlier-command.ts';
import { installHostApps } from '../src/host-apps/install.ts';

const roots = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '../..');
const HOME = '/fixture-home';
const FILES = `${HOME}/.local/share/stitchdevkit`;
const ENTRY = `${FILES}/package/release/src/devkit-cli.js`;

/** The command as the earlier `install.sh` wrote it: until 0.332.0, and after it. */
const EARLIER = {
  'with bun of PATH': `#!/bin/sh
# stitchdevkit-install-shim
set -eu
exec bun '${ENTRY}' "$@"
`,
  'with a named bun': `#!/bin/sh
# stitchdevkit-install-shim
set -eu
bun='/opt/bun/bin/bun'
command -v bun >/dev/null 2>&1 || export PATH="\${PATH:-/usr/bin:/bin}:\${bun%/*}"
exec "$bun" '${ENTRY}' "$@"
`,
};

async function home() {
  const targetRoot = await roots('earlier-command-');
  const command = path.join(targetRoot, HOME, '.local/bin/devkit');
  const files = path.join(targetRoot, FILES, 'package/package.json');
  await mkdir(path.dirname(command), { recursive: true });
  await mkdir(path.dirname(files), { recursive: true });
  await writeFile(files, '{"name":"stitchdevkit"}');
  const said: string[] = [];
  const retire = () =>
    retireEarlierCommand({
      targetRoot,
      homeDirectory: HOME,
      say: (line) => said.push(line),
    });
  return { targetRoot, command, files, said, retire };
}

describe('the devkit of the earlier installer', () => {
  for (const [form, text] of Object.entries(EARLIER))
    test(`goes, ${form}, and its files stay and are named`, async () => {
      const { command, files, said, retire } = await home();
      await writeFileAtomic(command, text, { mode: 0o755 });
      expect(await retire()).toBe(command);
      expect(await lstatOrNull(command)).toBeNull();
      expect((await lstat(files)).isFile()).toBe(true);
      expect(said).toEqual([expect.stringContaining(`${FILES}/package`)]);
      expect(await retire()).toBeNull();
      expect(said).toHaveLength(1);
    });

  test('is told from a program of somebody else, which stays as it is', async () => {
    const foreign = {
      'no mark': EARLIER['with bun of PATH'].replace('# stitchdevkit-install-shim\n', ''),
      'another program under the mark': `#!/bin/sh
# stitchdevkit-install-shim
exec /opt/other/devkit "$@"
`,
      'the mark inside a sentence': `#!/bin/sh
# not a # stitchdevkit-install-shim
exec bun '${ENTRY}' "$@"
`,
      'a large program': `${EARLIER['with bun of PATH']}${'#'.repeat(20_000)}`,
    };
    for (const [name, text] of Object.entries(foreign)) {
      const { command, said, retire } = await home();
      await writeFileAtomic(command, text, { mode: 0o755 });
      expect(await retire(), name).toBeNull();
      expect(await readFile(command, 'utf8')).toBe(text);
      expect(said).toEqual([]);
    }
    const { targetRoot, command, retire } = await home();
    const other = path.join(targetRoot, 'other-devkit');
    await writeFile(other, EARLIER['with bun of PATH']);
    await symlink(other, command);
    expect(await retire()).toBeNull();
    expect((await lstat(command)).isSymbolicLink()).toBe(true);
  });

  test('goes when the node is installed, and the devkit of the node stays', async () => {
    const { targetRoot, command } = await home();
    await writeFileAtomic(command, EARLIER['with bun of PATH'], { mode: 0o755 });
    const receipt = await installHostApps({
      packageRoot: PACKAGE_ROOT,
      targetRoot,
      platform: 'linux',
      homeDirectory: HOME,
      nodeId: 'fixture-node',
      buildBinary: async (_source, destination) => {
        await writeFileAtomic(destination, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      },
    });
    expect(await lstatOrNull(command)).toBeNull();
    expect(await lstatOrNull(receipt.commands.devkit ?? '')).not.toBeNull();
  });
});
