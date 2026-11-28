import { readInstalledSuite } from '../../src/consumer-update/update-target.ts';

/** The version alone, for callers that have already handled a broken installation. */
export async function readInstalledSuiteVersion(
  consumerRoot: string,
): Promise<string | null> {
  const outcome = await readInstalledSuite(consumerRoot);
  return outcome.status === 'installed' ? outcome.version : null;
}
