import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ProductInstallerDeclaration,
  proveProductInstaller,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  commonRelease,
  DEMO_NOTES,
  demoArchiveInstaller,
  demoData,
  demoInstaller,
  packArchive,
} from './fixtures/installable-common.ts';
import { demoPrivateKey, demoProduct } from './fixtures/installable-demo.ts';
import { installerMachine } from './fixtures/installer-machine.ts';

const roots = temporaryRoots();

/** Prove the common `install.sh` of a declaration, after `change` of the release to prove. */
async function prove(
  declaration: ProductInstallerDeclaration,
  change: (folder: string) => Promise<void> = async () => {},
) {
  const root = await roots('installer-proof-');
  const [folder, olderFolder] = await Promise.all([
    commonRelease(path.join(root, 'newer'), '1.1.0', declaration),
    commonRelease(path.join(root, 'older'), '1.0.0', declaration),
  ]);
  await change(folder);
  return await proveProductInstaller({
    product: demoProduct,
    installer: declaration,
    folder,
    olderFolder,
  });
}

/** An installer that does not keep the command from before the first archive. */
const forgetEarlierCommand = (folder: string) =>
  changeScript(folder, /'' *\) ln -P "\$target" [^\n]*; return ;;/, "'') return ;;");

/** An installer that brings back the program and leaves the data as the failed version made them. */
const forgetData = (folder: string) =>
  changeScript(folder, /\n {2}put_data_back\n/, '\n');

async function changeScript(folder: string, from: RegExp, to: string): Promise<void> {
  const script = path.join(folder, 'install.sh');
  const text = await readFile(script, 'utf8');
  const forgetful = text.replace(from, to);
  expect(forgetful).not.toBe(text);
  const { assets } = JSON.parse(
    await readFile(path.join(folder, 'manifest.json'), 'utf8'),
  );
  await writeFile(script, forgetful);
  await sealInstallableRelease({
    folder,
    product: demoProduct,
    release: { version: '1.1.0', assets },
    privateKeys: [demoPrivateKey],
  });
}

/* Side by side: a proof waits far more than it computes. */
test('install.sh of one program, an archive, and StitchKit createProductPause passes every check, and is red on regressions', async () => {
  const [program, archive, forgetful, careless, productPause] = await Promise.all([
    prove({ ...demoInstaller, ...demoData }),
    prove({ ...demoArchiveInstaller, ...demoData }),
    prove(demoArchiveInstaller, forgetEarlierCommand),
    prove({ ...demoInstaller, ...demoData }, forgetData),
    proveWithProductPause(),
  ]);
  for (const proof of [program, archive, productPause]) {
    expect(proof.checks.filter(({ outcome }) => outcome !== 'passed')).toEqual([]);
    expect(proof.ok).toBe(true);
    expect(proof.checks.find(({ id }) => id === 'changed-data')?.detail).toBe(
      `1.1.0 changed ${DEMO_NOTES} and did not start; 1.0.0 is back with its own`,
    );
  }
  expect(careless.checks.filter(({ outcome }) => outcome !== 'passed')).toEqual([
    expect.objectContaining({
      id: 'changed-data',
      detail: `${DEMO_NOTES} is still what 1.1.0 made of it`,
    }),
  ]);
  expect(forgetful.checks.filter(({ outcome }) => outcome !== 'passed')).toEqual([
    expect.objectContaining({
      id: 'return',
      detail:
        'exit 2: No previous version of Demo Tool is kept here. Nothing was changed.',
    }),
  ]);
});

