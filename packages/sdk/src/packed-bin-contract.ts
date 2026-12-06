import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularBytes } from './bounded-file.ts';

const TAR_MEMBER_MAX_BYTES = 4 * 1024 * 1024;

type PackedBins = {
  name: string;
  bin?: string | Record<string, string> | undefined;
  /** Programs inside the package that are not commands of a project; each is held to the same contract as a bin. */
  entrypoints?: Record<string, string> | undefined;
};

function declaredBinTargets(input: PackedBins): Set<string> {
  const bin = input.bin;
  return new Set([
    ...(typeof bin === 'string' ? [bin] : Object.values(bin ?? {})),
    ...Object.values(input.entrypoints ?? {}),
  ]);
}

const ALLOWED_BUN_SHEBANGS: readonly string[] = [
  '#!/usr/bin/env bun\n',
  '#!/usr/bin/env -S bun --no-env-file\n',
];

function assertBunShebang(input: PackedBins, target: string, bytes: Uint8Array): void {
  // Preserve strict decoding and the first byte: BOM, CRLF and displaced shebangs refuse.
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!ALLOWED_BUN_SHEBANGS.some((shebang) => source.startsWith(shebang)))
    throw new Error(`${input.name} packed bin ${target} has no Bun shebang`);
}

/** Package bin paths are relative POSIX paths, independent of the packing host. */
export function packedBinMember(target: string): string {
  const relative = target.startsWith('./') ? target.slice(2) : target;
  if (
    !relative ||
    relative.startsWith('/') ||
    relative.includes('\\') ||
    relative.split('/').some((part) => !part || part === '.' || part === '..') ||
    /[\r\n\0]/.test(relative)
  )
    throw new Error(`Invalid packed bin target: ${target}`);
  return `package/${relative}`;
}

/** Inspect the already frozen, path/type-checked archive tree; never an installed tree. */
export async function assertExtractedPackedBins(
  input: PackedBins & { packageRoot: string; memberModes: ReadonlyMap<string, string> },
): Promise<void> {
  for (const target of declaredBinTargets(input)) {
    const member = packedBinMember(target);
    const file = path.join(input.packageRoot, member.slice('package/'.length));
    const metadata = await lstat(file);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      !/^-r[w-]xr[w-]xr[w-]x$/.test(input.memberModes.get(member) ?? '')
    )
      throw new Error(
        `${input.name} packed bin ${target} must be one executable regular file`,
      );
    assertBunShebang(
      input,
      target,
      await readBoundedRegularBytes(file, TAR_MEMBER_MAX_BYTES),
    );
  }
}
