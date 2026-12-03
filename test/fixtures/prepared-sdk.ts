import { readFile, realpath } from 'node:fs/promises';
import { z } from 'zod';

/** The variable that names the descriptor of the archive the run prepared. */
export const PREPARED_SDK_ENVIRONMENT = 'DEVKIT_TEST_PREPARED_SDK';

/**
 * What a run records about the SDK archive it packed once for all its stages
 * (`prepareSdkFixture` in `pack-sdk-artifact.ts`): the author package, the digest of the tree it
 * was packed from, and the bytes of the archive and its manifest.
 */
export const PreparedSdkSchema = z.strictObject({
  packageRoot: z.string(),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  archivePath: z.string(),
  archiveDigest: z.string().regex(/^[a-f0-9]{64}$/),
  manifestPath: z.string(),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

/**
 * The digest of the author tree the run's prepared SDK was packed from, when `packageRoot` is that
 * tree's package; null outside such a run, and for any other package (an installed copy, a scratch
 * checkout), which reads its own tree.
 *
 * The digest is a run's answer about a tree that may still change, and it is sound because the run
 * asks again at its end: the gate's `verify:sdk` stage and a test run that prepared its own archive
 * refuse the whole run when the tree no longer has this digest (`assertPreparedSdkCurrent`).
 */
export async function preparedTreeDigest(
  packageRoot: string,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string | null> {
  const descriptorFile = environment[PREPARED_SDK_ENVIRONMENT];
  if (!descriptorFile) return null;
  const descriptor = PreparedSdkSchema.parse(
    JSON.parse(await readFile(descriptorFile, 'utf8')),
  );
  return (await realpath(packageRoot)) === descriptor.packageRoot
    ? descriptor.sourceDigest
    : null;
}
