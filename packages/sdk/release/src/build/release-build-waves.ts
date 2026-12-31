import type { ReleaseCommand } from '../contract/command-schema.ts';
import { resolveReleaseCommand } from '../contract/environment.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';
import { describeWaveAdmission, orderWaveAdmission } from './build-admission-order.ts';
import {
  type BuildBoundResolution,
  boundedBuildCommand,
  describeBuildBoundResolution,
  resolveBuildBounds,
} from './build-bounds.ts';
import type { BuildBound } from './build-bounds-contract.ts';
import type { BuildMode } from './build-mode.ts';
import { buildExecution } from './build-resource-context.ts';
import { declaredStageConcurrency, inWaves } from './stage-concurrency.ts';

/**
 * The bounds a build runs behind, resolved before its first command.
 *
 * A declared bound is imposed by denying the input, here, before the first build command runs.
 * A machine that cannot deny it refuses the release rather than building anyway: bytes whose
 * evidence names a bound nobody held are the defect this exists to remove, and they are
 * indistinguishable afterwards.
 */
export async function resolveDeclaredBuildBounds(input: {
  declared: readonly BuildBound[];
  /** Whether any build command will run; nothing is probed for a release that builds nothing. */
  building: boolean;
}): Promise<Extract<BuildBoundResolution, { status: 'bounded' }>> {
  const bounds: BuildBoundResolution =
    input.building && input.declared.length > 0
      ? await resolveBuildBounds({ bounds: input.declared })
      : { status: 'bounded', bounds: [...input.declared], wrapper: [] };
  if (bounds.status === 'refused') {
    throw new Error(`build-bound-refused: ${describeBuildBoundResolution(bounds)}`);
  }
  if (bounds.bounds.length > 0) {
    operatorLine(`→ build bounds: ${describeBuildBoundResolution(bounds)}`);
  }
  return bounds;
}

/**
 * Run the build commands of a release in their waves, in one tree.
 *
 * One implementation for the node that builds a candidate and for the machine that builds the
 * bytes a node will only receive: the waves, their concurrency, the bound wrapper and the
 * declared-only environment of a portable build are the same build wherever it runs.
 */
export async function runReleaseBuildWaves(input: {
  root: string;
  batches: readonly (readonly ReleaseCommand[])[];
  environment: Record<string, string>;
  buildMode: BuildMode;
  wrapper: readonly string[];
}): Promise<void> {
  /* Undeclared, a wave is unbounded. */
  const stageConcurrency = declaredStageConcurrency();
  if (stageConcurrency !== undefined) {
    operatorLine(`→ stage concurrency declared by the node: ${stageConcurrency}`);
  }
  for (const [index, batch] of input.batches.entries()) {
    operatorLine(
      `→ release build wave ${index + 1}/${input.batches.length}: ${batch.length}`,
    );
    const ordered = orderWaveAdmission(batch, buildExecution.getStore()?.policy ?? null);
    const order = describeWaveAdmission(ordered);
    if (order !== null) operatorLine(order);
    const outcomes = await inWaves(
      ordered,
      stageConcurrency,
      async ({ command, turn }) => {
        try {
          const resolved = resolveReleaseCommand(input.root, command);
          await runStageCommand({
            ...resolved,
            admission: turn,
            ...boundedBuildCommand({
              wrapper: input.wrapper,
              command: resolved.command,
              args: resolved.args,
            }),
            env: input.environment,
            ...(input.buildMode === 'portable-artifact'
              ? { envPolicy: 'declared-only' }
              : {}),
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          });
          return null;
        } catch (error) {
          return error instanceof Error ? error : new Error('Release build failed');
        } finally {
          /* A build that never reached its guard must not hold the next one of its class. */
          turn.admitted();
        }
      },
    );
    const failures = outcomes.filter((error) => error !== null);
    if (failures.length > 0) {
      throw new AggregateError(failures, `Release build wave ${index + 1} failed`);
    }
  }
}