/** A demo program whose `pause` and `resume` run StitchKit's `createProductPause` + `servicePart`. */
async function releaseWithProductPause(folder: string, version: string) {
  const declaration = {
    ...demoInstaller,
    ...demoData,
  } satisfies ProductInstallerDeclaration;
  const serviceHost = fileURLToPath(import.meta.resolve('stitchkit/service-host'));
  const script = `import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createProductPause, servicePart } from ${JSON.stringify(serviceHost)};

const VERSION = ${JSON.stringify(version)};
const home = process.env.HOME ?? '';
const serviceFile = path.join(home, 'service');
const stoppedFile = path.join(home, 'stopped');
const pauseFile = path.join(home, '.local/share/demo-tool/pause-record.json');
const command = process.argv[2];

const service = {
  async status() {
    const installed = existsSync(serviceFile) || existsSync(stoppedFile);
    const stopped = !existsSync(serviceFile) && existsSync(stoppedFile);
    return { installed, stopped };
  },
  async stop() {
    await rm(serviceFile, { force: true });
    await writeFile(stoppedFile, VERSION);
  },
  async restart() {
    const installed = Bun.spawnSync([path.join(home, '.local/bin/demo-tool'), '--version'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const active = new TextDecoder().decode(installed.stdout).trim().split(' ').at(-1) || VERSION;
    await rm(stoppedFile, { force: true });
    await writeFile(serviceFile, active);
  },
};

const pause = createProductPause({
  file: pauseFile,
  parts: { service: servicePart(service) },
});

if (command === 'pause') {
  await mkdir(path.dirname(pauseFile), { recursive: true });
  await pause.pause();
} else if (command === 'resume') {
  await pause.resume();
}
`;
  const scriptFile = path.join(folder, 'demo-tool-entry.mjs');
  await mkdir(folder, { recursive: true });
  await writeFile(scriptFile, script);
  /* Handle version/status/settle in POSIX sh so only pause/resume pay Bun startup cost. */
  const wrapper = `#!/bin/sh
VERSION=${version}
case "$1" in
  --version) echo "demo-tool $VERSION" ;;
  status)
    if [ -e "$HOME/service" ]; then
      read -r runs <"$HOME/service"
      printf '{"tool":"demo-tool","version":"%s","daemonVersion":"%s","configured":false,"daemonState":"running","update":null}\\n' "$VERSION" "$runs"
    else
      printf '{"tool":"demo-tool","version":"%s","daemonVersion":null,"configured":false,"daemonState":"stopped","update":null}\\n' "$VERSION"
    fi ;;
  install)
    mkdir -p "$HOME/.local/share/demo-tool"
    if [ ! -e "$HOME/stopped" ] && [ ! -e "$HOME/.local/share/demo-tool/pause-record.json" ]; then
      printf '%s\\n' "$VERSION" >"$HOME/service"
    fi ;;
  pause|resume)
    exec ${JSON.stringify(process.execPath)} --no-env-file --config=/dev/null ${JSON.stringify(scriptFile)} "$@" ;;
esac
`;
  for (const system of declaration.systems) {
    const file = path.join(folder, `demo-tool-${system}`);
    await writeFile(file, wrapper);
    await chmod(file, 0o755);
  }
  await writeFile(path.join(folder, 'licenses.txt'), 'the licenses\n');
  await sealInstallableRelease({
    folder,
    installer: declaration,
    release: {
      version,
      assets: [
        { name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' },
        { name: 'demo-tool-entry.mjs', platform: 'any', arch: 'any', kind: 'source' },
      ],
    },
    privateKeys: [demoPrivateKey],
  });
  return { folder, declaration };
}

async function proveWithProductPause() {
  const root = await roots('installer-proof-product-pause-');
  const [{ folder: olderFolder, declaration }, { folder }] = await Promise.all([
    releaseWithProductPause(path.join(root, 'older'), '1.0.0'),
    releaseWithProductPause(path.join(root, 'newer'), '1.1.0'),
  ]);
  const [proof, machine] = await Promise.all([
    proveProductInstaller({
      product: demoProduct,
      installer: declaration,
      folder,
      olderFolder,
    }),
    installerMachine(),
  ]);
  /* Owner-stopped negative control: update must keep the service stopped and leave no pause record behind. */
  expect(await machine.install(olderFolder)).toMatchObject({ exitCode: 0 });
  expect(await machine.read('service')).toBe('1.0.0');
  await writeFile(machine.file('stopped'), 'owner');
  await writeFile(machine.file(DEMO_NOTES), '1.0.0\n');
  await rm(machine.file('service'));
  expect(await machine.install(folder)).toMatchObject({ exitCode: 0 });
  expect(await Bun.file(machine.file('service')).exists()).toBe(false);
  expect(
    await Bun.file(machine.file('.local/share/demo-tool/pause-record.json')).exists(),
  ).toBe(false);
  return proof;
}

/** A dual-binary archive where `bin/demo-tool` invokes sibling `bin/demo-tool-guard` on every command. */
async function dualBinaryArchiveRelease(folder: string, version: string) {
  const declaration = {
    ...demoArchiveInstaller,
    ...demoData,
  } satisfies ProductInstallerDeclaration;
  const tree = path.join(folder, 'tree');
  await mkdir(path.join(tree, 'bin'), { recursive: true });
  const guard = `#!/bin/sh
if [ "$1" = "--guard-version" ]; then
  echo "${version}"
  exit 0
fi
exit 1
`;
  const main = `#!/bin/sh
SELF=$0
[ ! -L "$SELF" ] || SELF=$(readlink "$SELF")
BIN_DIR=\${SELF%/*}
GUARD="$BIN_DIR/demo-tool-guard"
[ -x "$GUARD" ] || { echo "missing sibling guard: $GUARD" >&2; exit 1; }
VERSION=$("$GUARD" --guard-version) || { echo "sibling guard failed" >&2; exit 1; }
case "$1" in
  --version) echo "demo-tool $VERSION" ;;
  status)
    printf '{"tool":"demo-tool","version":"%s","daemonVersion":null,"configured":false,"daemonState":"not-applicable","update":null}\\n' "$VERSION" ;;
  install)
    notes="$HOME/.local/share/demo-tool/notes.db"
    if [ -e "$HOME/migrates-$VERSION" ]; then echo "$VERSION" >"$notes"; echo "$VERSION" >"$notes-wal"; fi
    if [ -e "$HOME/refuses-$VERSION" ]; then echo "The port is taken." >&2; exit 1; fi
    [ -e "$HOME/paused" ] || echo "$VERSION" >"$HOME/service" ;;
  pause)
    [ ! -e "$HOME/service" ] || mv "$HOME/service" "$HOME/paused" ;;
  resume)
    [ -e "$HOME/paused" ] || exit 0
    installed=$("$HOME/.local/bin/demo-tool" --version)
    installed=\${installed#* }
    echo "$installed" >"$HOME/service"
    rm "$HOME/paused" ;;
esac
`;
  await writeFile(path.join(tree, 'bin/demo-tool-guard'), guard);
  await chmod(path.join(tree, 'bin/demo-tool-guard'), 0o755);
  await writeFile(path.join(tree, 'bin/demo-tool'), main);
  await chmod(path.join(tree, 'bin/demo-tool'), 0o755);
  for (const system of declaration.systems) {
    await packArchive(path.join(folder, `demo-tool-${version}-${system}.tar.gz`), tree, [
      'bin',
    ]);
  }
  await rm(tree, { recursive: true });
  await writeFile(path.join(folder, 'licenses.txt'), 'the licenses\n');
  await sealInstallableRelease({
    folder,
    installer: declaration,
    release: {
      version,
      assets: [{ name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' }],
    },
    privateKeys: [demoPrivateKey],
  });
  return declaration;
}

test('proveProductInstaller passes all checks for a tar.gz archive with two sibling executables', async () => {
  const root = await roots('installer-proof-dual-binary-');
  const olderFolder = path.join(root, 'older');
  const folder = path.join(root, 'newer');
  const [declaration] = await Promise.all([
    dualBinaryArchiveRelease(olderFolder, '1.0.0'),
    dualBinaryArchiveRelease(folder, '1.1.0'),
  ]);
  const proof = await proveProductInstaller({
    product: demoProduct,
    installer: declaration,
    folder,
    olderFolder,
  });
  expect(proof.checks.filter(({ outcome }) => outcome !== 'passed')).toEqual([]);
  expect(proof.ok).toBe(true);
});
