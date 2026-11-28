import { canonicalJson } from '../../../../src/index.ts';
import { getReleaseProcesses } from '../../contract/project.ts';
import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../../process/process-binding.ts';
import { assertBindingRoot } from '../../process/process-binding.ts';
import { readRuntimeGenerationInventory } from '../../runtime/generation-read.ts';
import { hashOutputTrees, hashOutputTreesVerbatim } from '../candidate.ts';
import { createReleaseLayout } from '../layout.ts';
import type { readReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';

export function processNames(options: ReleaseOptions): string[] {
  return getReleaseProcesses(options.project)
    .filter(
      (process) =>
        !options.plan || options.plan.processOutputs[process.name] !== undefined,
    )
    .map((process) => process.name)
    .sort();
}

export function assertExactKeys(
  label: string,
  expected: string[],
  value: Record<string, unknown>,
): void {
  const actual = Object.keys(value).sort();
  if (
    actual.length !== expected.length ||
    actual.some((name, index) => name !== expected[index])
  ) {
    throw new Error(`${label} keys differ: ${actual.join(', ')}`);
  }
}

export function assertSnapshotMatchesBinding(
  name: string,
  snapshot: ReleaseProcessSnapshot | undefined,
  binding: ReleaseProcessBinding,
): void {
  if (snapshot?.status !== 'online') {
    throw new Error(`Process is not healthy before activation: ${name}`);
  }
  if (!snapshot.definitionCanonical) {
    throw new Error(`Process definition drifted before activation: ${name}`);
  }
  if (
    snapshot.releaseSha !== binding.sha ||
    snapshot.releaseRoot !== binding.releaseRoot
  ) {
    throw new Error(`Process runtime binding drifted before activation: ${name}`);
  }
}

/**
 * The digest a binding recorded before declared runtime-state paths stopped
 * counting toward output identity.
 *
 * A binding written by an older engine hashed the SHA-scoped state link by its
 * text, so its digest cannot equal one taken under the current rule even when
 * not a byte of the tree has moved — and the first release after the upgrade
 * would fail with `changed in its runtime root`, which is the one thing that
 * did not happen. The reconciliation is accepted only on the strongest evidence
 * there is: the tree hashes identically to the record when *every* entry is
 * counted, including the ones the rule now leaves out. Anything else, a real
 * write included, falls through to the refusal unchanged.
 *
 * It is self-limiting. The reconciled digest is what gets recorded, so the
 * branch cannot fire twice for the same binding, and for a project that
 * declares no runtime-state paths the two rules agree and it never fires at
 * all.
 */
export async function reconcileRecordedOutputs(input: {
  outputs: string[];
  previous: ReleaseProcessBinding;
  observedOutputs: Record<string, string>;
}): Promise<Record<string, string>> {
  const recorded = input.previous.outputs;
  if (canonicalJson(input.observedOutputs) === canonicalJson(recorded)) return recorded;
  const verbatim = await hashOutputTreesVerbatim(
    input.previous.releaseRoot,
    input.outputs,
  );
  return canonicalJson(verbatim) === canonicalJson(recorded)
    ? input.observedOutputs
    : recorded;
}

export function outputsForProcess(
  name: string,
  processOutputs: Record<string, string[]>,
  outputTrees: Record<string, string>,
): Record<string, string> {
  const outputs = processOutputs[name];
  if (!outputs || outputs.length === 0) {
    throw new Error(`Process has no declared runtime outputs: ${name}`);
  }
  const entries: Array<[string, string]> = [];
  for (const output of outputs) {
    const digest = outputTrees[output];
    if (!digest) throw new Error(`Process output digest is missing: ${name}:${output}`);
    entries.push([output, digest]);
  }
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
}

export async function deriveObservedBindings(input: {
  options: ReleaseOptions;
  snapshots: Record<string, ReleaseProcessSnapshot>;
  processOutputs: Record<string, string[]>;
}): Promise<Record<string, ReleaseProcessBinding>> {
  const layout = createReleaseLayout(input.options);
  const bindings: Record<string, ReleaseProcessBinding> = {};
  for (const [name, snapshot] of Object.entries(input.snapshots)) {
    if (!processNames(input.options).includes(name)) continue;
    const outputs =
      snapshot.runtimeGeneration?.process.outputs ?? input.processOutputs[name];
    if (!outputs) throw new Error(`Process output declaration is missing: ${name}`);
    const binding: ReleaseProcessBinding = {
      sha: snapshot.releaseSha,
      releaseRoot: snapshot.releaseRoot,
      runtimeGeneration: snapshot.runtimeGeneration,
      releaseEnvironment: snapshot.releaseEnvironment,
      supervisorDefinitionSha256: snapshot.supervisorDefinitionSha256,
      outputs: await hashOutputTrees(snapshot.releaseRoot, outputs, {
        runtimeStatePaths: snapshot.runtimeGeneration
          ? Object.values(
              await readRuntimeGenerationInventory(
                {
                  project: input.options.project,
                  sha: input.options.sha,
                  releaseRoot: layout.releaseRoot,
                  stateRoot: layout.stateRoot,
                  currentLink: layout.currentLink,
                },
                { sha: snapshot.releaseSha, releaseRoot: snapshot.releaseRoot },
              ),
            ).flatMap((generation) => generation.process.runtimeStatePaths)
          : input.options.project.processes.flatMap(
              (process) => process.runtimeStatePaths,
            ),
      }),
    };
    assertBindingRoot(layout.releasesRoot, { kind: 'Process', name }, binding);
    bindings[name] = binding;
  }
  return bindings;
}

export function processOutputsForActivation(
  options: ReleaseOptions,
  metadata: Awaited<ReturnType<typeof readReleaseMetadata>>,
): Record<string, string[]> {
  if (
    options.command === 'rollback' &&
    metadata.processActivation &&
    Object.keys(metadata.processActivation.bindings).length > 0
  ) {
    return Object.fromEntries(
      Object.entries(metadata.processActivation.bindings).map(([name, binding]) => [
        name,
        Object.keys(binding.outputs).sort(),
      ]),
    );
  }
  if (options.plan) return options.plan.processOutputs;
  return Object.fromEntries(
    getReleaseProcesses(options.project).map((process) => [
      process.name,
      [...process.outputs].sort(),
    ]),
  );
}

export function selectedProcessesForActivation(
  options: ReleaseOptions,
  metadata: Awaited<ReturnType<typeof readReleaseMetadata>>,
  allNames: string[],
): string[] {
  if (options.command !== 'rollback') {
    return (options.plan?.processes ?? allNames).toSorted();
  }
  if (options.rollbackProcesses) return options.rollbackProcesses.toSorted();

  /*
   * A retained selective generation is a mixed binding set, not a full copy of
   * every declared output. Its immutable activation evidence is therefore the
   * authority for what that generation can restore. Defaulting an explicit
   * rollback to every project process made the engine stat an unselected
   * process under the selective release root and fail with ENOENT, even though
   * that process remained correctly bound to its own retained root.
   *
   * Older full-release evidence already records every process. The fallback is
   * only for pre-scope metadata and preserves the historical full rollback.
   */
  const recorded = metadata.processActivation?.selectedProcesses ?? [];
  return (recorded.length > 0 ? recorded : allNames).toSorted();
}
