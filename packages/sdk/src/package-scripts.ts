import path from 'node:path';
import { z } from 'zod';
import { BoundedFileReadError, readBoundedRegularFileOrNull } from './bounded-file.ts';
import { parseJsonOrNull } from './json-text.ts';

/** The characters of a `package.json` script name that a gate command and its declaration accept. */
export const PACKAGE_SCRIPT_NAME_PATTERN = '[A-Za-z0-9:_-]+';

export const PackageScriptNameSchema = z
  .string()
  .regex(
    new RegExp(`^${PACKAGE_SCRIPT_NAME_PATTERN}$`, 'u'),
    'a package.json script name',
  );

/** What the `package.json` at a root says about its scripts. */
export type PackageScripts =
  | { status: 'absent'; file: string }
  | { status: 'unreadable'; file: string; reason: string }
  | { status: 'read'; file: string; scripts: Readonly<Record<string, string>> };

/**
 * The scripts of the `package.json` at `root`: the one reading of them for every check that asks
 * whether a script is declared, so a file that is absent, cannot be read as a file, or is not JSON
 * is said as such, with its reason, instead of surfacing as a parse or file error from wherever the
 * question was asked.
 */
export async function readPackageScripts(root: string): Promise<PackageScripts> {
  const file = path.join(root, 'package.json');
  let text: string | null;
  try {
    text = await readBoundedRegularFileOrNull(file, 1_048_576);
  } catch (error) {
    const reason = unreadableReason(error);
    if (reason === null) throw error;
    return { status: 'unreadable', file, reason };
  }
  if (text === null) return { status: 'absent', file };
  const parsed = z
    .looseObject({ scripts: z.record(z.string(), z.string()).optional() })
    .safeParse(parseJsonOrNull(text));
  return parsed.success
    ? { status: 'read', file, scripts: parsed.data.scripts ?? {} }
    : { status: 'unreadable', file, reason: 'is not JSON a package.json can be' };
}

/** Why a `package.json` that is there cannot be read as one, or null for a failure of another kind. */
function unreadableReason(error: unknown): string | null {
  if (error instanceof BoundedFileReadError)
    return 'is not a regular file of 1 byte to 1 MiB';
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : null;
  if (code === 'ELOOP') return 'is a symbolic link, which is not followed';
  return code === null ? null : `cannot be read (${code})`;
}
