import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  NODE_MULTICALL_BINARY,
  NODE_MULTICALL_SOURCE,
} from '../../packages/sdk/release/src/host-apps/install.ts';
import { cachedCompilation } from '../../packages/sdk/release/test/fixtures/compiled-binary.ts';
import { fileSha256 } from '../../packages/sdk/src/file-sha256.ts';
import type { PackageRegistry, PackedArchive } from './package-registry.ts';
import { installFromRegistry } from './packed-consumer.ts';
import { requireProcess } from './run-process.ts';

const INSTALL_TIMEOUT_MS = 240_000;

/*
 * The installer's own program, run inside the package root `devkit update` lays out. It is the
 * candidate's `installHostApps`, imported from the installed archive, as the `apps-install`
 * entrypoint calls it; the entrypoint itself is not run because it refuses any account but root,
 * and the gates run their tests as an unprivileged account. With a prebuilt binary it is handed
 * to the installer's `buildBinary` seam, the only step it replaces.
 */
const INSTALLER_PROGRAM = [
  "import { copyFile, realpath, rm } from 'node:fs/promises';",
  "import path from 'node:path';",
  "import { hostAppsPlatformPaths, installHostApps } from 'stitchdevkit/release';",
  'const [targetRoot, homeDirectory, prebuilt] = process.argv.slice(2);',
  "const packageRoot = path.join(process.cwd(), 'node_modules/stitchdevkit');",
  'async function stageBinary(source: string, output: string) {',
  '  await rm(output, { force: true });',
  '  await copyFile(source, output);',
  '}',
  'await installHostApps({',
  '  packageRoot,',
  '  targetRoot,',
  '  homeDirectory,',
  "  nodeId: 'packed-node',",
  '  ...(prebuilt ? { buildBinary: (_entrypoint, output) => stageBinary(prebuilt, output) } : {}),',
  '});',
  'const paths = hostAppsPlatformPaths({ platform: process.platform, targetRoot, homeDirectory });',
  'const executable = await realpath(paths.nodeReleaseExecutables.devkit);',
  'console.log(JSON.stringify({ binRoot: paths.binRoot, executable }));',
  'process.exit(0);',
  '',
].join('\n');

const InstalledNodeSchema = z.object({ binRoot: z.string(), executable: z.string() });

/** The environment `devkit update` gives the candidate's installer (`nodeUpdateChildEnvironment`). */
function installerEnvironment(nodeRoot: string, home: string): Record<string, string> {
  return {
    PATH: [path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(
      ':',
    ),
    DEVKIT_NODE_ROOT: nodeRoot,
    HOME: home,
    TMPDIR: Bun.env.TMPDIR ?? '/tmp',
  };
}

async function installNode(input: {
  packageRoot: string;
  nodeRoot: string;
  prebuilt: string | null;
}): Promise<z.infer<typeof InstalledNodeSchema>> {
  const home = path.join(input.nodeRoot, 'home');
  await mkdir(home, { recursive: true });
  const stdout = await requireProcess(
    [
      process.execPath,
      'install-node.ts',
      input.nodeRoot,
      home,
      ...(input.prebuilt === null ? [] : [input.prebuilt]),
    ],
    input.packageRoot,
    {
      environment: installerEnvironment(input.nodeRoot, home),
      timeoutMs: INSTALL_TIMEOUT_MS,
    },
  );
  return InstalledNodeSchema.parse(JSON.parse(stdout.split('\n').at(-1) ?? ''));
}

/**
 * The node program of a packed archive at `destination`, compiled by the compiler program that archive
 * ships, from its installation at `installedSdkRoot`: once for all the test files of a run, under the
 * archive's digest and the compiling Bun. `onlyRun` as `cachedCompilation` takes it.
 */
export async function packedNodeBinary(input: {
  archivePath: string;
  installedSdkRoot: string;
  destination: string;
  onlyRun?: boolean;
}): Promise<void> {
  const digest = (await fileSha256(input.archivePath)).slice(0, 16);
  await cachedCompilation({
    name: `${NODE_MULTICALL_BINARY}-packed-${digest}-bun-${Bun.version}`,
    destination: input.destination,
    ...(input.onlyRun ? { onlyRun: true } : {}),
    compileInto: async (staged) => {
      await requireProcess(
        [
          process.execPath,
          path.join(
            input.installedSdkRoot,
            'release/src/node/commands/multicall-compile.js',
          ),
          path.join(input.installedSdkRoot, NODE_MULTICALL_SOURCE),
          staged,
        ],
        input.installedSdkRoot,
        { timeoutMs: INSTALL_TIMEOUT_MS },
      );
    },
  });
}

/**
 * A node with `archive` installed the way `devkit update` installs a release: the archive added to
 * a package root of its own (`bun add <archive>`, its dependencies from `registry`), and that
 * installation's installer laying out the node under `root` — the generation directory of the
 * version in the library, the multicall binary compiled by the compiler program it ships, and the
 * command links in the node's bin directory. A consumer reaches `devkit-dev` and `devkit` there,
 * never in its own `node_modules`.
 *
 * The compile is cached under the archive's digest and the compiling Bun, so a run compiles each
 * archive once however many test files ask: the first install compiles through the product's own
 * compiler, and later ones hand that binary to the installer's `buildBinary` seam.
 */
export async function packedNodeCommands(input: {
  archive: PackedArchive;
  registry: PackageRegistry;
  root: string;
  /** Keep one-off synthetic archive builds out of the shared run binary cache. */
  ephemeralCache?: boolean;
}): Promise<{
  nodeRoot: string;
  version: string;
  /** The binary every command link resolves to, in the generation directory of its version. */
  executable: string;
  command: (name: string) => string;
}> {
  const packageRoot = path.join(input.root, 'package');
  const prebuiltDir = path.join(input.root, 'compiled');
  await mkdir(packageRoot, { recursive: true });
  try {
    await writeFile(
      path.join(packageRoot, 'package.json'),
      `${JSON.stringify({ name: 'stitchdevkit-surface-update', private: true })}\n`,
    );
    await installFromRegistry(
      [
        process.execPath,
        'add',
        '--ignore-scripts',
        '--prefer-offline',
        input.archive.archivePath,
      ],
      packageRoot,
      input.registry,
    );
    await writeFile(path.join(packageRoot, 'install-node.ts'), INSTALLER_PROGRAM);
    const nodeRoot = path.join(input.root, 'node');
    if (input.ephemeralCache) {
      const installed = await installNode({ packageRoot, nodeRoot, prebuilt: null });
      return {
        nodeRoot,
        version: input.archive.version,
        executable: installed.executable,
        command: (name) => path.join(installed.binRoot, name),
      };
    }
    const prebuilt = path.join(prebuiltDir, NODE_MULTICALL_BINARY);
    /* The installer copies it into the node: this name of it is only read. */
    await packedNodeBinary({
      archivePath: input.archive.archivePath,
      installedSdkRoot: path.join(packageRoot, 'node_modules/stitchdevkit'),
      destination: prebuilt,
      onlyRun: true,
    });
    const installed = await installNode({ packageRoot, nodeRoot, prebuilt });
    return {
      nodeRoot,
      version: input.archive.version,
      executable: installed.executable,
      command: (name) => path.join(installed.binRoot, name),
    };
  } finally {
    await rm(packageRoot, { recursive: true, force: true });
    await rm(prebuiltDir, { recursive: true, force: true });
  }
}
