import { boundedBuildCommand } from '../../build/build-bounds.ts';
import { DEFAULT_HERMETIC_BUILD_BOUNDS } from '../../build/build-bounds-contract.ts';
import {
  assertDeclaredBuildData,
  type BuildDataSnapshot,
  buildDataEnvironment,
  describeBuildDataVerdict,
} from '../../build/build-data.ts';
import { type BuildMode, resolveBuildMode } from '../../build/build-mode.ts';
import { hermeticBuildEnvironment } from '../../build/hermetic-build.ts';
import {
  resolveDeclaredBuildBounds,
  runReleaseBuildWaves,
} from '../../build/release-build-waves.ts';
import { resolveReleaseBuildBatches } from '../../contract/commands.ts';
import { pinDeclaredBuildData } from '../build-inputs.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../command.ts';
import type { ReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { type ReusedOutputBindingMap, reusedOutputForProcess } from '../reused-output.ts';
import { writeWireKitDescriptors } from '../wire-kit-descriptors.ts';
import { verifyPreparedReleaseArtifact } from './prepare-artifact.ts';
import { builtOutputsOf } from './prepare-candidate.ts';

async function resolveDeclaredBuildData(
  options: ReleaseOptions,
  buildMode: BuildMode,
): Promise<{ snapshots: BuildDataSnapshot[]; names: Record<string, string> }> {
  const snapshots = await pinDeclaredBuildData(options);
  const verdict = assertDeclaredBuildData({
    declared: options.project.buildData,
    supplied: snapshots,
  });
  if (verdict.status === 'refused') {
    throw new Error(`build-input-refused: ${describeBuildDataVerdict(verdict)}`);
  }
  const names =
    buildMode === 'portable-artifact' && options.buildDataRoot
      ? buildDataEnvironment({
          declared: options.project.buildData,
          root: options.buildDataRoot,
        })
      : {};
  return { snapshots, names };
}

interface StableBuildExecutionHook {
  buildRoot: string;
  transferOutputs: () => Promise<void>;
}

export async function assertCleanTrackedFiles(root: string): Promise<void> {
  const dirty = (
    await runStageCommand({
      command: 'git',
      args: ['status', '--porcelain', '--untracked-files=no'],
      cwd: root,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout;
  if (dirty) throw new Error(`Release build changed tracked files:\n${dirty}`);
}

export async function executePreparedBuild(
  options: ReleaseOptions,
  layout: ReleaseLayout,
  releaseEnvironment: Record<string, string>,
  /** The outputs unselected processes keep running from the releases that built them. */
  reusedOutputBindings: ReusedOutputBindingMap,
  /** `prebuilt`: the commands already ran on this tree in a prewarm; resolve and check, run nothing. */
  commands: 'run' | 'prebuilt' = 'run',
  stableBuild?: StableBuildExecutionHook,
) {
  await verifyPreparedReleaseArtifact(options, layout.releaseRoot);
  const declaredBatches = options.releaseArtifact
    ? []
    : resolveReleaseBuildBatches(options.project, options.plan);
  const buildBatches = commands === 'prebuilt' ? [] : declaredBatches;
  const buildMode = resolveBuildMode(options.project);
  const { snapshots: suppliedBuildData, names: declaredDataNames } =
    await resolveDeclaredBuildData(options, buildMode);
  /*
   * A hermetic build is given declared names and nothing else. The restriction
   * used to live in a helper the engine never called, so `Bun.env` reached every
   * build command and the promise was false in the most literal way available.
   */
  const buildEnvironment =
    buildMode === 'portable-artifact'
      ? {
          ...hermeticBuildEnvironment({
            declared: options.project.environmentNames?.required ?? [],
            values: releaseEnvironment,
            ambient: Bun.env,
          }),
          ...declaredDataNames,
        }
      : releaseEnvironment;
  const bounds = await resolveDeclaredBuildBounds({
    declared:
      !options.releaseArtifact && buildMode === 'portable-artifact'
        ? (options.project.buildBounds ?? DEFAULT_HERMETIC_BUILD_BOUNDS)
        : [],
    building: declaredBatches.length > 0,
  });
  await runReleaseBuildWaves({
    root: stableBuild?.buildRoot ?? layout.releaseRoot,
    batches: buildBatches,
    environment: buildEnvironment,
    buildMode,
    wrapper: bounds.wrapper,
  });
  if (commands === 'run' && stableBuild) {
    await assertCleanTrackedFiles(stableBuild.buildRoot);
    await stableBuild.transferOutputs();
  }

  const built = options.plan ? new Set(builtOutputsOf(options.plan)) : null;
  if (commands === 'run')
    await writeWireKitDescriptors({
      project: options.project,
      releaseRoot: layout.releaseRoot,
      built: (output) =>
        !options.releaseArtifact &&
        (built === null ||
          [...built].some((entry) => entry.replace(/\/$/, '') === output)),
      carriedFrom: (process, output) =>
        reusedOutputForProcess(reusedOutputBindings, output, process)?.releaseRoot,
      run: (command) =>
        runStageCommand({
          ...command,
          ...boundedBuildCommand({
            wrapper: bounds.wrapper,
            command: command.command,
            args: command.args,
          }),
          env: { ...buildEnvironment, ...command.env },
          ...(buildMode === 'portable-artifact' ? { envPolicy: 'declared-only' } : {}),
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        }),
    });

  await assertCleanTrackedFiles(layout.releaseRoot);
  return {
    buildMode,
    bounds,
    suppliedBuildData,
    releaseEnvironment,
    buildEnvironment,
    ranBuilds: buildBatches.length > 0,
  };
}
