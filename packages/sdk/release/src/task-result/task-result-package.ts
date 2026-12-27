import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { TaskResultIncludedFileSchema } from '../../../quality/src/task-result-contract.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { runFiniteCommand } from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';

export const TASK_RESULT_ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
export function taskResultBytesDigest(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}
export async function taskResultArchiveDigest(archivePath: string): Promise<string> {
  if (!path.isAbsolute(archivePath)) throw new Error('task-result-archive-path-invalid');
  const metadata = await lstat(archivePath);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.size > TASK_RESULT_ARCHIVE_MAX_BYTES
  )
    throw new Error('task-result-archive-unsafe');
  return taskResultBytesDigest(await readFile(archivePath));
}
/** An archive read that exceeds its own bounds is refused, never read partially. */
const TAR_TIMEOUT_MS = 10_000;
/** The runner bounds stdout and stderr together; stderr gets this much room beyond the data. */
const TAR_DIAGNOSTIC_MAX_BYTES = 65_536;

interface TarRefusals {
  budget: string;
  unreadable: string;
}
const ARCHIVE_LISTING_REFUSALS = {
  budget: 'task-result-archive-read-budget',
  unreadable: 'task-result-archive-unreadable',
} satisfies TarRefusals;
const MEMBER_READ_REFUSALS = {
  budget: 'task-result-package-member-budget',
  unreadable: 'task-result-package-member-unreadable',
} satisfies TarRefusals;

async function tar(
  args: string[],
  budget: number,
  refusals: TarRefusals,
): Promise<Uint8Array> {
  try {
    const result = await runFiniteCommand({
      argv: ['tar', ...args],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: budget + TAR_DIAGNOSTIC_MAX_BYTES } },
      timeoutMs: TAR_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) throw new Error(refusals.unreadable);
    if (result.stdout.byteLength > budget) throw new Error(refusals.budget);
    return result.stdout;
  } catch (error) {
    if (overranCommandBound(error, 'output-budget'))
      throw new Error(refusals.budget, { cause: error });
    throw error;
  }
}
/** Reads regular package members without extracting paths into the filesystem. */
export async function readTaskResultPackageFile(
  archivePath: string,
  relativePath: string,
): Promise<Buffer> {
  const file = TaskResultIncludedFileSchema.shape.path.parse(relativePath);
  await taskResultArchiveDigest(archivePath);
  const member = `package/${file}`;
  const names = new TextDecoder()
    .decode(await tar(['-tf', archivePath], 8 * 1024 * 1024, ARCHIVE_LISTING_REFUSALS))
    .trimEnd()
    .split('\n');
  if (names.length > 50_000 || names.filter((name) => name === member).length !== 1)
    throw new Error('task-result-package-member-missing-or-duplicate');
  const rows = new TextDecoder()
    .decode(await tar(['-tvf', archivePath], 16 * 1024 * 1024, ARCHIVE_LISTING_REFUSALS))
    .split('\n')
    .filter((row) => row.endsWith(` ${member}`));
  if (rows.length !== 1 || !rows[0]?.startsWith('-'))
    throw new Error('task-result-package-member-not-regular');
  // -f consumes archivePath; -- keeps a member beginning with a dash inert.
  return Buffer.from(
    await tar(
      ['-xOf', archivePath, '--', member],
      16 * 1024 * 1024,
      MEMBER_READ_REFUSALS,
    ),
  );
}
export async function assertTaskResultPackedIdentity(
  archivePath: string,
  expected: { package: string; version: string },
): Promise<void> {
  const metadata = z
    .object({ name: z.string(), version: z.string() })
    .parse(
      JSON.parse(
        (await readTaskResultPackageFile(archivePath, 'package.json')).toString('utf8'),
      ),
    );
  if (metadata.name !== expected.package || metadata.version !== expected.version)
    throw new Error('task-result-package-identity-mismatch');
}
