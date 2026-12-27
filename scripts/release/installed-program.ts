import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, cp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit/fs';
import type { ProductInstallerDeclaration } from 'stitchdevkit/release/installable';
import {
  ambientEnvironmentWithoutInspector,
  requireExitZero,
  runFiniteCommand,
} from '../../packages/sdk/src/command.ts';
import { lstatOrNull } from '../../packages/sdk/src/fs-presence.ts';
import { libraryTreeDigests } from '../../packages/sdk/src/package-library-files.ts';
import {
  buildOnceUnderHold,
  publishByRename,
} from '../../packages/sdk/src/process-hold.ts';
import { product } from '../../packages/sdk/src/product-entry.ts';

/**
 * DevKit as a person installs it with one command: the one program a node runs too, compiled for each system from the
 * built package. The npm package stays what a project and the update of a node take.
 */
export const INSTALLED_SYSTEMS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
] as const;
export type InstalledSystem = (typeof INSTALLED_SYSTEMS)[number];

/** The system of this computer. */
export function installedSystemHere(): InstalledSystem {
  const here = INSTALLED_SYSTEMS.find(
    (system) => system === `${process.platform}-${process.arch}`,
  );
  if (here === undefined) throw new Error('DevKit has no program for this computer');
  return here;
}

/** The program inside its archive. An archive, because it is less than half of the program to download. */
const PROGRAM = 'devkit';

/** The archive of the program for one system in a release. */
export const installedProgramName = (version: string, system: InstalledSystem) =>
  `devkit-${version}-${system}.tgz`;

/** What DevKit says to the common installer. */
export function devkitInstaller(publicKeys: Record<string, string> = product.publicKeys) {
  return {
    product: { ...product, publicKeys },
    systems: [...INSTALLED_SYSTEMS],
    program: 'devkit-{version}-{system}.tgz',
    entry: PROGRAM,
    settle: ['apps-install', '--register-program'],
    // Earlier releases do not know `apps-install --register-program`, so `--previous` settles them with `--version`.
    settleEarlier: ['--version'],
  } satisfies ProductInstallerDeclaration;
}

const BLOCK = 512;

/**
 * A gzipped tar of one program whose bytes depend on nothing but it and the moment given. `Bun.Archive` writes the
 * time of the call into the header, so two builds of one commit would be two releases, and no right to run the file.
 */
export async function packProgram(
  program: Uint8Array,
  at: Date,
): Promise<Uint8Array<ArrayBuffer>> {
  const tar = Buffer.from(await new Bun.Archive({ [PROGRAM]: program }).bytes());
  const octal = (value: number, digits: number) =>
    value.toString(8).padStart(digits, '0');
  tar.write(`${octal(0o755, 7)}\0`, 100, 'latin1');
  tar.write(`${octal(Math.floor(at.getTime() / 1000), 11)}\0`, 136, 'latin1');
  /* The checksum counts its own eight bytes as spaces. */
  tar.fill(' ', 148, 156);
  const sum = tar.subarray(0, BLOCK).reduce((all, byte) => all + byte, 0);
  tar.write(`${octal(sum, 6)}\0 `, 148, 'latin1');
  return Bun.gzipSync(tar);
}

/**
 * The built package in a folder with its production dependencies in the versions of `bun.lock`: what a node has when
 * it compiles its program. An optional peer, such as Biome, is the project's own and is left out.
 */
async function installedPackage(input: {
  readonly repositoryRoot: string;
  readonly packageDir: string;
  readonly workRoot: string;
}): Promise<string> {
  const { repositoryRoot, workRoot } = input;
  await mkdir(path.join(workRoot, 'packages/sdk'), { recursive: true });
  for (const file of ['package.json', 'bun.lock', 'packages/sdk/package.json'])
    await copyFile(path.join(repositoryRoot, file), path.join(workRoot, file));
  const installed = await runFiniteCommand({
    argv: [
      'bun',
      'install',
      '--frozen-lockfile',
      '--production',
      '--omit=peer',
      '--ignore-scripts',
      '--linker=hoisted',
      '--filter=./packages/sdk',
    ],
    cwd: workRoot,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 120_000,
  });
  requireExitZero(installed, 'dependencies of the DevKit program');
  const root = path.join(workRoot, 'package');
  await cp(input.packageDir, root, { recursive: true });
  return root;
}

const INSTALLED_PROGRAM_CACHE_HOLD_LIMIT_MS = 10 * 60_000;

