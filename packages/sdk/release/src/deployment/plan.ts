import path from 'node:path';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import type { EnvironmentFileState } from '../build/environment-file-state.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { getReleaseEnvironment } from '../contract/environment.ts';
import {
  type ReleaseProject,
  reachableReleaseProject,
  releaseDecisionProject,
} from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { classifySuiteAdoptionPaths } from '../plan/adoption-impact.ts';
import { planComponentRelease } from '../plan/component-plan.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../plan/component-plan-contract.ts';
import { ComponentSelectionRefusal } from '../plan/component-selection.ts';
import { classifyReleaseControlPlanePaths } from '../plan/control-plane-impact.ts';
import { applyEnvironmentFileRebuilds } from '../plan/environment-file-rebuild.ts';
import { analyzeReleaseImpact, listTrackedPathsAtSha } from '../plan/impact.ts';
import { resolveServingComponentImpact } from '../plan/serving-component-impact.ts';
import type { ServingComposition } from '../plan/serving-composition.ts';
import { isSnapshotCommit } from '../product/production-forwardness.ts';
import { classifyReleaseMetadataPaths } from '../release/metadata-impact.ts';
import { resolveActiveProductionSha } from '../transports/repository.ts';
import { assertReleaseRepository } from '../transports/snapshot.ts';

/**
 * The configuration a lookup on the node is made with. A plan on the node itself (an install) is
 * handed both SHAs and serves nothing yet, so only a plan that has to ask the node needs one.
 */
function reached(config: ReleaseDeployConfig<ReleaseProject>): ReleaseDeployConfig {
  const { sshHost } = config.project;
  if (sshHost === undefined)
    throw new Error(
      'deployment-plan-node-unreached: this plan asks the node for its releases, and the project is bound to no node it reaches; give it targetSha and activeSha',
    );
  return { ...config, project: reachableReleaseProject(config.project, sshHost) };
}

/**
 * A no-op that would skip a check somebody is owed is escalated, not trusted.
 *
 * Two reasons a commit can plan as a no-op while still needing to be judged.
 * The first was here already: a project with external build inputs or content
 * has state the diff cannot see, so the fingerprints have to be taken.
 *
 * The second is the one that published unverified. Control-plane and adoption
 * paths are subtracted from runtime impact because they change no serving
 * byte — true, and read as though it also meant they change nothing worth
 * verifying. It does not: a commit editing only the release configuration —
 * the process list, the probes, the runtime error patterns, the component
 * graph — used to publish its SHA without running a gate, a build or a
 * verification. That is the class of edit where a mistake costs the most,
 * because it changes not the product but the machinery that judges it.
 *
 * Escalating to full rather than inventing a "verify but activate nothing"
 * plan is deliberate. The engine binds every process it does not select
 * against the active release, so a plan selecting none is a plan that refuses
 * on a process the active release never had — which is exactly what a commit
 * adding a process to the configuration would do.
 *
 * The paths of a DevKit update are the exception to the second reason. An adoption path is set aside
 * only when the update left the runtime graph as it was, so the update is tooling by the receipts'
 * own statement, and the gate that judges the tree runs in the consumer's update before a commit
 * exists. The control plane edited beside it still escalates.
 */
function escalateUnjudgedNoOp(input: {
  config: ReleaseDeployConfig<ReleaseProject>;
  plan: ComponentReleasePlan;
  full: () => ComponentReleasePlan;
}): { basePlan: ComponentReleasePlan; forceExternalCheck: boolean } {
  const classifiedWithoutRuntimeImpact = input.plan.controlPlanePaths.some(
    (file) => !input.plan.adoptionPaths.includes(file),
  );
  const forceExternalCheck =
    input.plan.kind === 'no-op' &&
    (input.config.project.buildInputs.length > 0 ||
      input.config.project.content !== undefined ||
      classifiedWithoutRuntimeImpact);
  return { basePlan: forceExternalCheck ? input.full() : input.plan, forceExternalCheck };
}

