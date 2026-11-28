import { git } from '../../../../../test/fixtures/git.ts';
import { defineReleaseDeployConfig } from '../../src/contract/deploy-config.ts';
import { createLoopbackDeployFixture } from './loopback-host.ts';

export const PUBLIC_SUMMARY = 'Booking details are easier to find';
export const PRIVATE_SUMMARY_CONTROL =
  'internal token=private-fixture-value /private/source/path';
export const TRANSITION_DIRECTORY = 'runtime/release-transitions';

/** A public release commit followed by a different HEAD, with a private body. */
export async function publicSummaryFixture() {
  const fixture = await createLoopbackDeployFixture();
  await git(
    fixture.projectRoot,
    'commit',
    '--allow-empty',
    '-m',
    PUBLIC_SUMMARY,
    '-m',
    PRIVATE_SUMMARY_CONTROL,
  );
  const sha = await git(fixture.projectRoot, 'rev-parse', 'HEAD');
  await git(
    fixture.projectRoot,
    'commit',
    '--allow-empty',
    '-m',
    PRIVATE_SUMMARY_CONTROL,
  );
  const config = defineReleaseDeployConfig({
    ...fixture.config,
    releaseTransition: {
      stateDirectory: TRANSITION_DIRECTORY,
      publicSummary: 'commit-subject',
    },
  });
  return { ...fixture, sha, config };
}
