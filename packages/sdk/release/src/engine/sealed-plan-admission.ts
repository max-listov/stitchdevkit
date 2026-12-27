import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import { ReleaseMetadataSchema } from './evidence-schema.ts';
import { assertPreparedPlanDigest } from './previous-verification.ts';

/**
 * Refuse a plan for a commit whose release this node already sealed for another plan, before
 * anything travels.
 *
 * The engine refuses it as it resumes the release (`candidate-composition-mismatch`), which is
 * after the producer has sent the artifact: a `deploy --force-full` of the commit a site served
 * sent all 2,084 files, 352 MB in 54 s, to be refused by a check the node could have made first.
 * This is the same check, asked where the producer asks which files the node holds. A plan the
 * schema does not read is left to the engine, which reads it whole.
 */
export async function assertSealedPlanFits(input: {
  runtimeRoot: string;
  sha: string;
  planFile: string;
}): Promise<void> {
  const metadata = await readFile(
    path.join(input.runtimeRoot, 'releases', input.sha, '.release.json'),
    'utf8',
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (metadata === null) return;
  const plan = ComponentReleasePlanSchema.safeParse(
    JSON.parse(await readFile(input.planFile, 'utf8')),
  );
  if (!plan.success) return;
  assertPreparedPlanDigest(
    ReleaseMetadataSchema.parse(JSON.parse(metadata)),
    canonicalDigest(plan.data),
  );
}
