import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NODE_ROOT_ENVIRONMENT } from '../../packages/sdk/src/node-target-root.ts';
import { packSdkArtifact } from './pack-sdk-artifact.ts';
import {
  archiveManifest,
  type PackageRegistry,
  type PackedArchive,
} from './package-registry.ts';
import { requireProcess, runProcess } from './run-process.ts';

/**
 * A project as a consumer has it: the packed DevKit archive the release ships, installed by
 * `bun install` from a registry under an exact pin, with a `bun.lock` that records its integrity,
 * and the project's own files beside it. What a consumer runs is then the `node_modules/.bin`
 * entry of that installation, a process of its own in the project's directory.
 *
 * The registry is a loopback one (`package-registry.ts`) that serves the archives it is given
 * under their own name and version, and passes every other request to the public registry
 * unchanged, so the project's other dependencies are the real ones and the DevKit is the bytes the
 * release ships rather than a stand-in package.
 */

const REPOSITORY = path.resolve(import.meta.dir, '../..');
const INSTALL_TIMEOUT_MS = 180_000;

/** The archive the run prepared (`packSdkArtifact`), copied under `directory`. */
export async function packedDevkit(directory: string): Promise<PackedArchive> {
  const packed = await packSdkArtifact(path.join(REPOSITORY, 'packages/sdk'), directory);
  const manifest = await archiveManifest(packed.archivePath);
  return {
    archivePath: packed.archivePath,
    name: manifest.name,
    version: manifest.version,
  };
}

/**
 * The same archive under another version: every byte as packed except the version its manifest
 * declares. It stands for a second release installed beside the first, for what two installations
 * of two versions do to each other; it is not a release of other code.
 */
export async function relabelledArchive(
  archive: PackedArchive,
  version: string,
  directory: string,
): Promise<PackedArchive> {
  const unpacked = path.join(directory, `unpacked-${version}`);
  await mkdir(unpacked, { recursive: true });
  await requireProcess(['tar', '-xzf', archive.archivePath, '-C', unpacked], unpacked);
  const manifestFile = path.join(unpacked, 'package/package.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(manifestFile, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  const archivePath = path.join(directory, `${archive.name}-${version}.tgz`);
  await requireProcess(['tar', '-czf', archivePath, '-C', unpacked, 'package'], unpacked);
  await rm(unpacked, { recursive: true, force: true });
  return { archivePath, name: archive.name, version };
}

/**
 * Write `files` under `directory` (a path relative to it, its text) and install the dependencies
 * their manifests declare from `registry`, in each of `installRoots` (relative; the project root
 * by default) — a project that installs its release engine apart from the application has two.
 */
export async function installConsumer(input: {
  directory: string;
  registry: PackageRegistry;
  files: Readonly<Record<string, string>>;
  installRoots?: readonly string[];
}): Promise<string> {
  for (const [relative, text] of Object.entries(input.files)) {
    const file = path.join(input.directory, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  for (const root of input.installRoots ?? ['.'])
    await installFromRegistry(
      ['bun', 'install', '--ignore-scripts', '--prefer-offline', '--backend', 'copyfile'],
      path.join(input.directory, root),
      input.registry,
    );
  return input.directory;
}

/**
 * Run a `bun` installation whose registry is `registry`. A failure names first why the registry
 * could not pass a request on, when that is why, before what `bun` printed.
 */
export async function installFromRegistry(
  argv: readonly [string, ...string[]],
  cwd: string,
  registry: PackageRegistry,
): Promise<void> {
  const result = await runProcess(argv, cwd, {
    environmentWith: { NPM_CONFIG_REGISTRY: `${registry.url}/` },
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if (result.exitCode === 0) return;
  const unreachable = registry.upstreamFailure();
  throw new Error(
    `${unreachable === null ? '' : `${unreachable}\n`}${argv.join(' ')} in ${cwd} exited ${result.exitCode}\n${result.stderr}`,
  );
}

/** A consumer's `node_modules/.bin` entry for `command`, as its package scripts run it. */
export function consumerBin(directory: string, command: string): string {
  return path.join(directory, 'node_modules/.bin', command);
}

/**
 * The whole environment a consumer's command runs with: the runner's `PATH`, so the same `bun`
 * answers, and an account of the operating system's naming (`id -un`, never `$USER`) whose home is
 * `home`, on the node `nodeRoot`, both directories of the test's own. Nothing else of the runner's
 * environment reaches the
 * command, so what it reads does not depend on who runs the test: a gate account's fresh home, root's
 * configured one and an operator's are the same home here, and no machine's run envelope or stand
 * defaults are read. `ownerTimeZone` writes the account's
 * owner file (`~/.config/devkit/owner.json`) into that home, as an operator's account has it.
 */
export async function consumerEnvironment(input: {
  home: string;
  /** The node the command runs on: a directory of the test's own, never the machine's `/`. */
  nodeRoot: string;
  ownerTimeZone?: string;
  extra?: Readonly<Record<string, string>>;
}): Promise<Record<string, string>> {
  const user = await requireProcess(['id', '-un'], input.home);
  if (input.ownerTimeZone !== undefined) {
    const ownerFile = path.join(input.home, '.config/devkit/owner.json');
    await mkdir(path.dirname(ownerFile), { recursive: true });
    await writeFile(
      ownerFile,
      `${JSON.stringify({ schema: 'devkit-owner/v1', timeZone: input.ownerTimeZone })}\n`,
    );
  }
  const forwarded: Record<string, string> = {};
  for (const key of [
    'DEVKIT_TEST_SCRATCH_OWNED',
    'BUN_RUNTIME_TRANSPILER_CACHE_PATH',
    'BUN_INSTALL_CACHE_DIR',
    'DEVKIT_COMPILER_SLOTS',
    'DEVKIT_COMPILER_THREADS',
    'NO_COLOR',
  ]) {
    const value = Bun.env[key];
    if (value !== undefined && value !== '') forwarded[key] = value;
  }
  return {
    PATH: Bun.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: input.home,
    [NODE_ROOT_ENVIRONMENT]: input.nodeRoot,
    USER: user,
    LOGNAME: user,
    TMPDIR: Bun.env.TMPDIR ?? os.tmpdir(),
    ...forwarded,
    ...input.extra,
  };
}

/** A command's `--json` answer, or an error that shows what the command printed instead. */
export function parseJsonOutput(argv: readonly string[], stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`${argv.join(' ')} printed no JSON document:\n${stdout}`, {
      cause: error,
    });
  }
}
