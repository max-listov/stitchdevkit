import path from 'node:path';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';
import { describeSweptRunScratch } from '../../../src/run-scratch-sweep.ts';
import { ARTIFACT_TARGET_ANY } from '../artifact/artifact-identity-contract.ts';
import { computeArtifactIdentity } from '../artifact/hermetic-artifact.ts';
import { DEFAULT_HERMETIC_BUILD_BOUNDS } from '../build/build-bounds-contract.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import { runLocalBuildResourceCheck } from '../build/build-resource-context.ts';
import { hermeticBuildEnvironment } from '../build/hermetic-build.ts';
import { createLocalReleaseMemoryReclaimer } from '../build/local-memory-pause.ts';
import {
  resolveDeclaredBuildBounds,
  runReleaseBuildWaves,
} from '../build/release-build-waves.ts';
import { resolveReleaseBuildBatches } from '../contract/commands.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  type RetiredDeploymentHandoff,
  withMaterializedRetiredHandoff,
} from '../deployment/retired-handoff.ts';
import { operatorLine } from '../engine/command-output.ts';
import { gateStateEnvironment } from '../engine/gate-state.ts';
import { describePauseInterruption } from '../node/memory/pause-restore.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import { executeOwnedReleaseGates } from '../plan/gate-execution.ts';
import { activeReleaseProgress } from '../progress/progress-stream.ts';
import { wrapReleaseCanonicalJsonError } from '../release/canonical-json-refusal.ts';
import { computeReleaseIdentity } from '../release/identity.ts';
import { assertGateWorkspaceFits } from './direct-gate-evidence.ts';
import {
  checkoutExactCommit,
  installAndGenerate,
  lfsPointersIn,
} from './producer-workspace.ts';
import type { ReleaseDeployArtifact } from './transports.ts';

/** The prefix these workspaces are named with, stated once and swept by name. */
const PRODUCER_BUILD_SCRATCH_PREFIX = 'devkit-producer-build';

/**
 * The one directory a project's builds use on this machine, release after release.
 *
 * A generator may write the absolute path of a source into what it builds: Astro hashes the path
 * of an island's component into its `uid`, so a build in a fresh random directory gave every page
 * with an island new bytes, and a release that changed nothing sent fourteen pages. The same path
 * on every build of a deployment keeps the bytes the same; two releases of one deployment at once
 * are refused instead of sharing it.
 */
function producerBuildName(project: ReleaseDeployConfig['project']): string {
  const observed = resolveReleaseObservationIdentity(project);
  return observed === null
    ? project.id
    : `${observed.projectId}-${observed.deploymentId}-${observed.environment}`;
}

/** How many pointer files a refusal names before it counts the rest. */
const NAMED_POINTERS = 10;

/**
 * Build the bytes of a release on the machine that deploys it, and hand them to `use` while the
 * tree they were built in still exists.
 *
 * What a project that builds elsewhere used to write by hand: a clean checkout of the exact
 * commit, its dependencies from the lockfile, the build, the gates, the identity of the result.
 * The checkout is this machine's own clone of the commit and never the working tree, so what is
 * built is what was committed. Gates run after the build and on its outputs: their evidence
 * names the bytes that travel, and a node that receives them runs neither.
 *
 * A checkout that still holds Git LFS pointers is refused before anything is installed: the
 * build would copy three lines of text to the address of every video.
 */
