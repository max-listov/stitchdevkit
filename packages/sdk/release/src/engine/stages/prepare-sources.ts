import {
  assertDirectReleasePath,
  createReleaseLayout,
  ensureReleaseDirectories,
} from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { preflightEngineProductRelease } from '../product-release.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { PrebuiltCandidateUnusable } from './prebuilt-candidate.ts';
import { verifyPreparedReleaseArtifact } from './prepare-artifact.ts';
import { discardCandidate } from './prepare-candidate.ts';
import { installReleaseSources } from './prepare-install.ts';
import { resumePreparedSources } from './prepare-resume.ts';
import { gateReleaseSources } from './prepare-source-gates.ts';
import type {
  MeasurePreparation,
  PrepareOperation,
  PrepareSourcesInput,
  ReleaseSourcePreparation,
} from './prepare-types.ts';

export async function prepareReleaseSources(
  options: ReleaseOptions,
  input: PrepareSourcesInput = { gates: 'run' },
): Promise<ReleaseSourcePreparation> {
  const layout = createReleaseLayout(options);
  assertDirectReleasePath(layout, layout.releaseRoot);
  const operations: PrepareOperation[] = [];
  const measure: MeasurePreparation = async (id, action) => {
    const startedAt = Date.now();
    try {
      return await measureStageOperation(id, action);
    } finally {
      operations.push({ id, durationMs: Date.now() - startedAt });
    }
  };
  if (options.project.productRelease) {
    await measure('product-preflight', () =>
      preflightEngineProductRelease(options, options.plan?.buildInputFingerprints),
    );
  }
  await measure('artifact-preflight', () => verifyPreparedReleaseArtifact(options));
  await ensureReleaseDirectories(layout);
  const resumed = await measureStageOperation('resume-prepared', () =>
    resumePreparedSources({ options, layout, input, operations }),
  );
  if (resumed && 'mode' in resumed) return resumed;
  const installed = await installReleaseSources({
    options,
    layout,
    input,
    resumedPrewarm: resumed,
    operations,
    measure,
  });
  if ('mode' in installed) return installed;
  try {
    return await gateReleaseSources({
      options,
      layout,
      installed,
      operations,
      measure,
      ...(input.gateProgressEnvironment
        ? { gateProgressEnvironment: input.gateProgressEnvironment }
        : {}),
    });
  } catch (error) {
    if (!(error instanceof PrebuiltCandidateUnusable)) throw error;
    /* The prewarm's build is an optimisation: refused, the candidate is prepared again from sources. */
    await measure('discard-prebuilt', () => discardCandidate(layout, options.sha, error));
    const again = await prepareReleaseSources(options, input);
    return { ...again, operations: [...operations, ...again.operations] };
  }
}
