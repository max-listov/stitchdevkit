import { assertPreparedSdkCurrent } from '../test/fixtures/pack-sdk-artifact.ts';

/** The variable that names the descriptor of the archive the run prepared. */
export const PREPARED_SDK_ENVIRONMENT = 'DEVKIT_TEST_PREPARED_SDK';

/**
 * The gate's `verify:sdk` stage: the archive that `prepare:sdk` packed and every later stage
 * copied still describes the tree, and still has the bytes it was recorded with. It stands after
 * the last stage that uses the archive, so a tree edited while the suite ran is refused as a
 * whole instead of passing on the archive of the old source.
 */
export async function verifyPreparedSdk(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<string> {
  const descriptor = environment[PREPARED_SDK_ENVIRONMENT];
  if (!descriptor)
    throw new Error(`verify-sdk-needs-a-run: ${PREPARED_SDK_ENVIRONMENT} is unset`);
  await assertPreparedSdkCurrent(descriptor);
  return 'the prepared SDK archive still describes the tree it was packed from';
}

if (import.meta.main) console.log(await verifyPreparedSdk());
