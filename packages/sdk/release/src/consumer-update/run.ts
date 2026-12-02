import { readConsumerOriginProfile } from '../../../src/consumer-update/origin-profile.ts';
import { readConsumerSuiteIdentity } from '../../../src/consumer-update/update-target.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { runPublicNpmConsumerUpdate } from './npm-update.ts';
import type { ConsumerUpdateRunResult } from './run-contract.ts';
import {
  firstInstallationWithoutGates,
  launchApplied,
  launchPreview,
} from './run-launch.ts';
import { abandonRun, settleWorker } from './run-settle.ts';
import { type ConsumerUpdateRunInput, openConsumerUpdateRun } from './run-state.ts';

export async function runConsumerUpdate(
  input: ConsumerUpdateRunInput,
): Promise<ConsumerUpdateRunResult> {
  const run = openConsumerUpdateRun(input);
  try {
    input.signal?.throwIfAborted();
    if (!run.request.issuer) {
      const originProfile = await (
        input.readOriginProfile ?? readConsumerOriginProfile
      )();
      if (originProfile.status === 'corrupt') {
        throw new Error(
          `consumer-update-origin-profile-corrupt: ${originProfile.detail} (${originProfile.profilePath})`,
        );
      }
      if (originProfile.status === 'missing') {
        const hostProfile = await (input.readProfile ?? readHostAppsProfile)({}).catch(
          (error: unknown) => {
            if (isMissing(error)) return null;
            throw error;
          },
        );
        if (hostProfile?.surfaceUpdateSource?.kind === 'github-releases') {
          return await runPublicNpmConsumerUpdate(
            run,
            hostProfile.surfaceUpdateSource,
            hostProfile.stateRoot,
          );
        }
        throw new Error(
          'Consumer update requires either signed GitHub Releases (`devkit source --github-releases max-listov/stitchdevkit`) for public npm updates or an approved signed origin profile (`origin-profile.json`).',
        );
      }
    }
    const installed = await readConsumerSuiteIdentity(run.consumerRoot);
    const withoutGates = await firstInstallationWithoutGates(run, installed);
    if (withoutGates) return withoutGates;
    if (run.request.check) await launchPreview(run, installed);
    else await launchApplied(run, installed);
    return await settleWorker(run);
  } catch (error) {
    return await abandonRun(run, error);
  } finally {
    run.wire?.close();
    if (!run.child || run.completed) await run.release?.();
  }
}
