import {
  chmod,
  copyFile,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { fileSha256 } from './file-sha256.ts';
import { withRunScratch } from './run-scratch.ts';
import type {
  ReleaseSource,
  VendoredArchive,
  VendoredArchiveUpdate,
} from './vendored-archives.ts';
import { escapeRegExp } from './vendored-release-assets.ts';
import { isSha256Hex, Sha256HexSchema } from './wire-primitives.ts';

async function expectedDigest(
  archive: VendoredArchive,
  assetName: string,
  directory: string,
): Promise<string> {
  const checksum = archive.source.checksum;
  if (checksum.kind === 'sha256sums') {
    const listing = await readFile(path.join(directory, checksum.file), 'utf8');
    const line = listing
      .split('\n')
      .map((entry) => entry.trim().split(/\s+\*?/))
      .find(([, name]) => name === assetName);
    if (!line?.[0] || !isSha256Hex(line[0]))
      throw new Error(`${checksum.file} names no sha256 for ${assetName}`);
    return line[0];
  }
  const manifest = z
    .object({ sha256: Sha256HexSchema })
    .parse(
      JSON.parse(
        await readFile(path.join(directory, `${assetName}${checksum.suffix}`), 'utf8'),
      ),
    );
  return manifest.sha256;
}

/** Every `package.json` of the project outside installed and built trees. */
async function manifests(root: string, directory = root): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await manifests(root, full)));
    else if (entry.name === 'package.json') found.push(full);
  }
  return found;
}

/**
 * Point a manifest at the new archive. Only a whole file name is replaced — one that follows `/` or
 * `:` and ends the quoted value — so `wire-client-1.0.0.tgz` is not touched when `client-1.0.0.tgz`
 * moves. The write follows a link to the file it names and keeps that file's mode.
 */
async function replaceInFile(file: string, from: string, to: string): Promise<boolean> {
  const target = await realpath(file);
  const text = await readFile(target, 'utf8');
  const name = new RegExp(`(?<=[/:])${escapeRegExp(from)}(?=")`, 'g');
  if (!name.test(text)) return false;
  const temporary = `${target}.vendored-${process.pid}`;
  await Bun.write(temporary, text.replace(name, to));
  await chmod(temporary, (await stat(target)).mode & 0o7777);
  await rename(temporary, target);
  return true;
}

interface ArchiveMove {
  root: string;
  source: ReleaseSource;
  archive: VendoredArchive;
  from: string;
  to: string;
  tag: string;
}

/** One archive moved, its download kept in a scratch directory the run owns. */
export function moveArchive(input: ArchiveMove): Promise<VendoredArchiveUpdate> {
  return withRunScratch({ prefix: 'devkit-vendored' }, (scratch) =>
    moveArchiveThrough(input, scratch.root),
  );
}

async function moveArchiveThrough(
  input: ArchiveMove,
  scratch: string,
): Promise<VendoredArchiveUpdate> {
  const { archive, from, to } = input;
  const directory = path.join(input.root, archive.directory);
  const placed = [
    { asset: to, file: to },
    ...archive.companions.map((companion) => ({
      asset: companion.asset,
      file: companion.file,
    })),
  ];
  try {
    const checksum = archive.source.checksum;
    const taken = placed.map((entry) => entry.asset);
    await input.source.download({
      repository: archive.source.repository,
      tag: input.tag,
      assets: [
        ...taken,
        ...(checksum.kind === 'sha256sums'
          ? [checksum.file]
          : taken.map((asset) => `${asset}${checksum.suffix}`)),
      ],
      directory: scratch,
    });
    for (const asset of taken) {
      const expected = await expectedDigest(archive, asset, scratch);
      const actual = await fileSha256(path.join(scratch, asset));
      if (actual !== expected)
        throw new Error(
          `${asset} from release ${input.tag} has sha256 ${actual}, the release says ${expected}; this archive was not changed`,
        );
    }
    /* Every file is copied in beside its place first, so a copy that fails changes nothing. */
    for (const entry of placed)
      await copyFile(
        path.join(scratch, entry.asset),
        path.join(directory, `${entry.file}.partial`),
      );
    for (const entry of [...placed].reverse())
      await rename(
        path.join(directory, `${entry.file}.partial`),
        path.join(directory, entry.file),
      );
    const changed: string[] = [];
    for (const manifest of await manifests(input.root))
      if (await replaceInFile(manifest, from, to))
        changed.push(path.relative(input.root, manifest));
    await rm(path.join(directory, from));
    return { name: archive.name, from, to, manifests: changed.sort() };
  } finally {
    for (const entry of placed)
      await rm(path.join(directory, `${entry.file}.partial`), { force: true });
  }
}