export async function withProducedArtifact<T>(
  input: {
    config: ReleaseDeployConfig;
    sha: string;
    plan: ComponentReleasePlan;
    retiredHandoff?: RetiredDeploymentHandoff | null;
  },
  use: (artifact: ReleaseDeployArtifact) => Promise<T>,
): Promise<T> {
  const { project, projectRoot } = input.config;
  activeReleaseProgress()?.enter('local');
  const reclaimer = createLocalReleaseMemoryReclaimer({
    runContext: {
      admissionId: null,
      label: `${project.id}-deploy-producer-build`,
      project: project.id,
      kind: 'release',
    },
  });
  let interrupted = false;
  let interruptionDetail: string | undefined;
  try {
    return await runLocalBuildResourceCheck(
      () =>
        withRunScratch(
          {
            prefix: PRODUCER_BUILD_SCRATCH_PREFIX,
            name: producerBuildName(project),
            onSweep: (swept) => operatorLine(`→ ${describeSweptRunScratch(swept)}`),
            /*
             * The workspace holds a checkout and its dependencies, and goes when the release does,
             * after the node's verdict: the stream names what that took, step by step, so the time
             * between the verdict and the end of the attempt is read rather than guessed.
             */
            onCleanupOperation: (operation) => {
              const progress = activeReleaseProgress();
              if (progress && !progress.closed)
                progress.record({
                  kind: 'step.finished',
                  stage: null,
                  step: `producer-workspace/${operation.id}`,
                  durationMs: operation.durationMs,
                  outage: false,
                });
            },
          },
          async (scratch) => {
            try {
              const workspace = path.join(scratch.root, 'workspace');
              await assertGateWorkspaceFits({
                projectRoot,
                scratch: scratch.root,
                sha: input.sha,
              });
              await checkoutExactCommit({ projectRoot, workspace, sha: input.sha });
              const pointers = await lfsPointersIn(workspace);
              if (pointers.length > 0)
                throw new Error(
                  `release-candidate-holds-lfs-pointers: ${pointers.length} file(s) of ${input.sha} are Git LFS pointers and not the objects they name: ${pointers.slice(0, NAMED_POINTERS).join(', ')}${pointers.length > NAMED_POINTERS ? ` and ${pointers.length - NAMED_POINTERS} more` : ''}. Install git-lfs on this machine and run \`git lfs pull\` in the checkout, so the objects are on its disk; nothing was built.`,
                );
              const stateRoot = path.join(scratch.root, 'state');
              await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
              const stateEnvironment = gateStateEnvironment({ project, stateRoot });
              const generated = await installAndGenerate({
                project,
                projectRoot,
                workspace,
                stateEnvironment,
              });
              const buildMode = resolveBuildMode(project);
              const batches = resolveReleaseBuildBatches(project, input.plan);
              const bounds = await resolveDeclaredBuildBounds({
                declared: project.buildBounds ?? DEFAULT_HERMETIC_BUILD_BOUNDS,
                building: batches.length > 0,
              });
              const buildStarted = performance.now();
              const buildEnvironment = hermeticBuildEnvironment({
                declared: project.environmentNames?.required ?? [],
                values: {},
                ambient: Bun.env,
              });
              await runReleaseBuildWaves({
                root: workspace,
                batches,
                environment: buildEnvironment,
                buildMode,
                wrapper: bounds.wrapper,
              });
              if (batches.length > 0 && project.commands.postBuild) {
                await runReleaseBuildWaves({
                  root: workspace,
                  batches: [[project.commands.postBuild]],
                  environment: buildEnvironment,
                  buildMode,
                  wrapper: bounds.wrapper,
                });
              }
              const buildMs = Math.max(0, Math.round(performance.now() - buildStarted));
              const gateStarted = performance.now();
              const gates = await withMaterializedRetiredHandoff(
                input.retiredHandoff,
                (handoffEnv) =>
                  executeOwnedReleaseGates({
                    project,
                    projectRoot: workspace,
                    plan: input.plan,
                    reading: 'artifact',
                    env: { ...stateEnvironment, ...handoffEnv },
                    ...(generated ? { alreadyExecuted: [generated] } : {}),
                  }),
                { repositoryRoot: workspace },
              );
              const gateMs = Math.max(0, Math.round(performance.now() - gateStarted));
              const buildInputFingerprints = input.plan.buildInputFingerprints ?? {};
              /* Files a node serves are the same bytes on every machine; bytes that run are made for one. */
              const target =
                project.processes.length === 0
                  ? {
                      platform: ARTIFACT_TARGET_ANY,
                      arch: ARTIFACT_TARGET_ANY,
                      runtimeVersion: ARTIFACT_TARGET_ANY,
                    }
                  : {
                      platform: process.platform,
                      arch: process.arch,
                      runtimeVersion: `bun-${Bun.version}`,
                    };
              return await use({
                identity: computeArtifactIdentity({
                  release: computeReleaseIdentity({
                    sha: input.sha,
                    buildInputFingerprints,
                  }),
                  ...target,
                }),
                buildInputFingerprints,
                gates,
                timing: { buildMs, gateMs },
              });
            } catch (error) {
              throw wrapReleaseCanonicalJsonError(error, { stage: 'producer-artifact' });
            }
          },
        ),
      { reclaimMemory: reclaimer.reclaim },
    );
  } catch (error) {
    interrupted = true;
    interruptionDetail = describePauseInterruption(error);
    throw error;
  } finally {
    await reclaimer.restore(
      interrupted ? { interrupted: true, detail: interruptionDetail ?? null } : undefined,
    );
  }
}