async function installedProgramInputsDigest(input: {
  readonly repositoryRoot: string;
  readonly packageDir: string;
  readonly version: string;
  readonly builtAt: string;
}): Promise<string> {
  const [digests, builder, rootManifest, lockfile, sdkManifest] = await Promise.all([
    libraryTreeDigests(input.packageDir),
    readFile(import.meta.path),
    readFile(path.join(input.repositoryRoot, 'package.json')),
    readFile(path.join(input.repositoryRoot, 'bun.lock')),
    readFile(path.join(input.repositoryRoot, 'packages/sdk/package.json')),
  ]);
  const hash = createHash('sha256');
  const part = (label: string, value: string | Uint8Array) => {
    hash.update(`${label}\0`);
    hash.update(value);
    hash.update('\0');
  };
  part('format', 'installed-program-v1');
  part('bun-version', Bun.version);
  part('version', input.version);
  part('built-at', input.builtAt);
  part('builder', builder);
  part('root-manifest', rootManifest);
  part('lockfile', lockfile);
  part('sdk-manifest', sdkManifest);
  for (const [file, digest] of [...digests].sort(([a], [b]) => a.localeCompare(b)))
    part(`pkg:${file}`, digest);
  return hash.digest('hex');
}

async function compileAndPackSystem(input: {
  readonly root: string;
  readonly workRoot: string;
  readonly system: InstalledSystem;
  readonly builtAt: string;
  readonly destination: string;
}): Promise<void> {
  const commands = path.join(input.root, 'release/src/node/commands');
  /* The name of the file is inside the program, so it is the same for every system. */
  const program = path.join(input.workRoot, input.system, PROGRAM);
  await mkdir(path.dirname(program), { recursive: true });
  const compiled = await runFiniteCommand({
    argv: [
      process.execPath,
      path.join(commands, 'multicall-compile.js'),
      path.join(commands, 'multicall-cli.js'),
      program,
      input.system,
    ],
    cwd: input.root,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1024 * 1024 } },
    timeoutMs: 300_000,
  });
  requireExitZero(compiled, `the DevKit program for ${input.system}`);
  await writeFileExactMode(
    input.destination,
    await packProgram(await Bun.file(program).bytes(), new Date(input.builtAt)),
    { mode: 0o644 },
  );
}

/** Write the archive of every system into the folder of the release. */
export async function packInstalledProgram(input: {
  readonly repositoryRoot: string;
  /** The built package, as npm gets it. */
  readonly packageDir: string;
  readonly releaseDir: string;
  /** A folder of this build, for the dependencies and the programs. */
  readonly workRoot: string;
  readonly version: string;
  readonly builtAt: string;
  readonly systems: readonly InstalledSystem[];
  /** Optional run cache; null or omitted compiles and packs cold. */
  readonly cacheRoot?: string | null;
}): Promise<void> {
  if (input.cacheRoot === null || input.cacheRoot === undefined) {
    const root = await installedPackage(input);
    await Promise.all(
      input.systems.map((system) =>
        compileAndPackSystem({
          root,
          workRoot: input.workRoot,
          system,
          builtAt: input.builtAt,
          destination: path.join(
            input.releaseDir,
            installedProgramName(input.version, system),
          ),
        }),
      ),
    );
    return;
  }
  const cacheDir = path.join(input.cacheRoot, 'installed-program');
  await mkdir(cacheDir, { recursive: true });
  const inputsDigest = await installedProgramInputsDigest(input);
  let preparedRoot: Promise<string> | null = null;
  const ensureRoot = () => (preparedRoot ??= installedPackage(input));
  await Promise.all(
    input.systems.map(async (system) => {
      const archiveName = installedProgramName(input.version, system);
      const destination = path.join(input.releaseDir, archiveName);
      const key = createHash('sha256')
        .update(`${inputsDigest}\0${system}`)
        .digest('hex')
        .slice(0, 24);
      const cached = path.join(cacheDir, `${archiveName}-${key}`);
      const hold = `${cached}.hold`;
      await buildOnceUnderHold({
        hold,
        reuse: async () => {
          if (!(await lstatOrNull(cached))?.isFile()) return false;
          await copyFile(cached, destination);
          await chmod(destination, 0o644);
          return true;
        },
        build: async () => {
          const staging = `${cached}.preparing-${process.pid}-${randomUUID()}`;
          try {
            await compileAndPackSystem({
              root: await ensureRoot(),
              workRoot: input.workRoot,
              system,
              builtAt: input.builtAt,
              destination: staging,
            });
            await publishByRename(staging, cached);
          } catch (error) {
            await rm(staging, { force: true });
            throw error;
          }
          await copyFile(cached, destination);
          await chmod(destination, 0o644);
        },
        holdLimitMs: INSTALLED_PROGRAM_CACHE_HOLD_LIMIT_MS,
        expired: (holder) =>
          new Error(
            `installed-program-cache-hold-expired: ${hold} is held by ${holder ?? 'a process that named no pid'}`,
          ),
      });
    }),
  );
}
