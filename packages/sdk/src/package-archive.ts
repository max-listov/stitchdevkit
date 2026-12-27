import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from './canonical-json.ts';
import {
  commandText,
  runFiniteCommand,
  TAR_ENVIRONMENT,
  TAR_EXECUTABLE,
} from './command.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

const COMMAND_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT = 1024 * 1024;
const ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;

/** The name and version a package archive declares in its own `package/package.json`. */
export const PackageIdentitySchema = z.object({
  name: z.string().regex(/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u),
  version: SemanticVersionSchema,
});

/** Whether a source named on the command line is an archive rather than a package tree. */
export function isPackageArchivePath(source: string): boolean {
  return source.endsWith('.tgz');
}

/**
 * The bytes of a package archive, checked against the SHA-256 its owner named before anything else
 * reads them, and the identity its own manifest declares. `refusal` names the command in the codes
 * (`<refusal>-archive-mismatch`, `<refusal>-archive-unreadable`).
 */
export async function readPackageArchive(input: {
  archivePath: string;
  /** A directory the archive's manifest is read from. */
  scratch: string;
  sha256?: string;
  refusal: 'package-preview' | 'tree-package';
}): Promise<{ bytes: Uint8Array; sha256: string; name: string; version: string }> {
  const info = await stat(input.archivePath);
  if (!info.isFile() || info.size > ARCHIVE_MAX_BYTES)
    throw new Error(
      `${input.refusal}-archive-unreadable: ${input.archivePath} is not a bounded package archive file`,
    );
  const bytes = new Uint8Array(await readFile(input.archivePath));
  const sha256 = sha256Hex(bytes);
  if (input.sha256 !== undefined && input.sha256 !== sha256)
    throw new Error(
      `${input.refusal}-archive-mismatch: ${input.archivePath} has SHA-256 ${sha256}, not the ${input.sha256} its owner named`,
    );
  /* Extract from a scratch copy of the already-hashed bytes so the source path cannot swap under us. */
  const staged = path.join(input.scratch, 'archive.tgz');
  await writeFile(staged, bytes, { mode: 0o600 });
  const outcome = await runFiniteCommand({
    argv: [TAR_EXECUTABLE, '-xzOf', staged, 'package/package.json'],
    cwd: input.scratch,
    environment: { declared: TAR_ENVIRONMENT },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: OUTPUT_LIMIT } },
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0)
    throw new Error(
      `${input.refusal}-archive-unreadable: ${input.archivePath} is not a package archive with package/package.json`,
    );
  let manifest: unknown;
  try {
    manifest = JSON.parse(commandText(outcome, 'stdout', { trim: false }));
  } catch {
    manifest = null;
  }
  const identity = PackageIdentitySchema.safeParse(manifest);
  if (!identity.success)
    throw new Error(
      `${input.refusal}-archive-unreadable: ${input.archivePath} declares no package name and version`,
    );
  return { bytes, sha256, ...identity.data };
}
