import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../../src/command.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import {
  lstatOrNull,
  readDirentsOrEmpty,
  readlinkOrNull,
} from '../../../../src/fs-presence.ts';
import { isVirtualPackageRoot } from '../../../../src/package-root.ts';
import { NODE_COMMANDS } from '../../node/commands/commands.ts';
import {
  INTERNAL_NODE_MULTICALL_COMMAND,
  NODE_WORKLOAD_GUARD_COMMAND,
} from '../../node/commands/multicall-commands.ts';
import { isNodeGenerationName } from '../../node/update/dev-build.ts';
import { NodeUpdateRefusal } from '../../node/update/refusal.ts';
import type { HostAppsInstallInput, HostAppsPaths, SurfaceBinary } from './contract.ts';

/** How long the node's executable may take to compile. */
const COMPILE_TIMEOUT_MS = 13 * 60_000;
const COMPILE_OUTPUT_BYTES = 2 * 1024 ** 2;

/**
 * `devkit` is a link into this library or it is somebody else's.
 *
 * An existing entry that is not a symlink into the library's own `devkit`, or no entry path at
 * all, stops the install before anything is written: the command would replace what another
 * owner put there.
 */
export async function assertDevkitEntryOwned(paths: HostAppsPaths): Promise<void> {
  const devkitEntry = paths.nodeReleaseExecutables.devkit;
  if (!devkitEntry) throw new NodeUpdateRefusal('command-path-missing');
  const existing = await lstatOrNull(devkitEntry);
  if (!existing) return;
  const target = existing.isSymbolicLink()
    ? path.resolve(path.dirname(devkitEntry), await readlink(devkitEntry))
    : null;
  if (
    target === null ||
    !target.startsWith(`${paths.libraryRoot}${path.sep}`) ||
    path.basename(target) !== 'devkit'
  )
    throw new NodeUpdateRefusal('command-conflict', {
      note: 'devkit belongs to another owner',
    });
}

/**
 * The links in the bin directory that an earlier generation installed for commands this one
 * no longer has. A link is retired only when it resolves, through exactly one generation
 * directory of this library, to a link naming the node's multicall binary: anything else in
 * the directory belongs to somebody else.
 */
export async function retiredManagedCommandLinks(input: {
  libraryRoot: string;
  binRoot: string;
  currentCommands: ReadonlySet<string>;
  multicallBinary: string;
}): Promise<string[]> {
  const retired: string[] = [];
  for (const entry of await readDirentsOrEmpty(input.binRoot)) {
    if (!entry.isSymbolicLink() || input.currentCommands.has(entry.name)) continue;
    const installedLink = path.join(input.binRoot, entry.name);
    const installedTarget = await readlinkOrNull(installedLink);
    if (!installedTarget) continue;
    const relative = path.relative(
      input.libraryRoot,
      path.resolve(input.binRoot, installedTarget),
    );
    const parts = relative.split(path.sep);
    if (parts.length !== 2 || !isNodeGenerationName(parts[0] ?? '')) continue;
    const managedTarget = path.join(input.libraryRoot, parts[0] ?? '', parts[1] ?? '');
    if ((await readlinkOrNull(managedTarget)) !== input.multicallBinary) continue;
    retired.push(installedLink);
  }
  return retired.sort();
}

/** The command names this generation keeps in the bin directory. */
export function currentCommandNames(): Set<string> {
  return new Set(['apps', ...Object.values(NODE_COMMANDS).map((entry) => entry.command)]);
}

/**
 * Writes the node's program to `output`: compiled from `entrypoint`, through the caller's builder or the node's own
 * compiler program. An installation asked for by the compiled program itself has nothing to compile: that program is
 * the one the node runs, so it is copied.
 */
async function compileBinary(
  installer: HostAppsInstallInput,
  surface: SurfaceBinary,
  entrypoint: string,
  output: string,
): Promise<void> {
  if (installer.buildBinary) {
    await installer.buildBinary(entrypoint, output);
    return;
  }
  if (isVirtualPackageRoot(installer.packageRoot)) {
    await copyFile(process.execPath, output, constants.COPYFILE_FICLONE);
    return;
  }
  const built = await runFiniteCommand({
    argv: [
      process.execPath,
      Bun.resolveSync(surface.compiler, installer.packageRoot),
      Bun.resolveSync(entrypoint, installer.packageRoot),
      output,
    ],
    cwd: installer.packageRoot,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: COMPILE_OUTPUT_BYTES } },
    timeoutMs: COMPILE_TIMEOUT_MS,
    ...(installer.signal ? { signal: installer.signal } : {}),
  });
  if (built.exitCode !== 0)
    throw new Error(
      `apps compilation failed: ${commandText(built, 'stderr', { trim: false })}`,
    );
}

/**
 * Builds the generation directory of `version` unless it already exists.
 *
 * The binary and one link per command are laid out in a staging directory next to the final
 * one and moved into place by a single rename, so a generation is either complete or absent. A
 * failure removes the staging directory.
 */
export async function ensureGenerationBinary(input: {
  installer: HostAppsInstallInput;
  surface: SurfaceBinary;
  libraryRoot: string;
  version: string;
  versionRoot: string;
  executable: string;
}): Promise<void> {
  const { installer, surface, libraryRoot, version, versionRoot } = input;
  if (await Bun.file(input.executable).exists()) return;
  await mkdirExactMode(libraryRoot, { mode: 0o755, recursive: true });
  const staging = path.join(libraryRoot, `.${version}.${randomUUID()}.staging`);
  await mkdirExactMode(staging, { mode: 0o755, recursive: false });
  try {
    const stagedBinary = path.join(staging, surface.binary);
    await compileBinary(
      installer,
      surface,
      path.join(installer.packageRoot, surface.source),
      stagedBinary,
    );
    await chmod(stagedBinary, 0o755);
    for (const command of surface.commands)
      await symlink(surface.binary, path.join(staging, command));
    for (const command of [INTERNAL_NODE_MULTICALL_COMMAND, NODE_WORKLOAD_GUARD_COMMAND])
      await symlink(surface.binary, path.join(staging, command));
    await rename(staging, versionRoot);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
