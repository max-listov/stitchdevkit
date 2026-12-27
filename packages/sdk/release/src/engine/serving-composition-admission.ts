import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  readServingComposition,
  type ServingComposition,
} from '../plan/serving-composition.ts';
import { ServingCompositionRefusal } from '../plan/serving-composition-refusal.ts';
import { type ReleaseMetadata, ReleaseMetadataSchema } from './evidence-schema.ts';
import {
  assertPreparedPlanDigest,
  readPreviousVerification,
} from './previous-verification.ts';

async function readServingMetadata(runtimeRoot: string): Promise<ReleaseMetadata> {
  try {
    return ReleaseMetadataSchema.parse(
      JSON.parse(
        await readFile(path.join(runtimeRoot, 'current', '.release.json'), 'utf8'),
      ),
    );
  } catch (cause) {
    throw new ServingCompositionRefusal(
      'serving-verification-invalid',
      'cannot read the completed candidate activation record',
      { cause },
    );
  }
}

export async function assertServingComposition(input: {
  runtimeRoot: string;
  expected: ServingComposition;
  completed?: { sha: string; planDigest: string; verificationReportFile: string };
}): Promise<void> {
  const actual = await readServingComposition(input.runtimeRoot);
  const completed = input.completed;
  const sameCandidate = completed && actual?.releaseSha === completed.sha;
  let metadata: ReleaseMetadata | undefined;
  if (sameCandidate) {
    metadata = await readServingMetadata(input.runtimeRoot);
    assertPreparedPlanDigest(metadata, completed.planDigest);
  }
  if (canonicalDigest(actual) === canonicalDigest(input.expected)) return;
  if (sameCandidate && metadata) {
    const confirmation = await readPreviousVerification({
      sha: completed.sha,
      planDigest: completed.planDigest,
      metadata,
      verificationReportPath: path.join(
        input.runtimeRoot,
        'state',
        completed.verificationReportFile,
      ),
    });
    if (!confirmation.verified)
      throw new ServingCompositionRefusal(
        confirmation.reason === 'verification report is missing'
          ? 'serving-verification-missing'
          : 'serving-verification-mismatch',
        confirmation.reason ?? 'the completed candidate is not verified',
      );
    if (
      canonicalDigest(await readServingMetadata(input.runtimeRoot)) ===
      canonicalDigest(metadata)
    )
      return;
  }
  throw new ServingCompositionRefusal(
    'serving-composition-changed',
    'resolve a fresh plan before publication',
  );
}
