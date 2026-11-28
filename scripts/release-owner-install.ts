#!/usr/bin/env bun

import { randomUUID } from 'node:crypto';
import { chmod, readFile, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import {
  commandText,
  mkdirExactMode,
  runFiniteCommand,
  writeFileExactMode,
} from 'stitchdevkit';
import { z } from 'zod';
import {
  type ReclaimedNodeSurface,
  reclaimNodeSurfaces,
} from '../packages/sdk/release/src/host-apps/generations.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';
import { syncInternalReleaseJob } from './release-transaction/operator-install.ts';

/** One `bun build --compile` of an owner command: it prints diagnostics only. */
const COMPILE_TIMEOUT_MS = 10 * 60_000;
const COMPILE_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

const PackageSchema = z.object({ version: ReleaseVersionSchema });
const CommandNameSchema = z.enum([
  'stitchdevkit-release-observation-read',
  'stitchdevkit-release-receipt-read',
  'stitchdevkit-release-log-read',
  'stitchdevkit-release-operator',
]);

/**
 * Every owner command this installer compiles, named once and inspectable.
 *
 * Exported so the suite can judge the declaration itself. A `source` here is a
 * path, and a path can outlive the file it names: when the node read commands
 * were withdrawn, three entries in this list went on pointing at deleted
 * `*-cli.ts` modules and every gate stayed green, because nothing installs
 * owner commands during a gate run and nothing compared the list to the disk.
 */
export const RELEASE_OWNER_COMMAND_SOURCES: ReadonlyArray<{
  name: z.infer<typeof CommandNameSchema>;
  source: string;
}> = [
  {
    name: 'stitchdevkit-release-observation-read',
    source: 'scripts/release-observation-read-cli.ts',
  },
  {
    name: 'stitchdevkit-release-receipt-read',
    source: 'scripts/release-receipt-read-cli.ts',
  },
  {
    name: 'stitchdevkit-release-log-read',
    source: 'scripts/release-log-read-cli.ts',
  },
  {
    name: 'stitchdevkit-release-operator',
    source: 'scripts/release-operator-cli.ts',
  },
];

async function atomicSymlink(target: string, destination: string): Promise<void> {
  await mkdirExactMode(path.dirname(destination), { mode: 0o755, recursive: true });
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  await symlink(target, temporary);
  await rename(temporary, destination);
}

async function assertImmutableVersionRoot(versionRoot: string): Promise<void> {
  for (const command of RELEASE_OWNER_COMMAND_SOURCES) {
    const metadata = await stat(path.join(versionRoot, command.name));
    if (!metadata.isFile() || (metadata.mode & 0o111) === 0) {
      throw new Error(`installed owner command is not executable: ${command.name}`);
    }
  }
}

export async function installReleaseOwnerCommands(input: {
  repositoryRoot: string;
  targetRoot?: string;
  buildBinary?: (source: string, destination: string) => Promise<void>;
}): Promise<{
  schema: 'release-owner-command-install-receipt/v2';
  version: string;
  previousVersion: string | null;
  commands: Record<z.infer<typeof CommandNameSchema>, string>;
  reclaimedGenerations: ReclaimedNodeSurface[];
}> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const targetRoot = path.resolve(input.targetRoot ?? '/');
  const metadata = PackageSchema.parse(
    JSON.parse(await readFile(path.join(repositoryRoot, 'package.json'), 'utf8')),
  );
  const libraryRoot = path.join(
    targetRoot,
    'usr/local/lib/stitchdevkit/release-observation',
  );
  const versionRoot = path.join(libraryRoot, metadata.version);
  const currentLink = path.join(libraryRoot, 'current');
  const previousTarget = await readlink(currentLink).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  const resolvedPreviousTarget = previousTarget
    ? path.resolve(path.dirname(currentLink), previousTarget)
    : null;
  if (resolvedPreviousTarget && path.dirname(resolvedPreviousTarget) !== libraryRoot) {
    throw new Error('installed owner command current link escapes the version root');
  }
  const previousVersion = resolvedPreviousTarget
    ? PackageSchema.shape.version.parse(path.basename(resolvedPreviousTarget))
    : null;
  let versionExists = true;
  try {
    await stat(versionRoot);
  } catch (error) {
    if (!isMissing(error)) throw error;
    versionExists = false;
  }
  if (!versionExists) {
    await mkdirExactMode(libraryRoot, { mode: 0o755, recursive: true });
    const staging = path.join(
      libraryRoot,
      `.${metadata.version}.${randomUUID()}.staging`,
    );
    await mkdirExactMode(staging, { mode: 0o755, recursive: false });
    try {
      for (const command of RELEASE_OWNER_COMMAND_SOURCES) {
        const source = path.join(repositoryRoot, command.source);
        const destination = path.join(staging, command.name);
        if (input.buildBinary) {
          await input.buildBinary(source, destination);
        } else {
          const compiled = await runFiniteCommand({
            argv: [
              process.execPath,
              'build',
              '--compile',
              source,
              '--outfile',
              destination,
            ],
            cwd: repositoryRoot,
            environment: 'ambient',
            descendants: 'terminate-after-leader',
            output: { capture: { maxBytes: COMPILE_OUTPUT_MAX_BYTES } },
            timeoutMs: COMPILE_TIMEOUT_MS,
          });
          if (compiled.exitCode !== 0) {
            throw new Error(
              `owner command compilation failed: ${commandText(compiled, 'stderr', { trim: false })}`,
            );
          }
        }
        await chmod(destination, 0o755);
      }
      await writeFileExactMode(
        path.join(staging, 'installation.json'),
        `${JSON.stringify({ schema: 'release-owner-command-set/v1', version: metadata.version })}\n`,
        { mode: 0o644 },
      );
      await rename(staging, versionRoot);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }
  await assertImmutableVersionRoot(versionRoot);
  await atomicSymlink(versionRoot, currentLink);
  const commands = Object.fromEntries(
    await Promise.all(
      RELEASE_OWNER_COMMAND_SOURCES.map(async (command) => {
        const destination = path.join(targetRoot, 'usr/local/bin', command.name);
        await atomicSymlink(path.join(libraryRoot, 'current', command.name), destination);
        return [command.name, destination];
      }),
    ),
  );
  const reclaimedGenerations = await reclaimNodeSurfaces({ libraryRoot });
  return {
    schema: 'release-owner-command-install-receipt/v2',
    version: metadata.version,
    previousVersion,
    commands: z.record(CommandNameSchema, z.string()).parse(commands),
    reclaimedGenerations,
  };
}

if (import.meta.main) {
  if (Bun.argv.length !== 2) throw new Error('Usage: bun run release:owner-install');
  if (process.getuid?.() !== 0) {
    throw new Error('release:owner-install requires the host root privilege boundary');
  }
  const receipt = await installReleaseOwnerCommands({
    repositoryRoot: path.resolve(import.meta.dir, '..'),
  });
  await syncInternalReleaseJob();
  console.log(JSON.stringify(receipt));
}
