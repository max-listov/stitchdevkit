import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit/fs';
import {
  readBunLicense,
  renderProductInstaller,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  commonRelease,
  demoArchiveInstaller,
  demoInstaller,
} from './fixtures/installable-common.ts';
import { demoPrivateKey } from './fixtures/installable-demo.ts';
import { installerMachine } from './fixtures/installer-machine.ts';

const roots = temporaryRoots();
const PROGRAM = '.local/share/demo-tool/program';

/** Lay down an old-style installation that shipped JavaScript beside its own Bun runtime. */
async function seedLegacyBunInstallation(
  file: (relative: string) => string,
  version: string,
  bunVersion: string,
) {
  const versionDir = file(`${PROGRAM}/versions/${version}.legacy`);
  const bunDir = file(`${PROGRAM}/bun/${bunVersion}`);
  await mkdir(file('.local/bin'), { recursive: true });
  await mkdir(versionDir, { recursive: true });
  await mkdir(bunDir, { recursive: true });
  await writeFileExactMode(
    path.join(bunDir, 'demo-tool'),
    `#!/bin/sh
echo "${bunVersion} $(basename "$0")" >>"$HOME/ran"
while case "$1" in --*) true ;; *) false ;; esac; do shift; done
exec /bin/sh "$@"
`,
    { mode: 0o755 },
  );
  await writeFileExactMode(
    path.join(versionDir, 'main.js'),
    `#!/bin/sh
if [ "$1" = --version ]; then echo "demo-tool ${version}"; exit 0; fi
if [ "$1" = install ] && [ "$2" = --settle ]; then echo "${version}" >"$HOME/service"; exit 0; fi
echo "legacy ${version}"
`,
    { mode: 0o755 },
  );
  await symlink(`../../bun/${bunVersion}`, path.join(versionDir, '.bun'));
  await writeFileExactMode(
    path.join(versionDir, '.start'),
    `#!/bin/sh
exec '${versionDir}/.bun/demo-tool' --config=/dev/null --no-env-file --no-install '${versionDir}/main.js' "$@"
`,
    { mode: 0o755 },
  );
  await symlink(`versions/${version}.legacy`, file(`${PROGRAM}/current`));
  await symlink(file(`${PROGRAM}/current/.start`), file('.local/bin/demo-tool'));
}

test('a declaration naming bun is refused and explains what to use instead', async () => {
  const withTopLevelBun = JSON.parse(
    JSON.stringify({ ...demoArchiveInstaller, bun: '1.4.5' }),
  );
  expect(() => renderProductInstaller(withTopLevelBun)).toThrow(
    'compile the program into one file with buildBunProgram instead of shipping Bun beside it',
  );

  const withPlatformBun = JSON.parse(
    JSON.stringify({ ...demoArchiveInstaller, linux: { bun: '1.4.5' } }),
  );
  expect(() => renderProductInstaller(withPlatformBun)).toThrow(
    'compile the program into one file with buildBunProgram instead of shipping Bun beside it',
  );

  const folder = await roots('refuse-bun-seal-');
  await expect(
    sealInstallableRelease({
      folder,
      installer: withTopLevelBun,
      release: { version: '1.0.0' },
      privateKeys: [demoPrivateKey],
    }),
  ).rejects.toThrow('buildBunProgram');
});

test('readBunLicense reads the license of a Bun version and refuses 404', async () => {
  await using server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/bun-v1.4.5/LICENSE.md') return new Response('MIT License');
      return new Response('', { status: 404 });
    },
  });
  expect(await readBunLicense('1.4.5', server.url.origin)).toBe('MIT License');
  await expect(readBunLicense('9.9.9', server.url.origin)).rejects.toThrow('HTTP 404');
});

test.each([
  { label: 'compiled archive', declaration: demoArchiveInstaller },
  { label: 'single-file program', declaration: demoInstaller },
])(
  'an installation with a legacy Bun runtime upgrades to a $label, returns with --previous, and cleans up Bun once unused',
  async ({ declaration }) => {
    const { root, file, install, run, read, command } = await installerMachine();
    await seedLegacyBunInstallation(file, '1.0.0', '1.4.5');
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');

    const second = await install(
      await commonRelease(path.join(root, '1.1.0'), '1.1.0', declaration),
    );
    expect(second).toMatchObject({ exitCode: 0 });
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.1.0');
    expect(await read('service')).toBe('1.1.0');
    /* Legacy Bun stays while 1.0.0 is still kept as --previous. */
    expect(existsSync(file(`${PROGRAM}/bun/1.4.5/demo-tool`))).toBe(true);

    await rm(file('ran'), { force: true });
    expect(await run([file(`${PROGRAM}/install.sh`), '--previous'])).toMatchObject({
      exitCode: 0,
    });
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
    expect(await read('ran')).toContain('1.4.5 demo-tool');

    /* Return forward to 1.1.0, age out 1.0.0, then install 1.2.0: legacy Bun disappears. */
    expect(await run([file(`${PROGRAM}/install.sh`), '--previous'])).toMatchObject({
      exitCode: 0,
    });
    await run([
      '-c',
      'touch -t 202001010000 "$HOME"/$1',
      'sh',
      `${PROGRAM}/versions/1.0.0.legacy`,
    ]);
    const third = await install(
      await commonRelease(path.join(root, '1.2.0'), '1.2.0', declaration),
    );
    expect(third).toMatchObject({ exitCode: 0 });
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.2.0');
    expect(existsSync(file(`${PROGRAM}/versions/1.0.0.legacy`))).toBe(false);
    expect(existsSync(file(`${PROGRAM}/bun`))).toBe(false);
  },
);
