import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ProductInstallerDeclaration,
  proveProductInstaller,
  renderProductInstaller,
} from 'stitchdevkit/release/installable';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import {
  commonRelease,
  demoArchiveInstaller,
  demoInstaller,
} from './fixtures/installable-common.ts';
import { demoProduct } from './fixtures/installable-demo.ts';
import { installerMachine, SYSTEM_PATH } from './fixtures/installer-machine.ts';

const roots = temporaryRoots();

/** On a Mac an archive with a service, on Linux one program without one, and a command of its own on each. */
const product = {
  ...demoProduct,
  command: { darwin: 'demo-toolctl', linux: 'demo-tool' },
};
const mixed = {
  product,
  systems: demoInstaller.systems,
  setup: ['setup'],
  darwin: {
    program: demoArchiveInstaller.program,
    entry: demoArchiveInstaller.entry,
    settle: ['install', '--settle'],
  },
  linux: { program: demoInstaller.program },
} satisfies ProductInstallerDeclaration;

/** The programs of this computer, where `uname` answers as another one does. */
async function pathOf(kernel: 'Darwin' | 'Linux'): Promise<string> {
  const programs = path.join(await roots('installer-uname-'), 'bin');
  await mkdir(programs);
  const put = (name: string, body: string) =>
    writeFileExactMode(path.join(programs, name), `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
  await put('uname', `if [ "$1" = -s ]; then echo ${kernel}; else echo x86_64; fi`);
  await put('sysctl', 'echo 0');
  await put('ldd', 'echo "ldd (GNU libc) 2.39"');
  return `${programs}:${SYSTEM_PATH}`;
}

describe('a product that is another on a Mac and on Linux', () => {
  test('one release and one install.sh give each system its own', async () => {
    const release = await commonRelease(
      path.join(await roots('installer-mixed-'), 'release'),
      '1.0.0',
      mixed,
    );
    const [mac, linux] = await Promise.all([
      installerMachine({ PATH: await pathOf('Darwin') }),
      installerMachine({ PATH: await pathOf('Linux') }),
    ]);
    for (const [system, machine] of [
      ['darwin', mac],
      ['linux', linux],
    ] as const) {
      expect(await machine.install(release)).toMatchObject({ exitCode: 0 });
      const command = machine.file(`.local/bin/${product.command[system]}`);
      expect(await readdir(path.dirname(command))).toEqual([product.command[system]]);
      expect((await machine.run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
    }
    const settled = (machine: typeof mac) => machine.read('calls').catch(() => 'nothing');
    expect(await settled(mac)).toBe('settle 1.0.0');
    expect(await settled(linux)).toBe('nothing');
    const unpacked = '.local/share/demo-tool/program/current/version';
    expect(await mac.read(unpacked)).toBe('1.0.0');
    expect(await linux.read(unpacked).catch(() => 'nothing')).toBe('nothing');

    const manifest: { assets: { name: string; kind: string }[] } = JSON.parse(
      await readFile(path.join(release, 'manifest.json'), 'utf8'),
    );
    expect(
      manifest.assets.map(({ name, kind }) => `${kind} ${name}`).sort(),
    ).toMatchObject([
      'archive demo-tool-1.0.0-darwin-arm64.tar.gz',
      'archive demo-tool-1.0.0-darwin-x64.tar.gz',
      expect.stringContaining('install.sh'),
      'licenses licenses.txt',
      'program demo-tool-linux-arm64',
      'program demo-tool-linux-x64',
    ]);
  });

  test('it passes the proof of the family on this computer', async () => {
    const root = await roots('installer-mixed-proof-');
    const [folder, olderFolder] = await Promise.all([
      commonRelease(path.join(root, 'newer'), '1.1.0', mixed),
      commonRelease(path.join(root, 'older'), '1.0.0', mixed),
    ]);
    const proof = await proveProductInstaller({
      product,
      folder,
      olderFolder,
    });
    expect(proof.checks.filter(({ outcome }) => outcome !== 'passed')).toEqual([]);
  });

  test('what a system says itself is used there, and the common field elsewhere', () => {
    const script = renderProductInstaller({
      ...demoArchiveInstaller,
      setup: ['setup'],
      linux: { setup: ['setup', '--linux'], settle: ['service', 'follow'] },
    });
    const branch = (name: string) =>
      script.split(`    ${name}-*)\n`)[1]?.split(';;')[0]?.replaceAll(/^ +/gm, '');
    expect(branch('darwin')).toContain("settle='install --settle'\n");
    expect(branch('darwin')).toContain("setup='setup'\n");
    expect(branch('linux')).toContain("settle='service follow'\n");
    expect(branch('linux')).toContain("setup='setup --linux'\n");
    expect(branch('linux')).toContain("entry='bin/demo-tool'\n");
  });

  test('parts that are no release are refused with their system', () => {
    const refused = (change: Partial<ProductInstallerDeclaration>) => () =>
      renderProductInstaller({ ...mixed, ...change });
    expect(
      refused({
        product: { ...product, command: { darwin: 'demo', linux: '/bin/demo' } },
      }),
    ).toThrow('without a path');
    expect(refused({ linux: {} })).toThrow('names no program for this system');
    expect(refused({ linux: {} })).toThrow('linux.program');
    expect(refused({ linux: { program: '{system}.tgz' } })).toThrow('linux.entry');
    expect(
      refused(
        JSON.parse(
          JSON.stringify({ linux: { program: demoInstaller.program, bun: '1.4.5' } }),
        ),
      ),
    ).toThrow('linux.bun');
    expect(refused({ systems: ['linux-x64'] })).toThrow(
      'systems names none of these systems',
    );
  });
});
