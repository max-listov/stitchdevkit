import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ambientEnvironmentWithoutInspector } from '../../../src/command.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../../src/node-target-root.ts';
import { acquireRunScratch } from '../../../src/run-scratch.ts';
import { runTerminalCommand } from '../../../src/terminal-command.ts';
import { readBoundedEnvironmentStdin } from '../deployment/install-environment.ts';
import { runStageCommand, STAGE_QUERY_TIMEOUT_MS } from '../engine/command.ts';
import { createReleaseLayout } from '../engine/layout.ts';
import { parseReleaseOptions, ReleaseOptionsSchema } from '../engine/options-schema.ts';
import { runRelease } from '../engine/release.ts';
import {
  hostAppsPlatformPaths,
  nodeObservationStateRootForContext,
} from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { createNodeReleaseLifecycleBinding } from '../node/release/lifecycle-notifier.ts';
import { rerunArgv } from './release-runner-program.ts';
import type { RunnerCommand } from './runner-command.ts';
import {
  readReleaseNodeContext,
  releaseNodeContextArguments,
} from './runner-node-context.ts';
import { assertBoundToThisNode } from './runner-node-facts-check.ts';

/** Any other command is a release run: the options are read from the arguments and the engine runs them. */
export const runReleaseCommand: RunnerCommand = async ({
  project,
  projectRoot,
  args,
  capabilities,
}) => {
  const targetRoot = capabilities.targetRoot;
  const parsed = parseReleaseOptions(args, project);
  const nodeContext = await readReleaseNodeContext(parsed, project, targetRoot);
  await assertBoundToThisNode({
    project: parsed.project,
    nodeRuntimeBase: parsed.nodeRuntimeBase,
    nodeStateRoot: nodeContext.nodeStateRoot,
    ...(targetRoot === undefined ? {} : { targetRoot }),
  });
  /*
   * The one place ambient node discovery belongs: a runner runs on the node it
   * acts on. The engine is handed the lane and never looks for one, so a run
   * that is not a node's — a test, a workstation — registers nothing rather
   * than filing itself into whichever machine it happened to execute on.
   */
  const nodeProfileFile =
    nodeContext.nodeProfileFile ??
    hostAppsPlatformPaths(targetRoot === undefined ? {} : { targetRoot }).profileFile;
  const hasNodeProfile = await Bun.file(nodeProfileFile).exists();
  const nodeProfile = hasNodeProfile
    ? await readHostAppsProfile({ profileFile: nodeProfileFile })
    : null;
  const lifecycleBinding = nodeProfile
    ? createNodeReleaseLifecycleBinding(nodeProfile)
    : null;
  try {
    const options = ReleaseOptionsSchema.parse({
      ...parsed,
      ...nodeContext,
      ...(nodeProfile
        ? {
            nodeObservationStateRoot:
              parsed.nodeObservationStateRoot ??
              nodeObservationStateRootForContext({
                stateRoot: nodeContext.nodeStateRoot ?? nodeProfile.stateRoot,
                profileFile: nodeProfileFile,
                ...(targetRoot === undefined ? {} : { targetRoot }),
              }),
            ...(lifecycleBinding?.topic
              ? { lifecycleTopic: lifecycleBinding.topic }
              : {}),
            ...(lifecycleBinding?.notifier
              ? { lifecycleNotifier: lifecycleBinding.notifier }
              : {}),
          }
        : {}),
    });
    const deploymentInstallEnvironmentBytes = options.deploymentInstall
      ?.environmentProvision
      ? await readBoundedEnvironmentStdin(process.stdin, {
          sourceLabel: 'deployment-install runner stdin',
        })
      : undefined;
    await runRelease(
      options,
      options.command === 'auto'
        ? {
            ...(deploymentInstallEnvironmentBytes === undefined
              ? {}
              : { deploymentInstallEnvironmentBytes }),
            ...(options.deploymentInstall
              ? {
                  afterAdmission: async (admitted: typeof options) => {
                    await runStageCommand({
                      command: 'bash',
                      args: [
                        path.join(path.dirname(Bun.main), 'release-launcher.sh'),
                        '--retain-runner',
                        admitted.sha,
                        createReleaseLayout(admitted).runtimeRoot,
                      ],
                      cwd: projectRoot,
                      descendants: 'terminate-after-leader',
                      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
                      output: 'operator',
                    });
                  },
                }
              : {}),
            verifyFresh: async () => {
              /*
               * The program running now, not the runner the configuration names: a release run
               * executes on its node as the bundled `release-runner.js` of the artifact, while the
               * configuration it was bundled with names the runner's source path on the machine
               * that built it (`scripts/release/runner.ts`, generated or not), which a node does
               * not hold.
               */
              const running = process.argv[1];
              if (!running) throw new Error('Release runner path is unavailable');
              // The fresh verification is the same CLI run for its own output: it keeps the
              // operator's terminal and process group. The plan travels as a file, because one
              // argument is bounded at 128 KiB.
              const scratch = await acquireRunScratch({ prefix: 'devkit-verify-plan' });
              const planFile = path.join(scratch.root, 'release-plan.json');
              if (options.plan) await writeFile(planFile, JSON.stringify(options.plan));
              const exitCode = await runTerminalCommand({
                argv: rerunArgv(
                  process.execPath,
                  [running],
                  [
                    'verify-evidence',
                    '--sha',
                    options.sha,
                    '--process-mode',
                    options.processMode,
                    ...releaseNodeContextArguments(options),
                    ...(options.plan ? ['--plan-file', planFile] : []),
                  ],
                ),
                environment: ambientEnvironmentWithoutInspector(
                  targetRoot === undefined ? {} : { [NODE_ROOT_ENVIRONMENT]: targetRoot },
                ),
              }).finally(() => scratch.release());
              if (exitCode !== 0) {
                throw new Error(
                  `fresh-verification-failed: the release is active and passed its own verification, but the fresh verification exited with code ${exitCode}`,
                );
              }
            },
          }
        : undefined,
    );
  } finally {
    await lifecycleBinding?.close();
  }
};