export async function resolveDeploymentPlan(input: {
  config: ReleaseDeployConfig<ReleaseProject>;
  forceFull?: boolean;
  requestedComponents?: string[];
  servingComposition?: ServingComposition;
  servingCompositionKnown?: boolean;
  /** The state of the node's environment file, read with the serving composition. */
  environmentFile?: EnvironmentFileState;
  activeSha?: string | null;
  targetSha?: string;
  contentOverwriteScopes?: string[];
}): Promise<ComponentReleasePlan | null> {
  if (Object.hasOwn(input, 'intent'))
    throw new Error(
      'component-selection-refused: removed intent; use requestedComponents',
    );
  const graph = input.config.componentGraph;
  if (!graph) {
    if (input.forceFull || input.requestedComponents) {
      throw new Error(
        'Release component options require componentGraph in ReleaseDeployConfig',
      );
    }
    return null;
  }
  const targetSha =
    input.targetSha ?? (await assertReleaseRepository(reached(input.config)));
  const activeSha =
    input.activeSha === undefined
      ? await resolveActiveProductionSha(reached(input.config))
      : input.activeSha;
  let changedPaths = activeSha
    ? (
        await analyzeReleaseImpact({
          projectRoot: input.config.projectRoot,
          branch: input.config.project.branch,
          fromSha: activeSha,
          toSha: targetSha,
          policy: { ignoredPaths: graph.ignoredPaths },
        })
      ).changedPaths
    : await listTrackedPathsAtSha(input.config.projectRoot, targetSha);
  let componentRuntimePaths: Record<string, string[]> | undefined;
  let servingImpact:
    | Awaited<ReturnType<typeof resolveServingComponentImpact>>
    | undefined;
  if (activeSha && input.servingComposition) {
    const qualified = await resolveServingComponentImpact({
      config: reached(input.config),
      composition: input.servingComposition,
      targetSha,
      logicalSha: activeSha,
    });
    servingImpact = qualified;
    changedPaths.push(...qualified.changedPaths);
    componentRuntimePaths = qualified.componentRuntimePaths;
  }
  changedPaths = [...new Set(changedPaths)].sort();
  const releaseMetadataPaths =
    servingImpact?.releaseMetadataPaths ??
    (activeSha
      ? await classifyReleaseMetadataPaths({
          root: input.config.projectRoot,
          from: activeSha,
          to: targetSha,
          paths: changedPaths,
          unit: input.config.project.productRelease?.unit,
          graph,
        })
      : []);
  const adoptionPaths =
    servingImpact?.adoptionPaths ??
    (activeSha
      ? await classifySuiteAdoptionPaths({
          projectRoot: input.config.projectRoot,
          activeSha,
          targetSha,
          changedPaths,
        })
      : []);
  const activeIsSnapshot =
    activeSha !== null &&
    (await isSnapshotCommit({
      repositoryRoot: input.config.projectRoot,
      sha: activeSha,
    }));
  const controlPlanePaths =
    servingImpact?.controlPlanePaths ??
    classifyReleaseControlPlanePaths({
      projectRoot: input.config.projectRoot,
      runnerEntrypoint: input.config.runnerEntrypoint,
      changedPaths,
      runtimeInputs: [
        ...input.config.project.processes.map((one) => one.executable),
        ...graph.components.flatMap((one) => one.runtimeInputs ?? []),
      ],
    });
  const planInput = {
    graph,
    gateDefinitions: input.config.project.componentCommands?.gates ?? {},
    buildDefinitions: input.config.project.componentCommands?.builds ?? {},
    probeDefinitions: input.config.project.probes,
    changedPaths,
    componentRuntimePaths,
    adoptionPaths,
    controlPlanePaths,
    releaseMetadataPaths,
    /*
     * Returning from a workspace snapshot rebuilds everything, because the diff against a
     * snapshot describes the wrong thing. The committed fix usually equals the
     * snapshot byte for byte — that is the point of committing it — and an empty
     * diff plans a no-op: the release publishes, reports success, and leaves
     * production running the snapshot's own build forever. Where the commit
     * does differ, the diff is against uncommitted work rather than against
     * released history, so a selective plan is derived from a comparison that
     * describes no release at all.
     */
    forceFull:
      input.forceFull === true ||
      (!input.requestedComponents &&
        (activeSha === null || (activeIsSnapshot && activeSha !== targetSha))),
    ...(input.requestedComponents
      ? { requestedComponents: input.requestedComponents }
      : {}),
  };
  const initialPlan = planComponentRelease(planInput);
  if (
    input.requestedComponents &&
    input.servingCompositionKnown !== false &&
    !input.servingComposition &&
    initialPlan.selection?.retained.some(
      (id) => (graph.components.find((one) => one.id === id)?.processes.length ?? 0) > 0,
    )
  )
    throw new ComponentSelectionRefusal(
      'serving-composition-unavailable',
      initialPlan.selection.retained,
      'partial publication requires the serving identities of retained processes',
    );
  const environment = applyEnvironmentFileRebuilds({
    plan: initialPlan,
    components: graph.components,
    servingComposition: input.servingComposition,
    current: input.environmentFile,
    buildsInPlace: resolveBuildMode(input.config.project) === 'build-in-place',
    environmentFile: input.config.project.environmentFile,
    replan: (rebuild) =>
      planComponentRelease({ ...planInput, environmentRebuilds: rebuild }),
  });
  const { basePlan, forceExternalCheck } = escalateUnjudgedNoOp({
    config: input.config,
    plan: environment.plan,
    full: () => planComponentRelease({ ...planInput, forceFull: true }),
  });
  const selectedComponents = new Set(basePlan.components);
  const retainedDisabled = Object.entries(
    input.servingComposition?.processes ?? {},
  ).filter(([name]) => basePlan.disabledProcesses?.includes(name));
  const processOutputs = {
    ...basePlan.processOutputs,
    ...Object.fromEntries(
      retainedDisabled.map(([name, binding]) => [
        name,
        Object.keys(binding.outputs).sort(),
      ]),
    ),
  };
  const buildInputProviderIds = input.config.project.buildInputs
    .filter(
      (provider) =>
        provider.components.some((component) => selectedComponents.has(component)) ||
        (provider.builds ?? []).some((build) => basePlan.builds.includes(build)),
    )
    .map((provider) => provider.id)
    .sort();
  const releaseRoot = path.join(
    releaseRuntimeRoot(input.config.project),
    'releases',
    targetSha,
  );
  const stateRoot = path.join(releaseRuntimeRoot(input.config.project), 'state');
  const buildInputEnvironment = getReleaseEnvironment(input.config.project, {
    sha: targetSha,
    releaseRoot,
    stateRoot,
  });
  const buildInputFingerprints: Record<string, string> = Object.fromEntries(
    await Promise.all(
      input.config.project.buildInputs
        .filter((provider) => buildInputProviderIds.includes(provider.id))
        .sort((left, right) => left.id.localeCompare(right.id))
        .map(
          async (provider): Promise<[string, string]> => [
            provider.id,
            Sha256HexSchema.parse(
              await provider.fingerprint({
                project: releaseDecisionProject(input.config.project),
                sha: targetSha,
                releaseRoot,
                stateRoot,
                environment: buildInputEnvironment,
              }),
            ),
          ],
        ),
    ),
  );
  const contentSelected =
    input.config.project.content?.components.some((component) =>
      selectedComponents.has(component),
    ) ?? false;
  if (contentSelected && input.config.project.content) {
    const inspection = await input.config.project.content.inspect({
      project: releaseDecisionProject(input.config.project),
      sha: targetSha,
      releaseRoot: input.config.projectRoot,
      stateRoot,
      environment: getReleaseEnvironment(input.config.project, {
        sha: targetSha,
        releaseRoot: input.config.projectRoot,
        stateRoot,
      }),
    });
    const desiredFingerprint = Sha256HexSchema.parse(inspection.desiredFingerprint);
    for (const providerId of input.config.project.content.buildInputProviderIds ?? []) {
      if (!buildInputProviderIds.includes(providerId)) {
        throw new Error(
          `Content build input provider is outside the selected release: ${providerId}`,
        );
      }
      buildInputFingerprints[providerId] = desiredFingerprint;
    }
  }
  const contentOverwriteScopes = [...new Set(input.contentOverwriteScopes ?? [])].sort();
  const allowedScopes = new Set(input.config.project.content?.overwriteScopes ?? []);
  for (const scope of contentOverwriteScopes) {
    if (!allowedScopes.has(scope))
      throw new Error(`Unknown content overwrite scope: ${scope}`);
  }
  const plan = ComponentReleasePlanSchema.parse({
    ...basePlan,
    processOutputs,
    reusedOutputs: [
      ...new Set([
        ...basePlan.reusedOutputs,
        ...retainedDisabled.flatMap(([, binding]) => Object.keys(binding.outputs)),
      ]),
    ].sort(),
    ...(input.servingComposition ? { servingComposition: input.servingComposition } : {}),
    ...(basePlan.selection
      ? {
          selection: {
            ...basePlan.selection,
            liveMutations: {
              ...basePlan.selection.liveMutations,
              content:
                contentSelected && input.config.project.content
                  ? [input.config.project.content.id]
                  : [],
            },
          },
        }
      : {}),
    targetBindingStrategy: input.config.project.processActivation.targetBindingStrategy,
    ...(forceExternalCheck
      ? { reason: 'external build inputs require a production identity check' }
      : {}),
    buildInputProviderIds,
    buildInputFingerprints,
    contentActions:
      contentSelected && input.config.project.content
        ? [input.config.project.content.id]
        : [],
    contentOverwriteScopes,
    ...(environment.rebuilds.length > 0
      ? { environmentFileRebuilds: environment.rebuilds }
      : {}),
  });
  return plan;
}
