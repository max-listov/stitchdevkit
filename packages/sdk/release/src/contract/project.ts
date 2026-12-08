import type { z } from 'zod';
import { resolveReleaseObservationIdentity } from './observation.ts';
import {
  assertPlacementComplete,
  type PlacementNotApplicable,
} from './placement-applicability.ts';
import { ReleaseProjectSchema } from './project-validation.ts';
import { withWireKitProject } from './wire-kit.ts';

export type ReleaseProject = z.infer<typeof ReleaseProjectSchema>;
export type ReleaseProjectInput = z.input<typeof ReleaseProjectSchema>;

export function defineReleaseProject(project: ReleaseProjectInput): ReleaseProject {
  const parsed = ReleaseProjectSchema.parse(project);
  const { managedApplicationComponents: _omitComponents, ...withoutComponents } = parsed;
  const normalized =
    parsed.managedApplicationRuntime === undefined ? withoutComponents : parsed;
  return {
    ...normalized,
    processes: normalized.processes.map((process) =>
      process.wireServices
        ? {
            ...process,
            wireServices: withWireKitProject(process.wireServices, normalized.id),
          }
        : process,
    ),
  };
}

export function getReleaseProcesses(project: ReleaseProject) {
  return project.processes;
}

/** Strip evidence-only metadata before handing project context to decision capabilities. */
export function releaseDecisionProject(project: ReleaseProject): ReleaseProject {
  const { observation: _observation, ...decisionProject } = project;
  return decisionProject;
}

/**
 * The same judgement asked of a release project and the passport of its commit.
 *
 * Only a project with a runtime manifest has a placement: it is what the node registers as a
 * deployment, and a release without one leaves no row whose ports or routes anybody reads. A
 * placed site of this deployment's environment is a port and a route at once — a name that
 * answers on a listener — as the passport's owner reads it.
 */
export function assertReleasePlacementComplete(input: {
  project: ReleaseProject;
  placements: readonly { environment: string; port: number | null }[];
  notApplicable: PlacementNotApplicable;
}): void {
  const declaration = input.project.runtimeManifest;
  if (!declaration) return;
  const environment = resolveReleaseObservationIdentity(input.project)?.environment;
  const here = input.placements.filter((site) => site.environment === environment);
  assertPlacementComplete({
    declared: {
      /* A role of files is placed on a name and on no port: it is a route and not a port. */
      ports:
        (input.project.environmentNames?.ports.length ?? 0) > 0 ||
        here.some((site) => site.port !== null),
      routes: declaration.routes.length > 0 || here.length > 0,
    },
    notApplicable: input.notApplicable,
  });
}
