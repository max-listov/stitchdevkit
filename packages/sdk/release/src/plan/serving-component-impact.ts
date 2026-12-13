import path from 'node:path';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { classifyReleaseMetadataPaths } from '../release/metadata-impact.ts';
import { classifySuiteAdoptionPaths } from './adoption-impact.ts';
import { ComponentSelectionRefusal, publicationOf } from './component-selection.ts';
import { classifyReleaseControlPlanePaths } from './control-plane-impact.ts';
import { analyzeReleaseImpact, listTrackedPathsAtSha } from './impact.ts';
import { matchesReleasePath } from './release-path-pattern.ts';
import type { ServingComposition } from './serving-composition.ts';

/**
 * Shared paths belong to each process's serving revision, not to the last calendar release.
 * A process the serving release does not run yet (a new role, or a supervisor move that renames
 * the process) has no revision to compare with: its component is measured from nothing, every
 * input it tracks at the target, so it is published rather than refused.
 */
export async function resolveServingComponentImpact(input: {
  config: ReleaseDeployConfig;
  composition: ServingComposition;
  targetSha: string;
  logicalSha?: string;
}): Promise<{
  changedPaths: string[];
  componentRuntimePaths: Record<string, string[]>;
  releaseMetadataPaths: string[];
  adoptionPaths: string[];
  controlPlanePaths: string[];
}> {
  const graph = input.config.componentGraph;
  if (!graph) throw new Error('Serving component impact requires a component graph');
  const runtimeRoot = releaseRuntimeRoot(input.config.project);
  for (const [name, binding] of Object.entries(input.composition.processes))
    if (
      path.resolve(binding.releaseRoot) !==
      path.join(runtimeRoot, 'releases', binding.sha)
    )
      throw new ComponentSelectionRefusal(
        'serving-root-mismatch',
        [name],
        'serving root must belong to the declared runtime and exact source SHA',
      );
  const byId = new Map(graph.components.map((one) => [one.id, one]));
  const inputsOf = (id: string, seen = new Set<string>()): string[] => {
    if (seen.has(id)) return [];
    seen.add(id);
    const one = byId.get(id);
    return one
      ? [...one.inputs, ...one.dependencies.flatMap((dep) => inputsOf(dep, seen))]
      : [];
  };
  interface Difference {
    raw: string[];
    runtime: string[];
    releaseMetadataPaths: string[];
    adoptionPaths: string[];
    controlPlanePaths: string[];
  }
  const differences = new Map<string, Difference>();
  const differenceFrom = async (baseline: string): Promise<Difference> => {
    const cached = differences.get(baseline);
    if (cached) return cached;
    const raw = (
      await analyzeReleaseImpact({
        projectRoot: input.config.projectRoot,
        branch: input.config.project.branch,
        fromSha: baseline,
        toSha: input.targetSha,
        policy: { ignoredPaths: graph.ignoredPaths },
      })
    ).changedPaths;
    const [releaseMetadata, adoption] = await Promise.all([
      classifyReleaseMetadataPaths({
        root: input.config.projectRoot,
        from: baseline,
        to: input.targetSha,
        paths: raw,
        unit: input.config.project.productRelease?.unit,
        graph,
      }),
      classifySuiteAdoptionPaths({
        projectRoot: input.config.projectRoot,
        activeSha: baseline,
        targetSha: input.targetSha,
        changedPaths: raw,
      }),
    ]);
    const control = classifyReleaseControlPlanePaths({
      projectRoot: input.config.projectRoot,
      runnerEntrypoint: input.config.runnerEntrypoint,
      changedPaths: raw,
      runtimeInputs: [
        ...input.config.project.processes.map((one) => one.executable),
        ...graph.components.flatMap((one) => one.runtimeInputs ?? []),
      ],
    });
    const difference = {
      raw,
      releaseMetadataPaths: releaseMetadata,
      adoptionPaths: adoption,
      controlPlanePaths: control,
      runtime: raw.filter(
        (file) =>
          !adoption.includes(file) &&
          !releaseMetadata.includes(file) &&
          (!control.includes(file) ||
            graph.components.some((one) =>
              matchesReleasePath(file, one.runtimeInputs ?? []),
            )),
      ),
    };
    differences.set(baseline, difference);
    return difference;
  };
  let trackedAtTarget: Promise<string[]> | undefined;
  const componentRuntimePaths: Record<string, string[]> = {};
  for (const component of graph.components) {
    if (!publicationOf(component).enabled || component.processes.length === 0) continue;
    const qualified = new Set<string>();
    const relevant = inputsOf(component.id);
    const baselines = new Set<string>();
    let unserved = false;
    for (const name of component.processes) {
      const binding = input.composition.processes[name];
      if (binding) baselines.add(binding.sha);
      else unserved = true;
    }
    for (const baseline of baselines) {
      const difference = await differenceFrom(baseline);
      for (const file of difference.runtime)
        if (matchesReleasePath(file, relevant)) qualified.add(file);
    }
    if (unserved) {
      trackedAtTarget ??= listTrackedPathsAtSha(
        input.config.projectRoot,
        input.targetSha,
      );
      for (const file of await trackedAtTarget)
        if (matchesReleasePath(file, relevant)) qualified.add(file);
    }
    componentRuntimePaths[component.id] = [...qualified].sort();
  }
  if (input.logicalSha) await differenceFrom(input.logicalSha);
  const changedPaths = [
    ...new Set([...differences.values()].flatMap((one) => one.raw)),
  ].sort();
  const classifiedPaths = (
    field: 'releaseMetadataPaths' | 'adoptionPaths' | 'controlPlanePaths',
  ) =>
    changedPaths.filter((file) =>
      [...differences.values()]
        .filter((one) => one.raw.includes(file))
        .every((one) => one[field].includes(file)),
    );
  return {
    changedPaths,
    componentRuntimePaths,
    releaseMetadataPaths: classifiedPaths('releaseMetadataPaths'),
    adoptionPaths: classifiedPaths('adoptionPaths'),
    controlPlanePaths: classifiedPaths('controlPlanePaths'),
  };
}
