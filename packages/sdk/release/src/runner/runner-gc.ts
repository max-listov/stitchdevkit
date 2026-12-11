import { runPendingReleaseGc, scheduleReleaseGc } from '../engine/gc.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../engine/layout.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import type { RunnerCommand } from './runner-command.ts';
import {
  bindReleaseOptionsToNodeProfile,
  projectWithNodeRuntimeRoot,
  readReleaseNodeContextArguments,
} from './runner-node-context.ts';

/** `gc`: reclaim what retention no longer holds, optionally asking for the reclamation first. */
export const runGc: RunnerCommand = async ({ project, args, capabilities }) => {
  const targetRoot = capabilities.targetRoot;
  const explicitNodeContext = readReleaseNodeContextArguments(args);
  const boundProject = await projectWithNodeRuntimeRoot(
    project,
    explicitNodeContext,
    targetRoot,
  );
  const shaIndex = args.indexOf('--sha');
  const explicitSha = shaIndex < 0 ? undefined : args[shaIndex + 1];
  /*
   * `--schedule` asks for reclamation without publishing anything. An intent
   * used to be written only by a release's cleanup stage, so a node that had
   * spent its intent could not reclaim until it released again — and the
   * bytes it needed to reclaim were what its next release would refuse to
   * start without. The sha is the one the node is serving, because that is
   * what the reclamation is about.
   */
  const scheduling = args.includes('--schedule');
  /*
   * The layout is read with a placeholder sha, as `verifyCurrentRelease`
   * does: `current` does not depend on it, and parsing options with the sha
   * still unknown refused `gc --schedule` before it could ask.
   */
  const activeSha = scheduling
    ? await getActiveReleaseSha(
        createReleaseLayout(
          ReleaseOptionsSchema.parse({
            command: 'verify',
            sha: explicitSha ?? '0'.repeat(40),
            project: boundProject,
          }),
        ),
      )
    : null;
  const parsedOptions = ReleaseOptionsSchema.parse({
    command: 'verify',
    sha: explicitSha ?? activeSha ?? undefined,
    project: boundProject,
    ...explicitNodeContext,
  });
  const nodeProfileFile =
    explicitNodeContext.nodeProfileFile ??
    hostAppsPlatformPaths(targetRoot === undefined ? {} : { targetRoot }).profileFile;
  const hasNodeProfile = await Bun.file(nodeProfileFile).exists();
  if (explicitNodeContext.nodeProfileFile && !hasNodeProfile) {
    throw new Error('release-node-profile-unavailable');
  }
  const nodeProfile = hasNodeProfile
    ? await readHostAppsProfile({ profileFile: nodeProfileFile })
    : null;
  const options = nodeProfile
    ? bindReleaseOptionsToNodeProfile(parsedOptions, nodeProfile, nodeProfileFile)
    : parsedOptions;
  if (scheduling) {
    if (!options.sha) {
      throw new Error(
        'gc --schedule needs a release to reclaim against: this node serves none, and no --sha was given',
      );
    }
    await scheduleReleaseGc(options);
  }
  await runPendingReleaseGc(options);
};
