import type { z } from 'zod';
import { RepositoryProductReleaseDeclarationSchema } from '../product/product-release-contract.ts';
import { ReleaseProjectBaseSchema } from './project-schema.ts';
import {
  validateBuildDeclarations,
  validateBuildOwnership,
  validateRuntimeErrorSignals,
  validateStateDirectories,
} from './project-validation-build.ts';
import {
  validateHostRequirementIds,
  validateProbes,
} from './project-validation-probes.ts';
import {
  validateProcessDeclarations,
  validateProcessRuntime,
  validateRuntimeStatePathOverlap,
} from './project-validation-processes.ts';
import {
  validateDatabaseMaintenance,
  validateHostApps,
  validateRuntimeManifest,
} from './project-validation-runtime.ts';
import type { ReleaseProjectBase } from './project-validation-types.ts';
import { validateProcessWireServices } from './project-validation-wire.ts';
import {
  type NormalizedProductionRuntimeManifestDeclaration,
  normalizeDeclaredRuntimeManifest,
  type ProductionRuntimeManifestDeclaration,
} from './runtime-manifest.ts';

/**
 * The fields a repository never states: the release machine's alias of the node, and the node's
 * facts — its roots, its environment file, and the web server that reads the files it serves.
 */
const BOUND_PROJECT_KEYS: {
  sshHost: true;
  repositoryRoot: true;
  runtimeRoot: true;
  environmentFile: true;
  deploymentReaders: true;
} = {
  sshHost: true,
  repositoryRoot: true,
  runtimeRoot: true,
  environmentFile: true,
  deploymentReaders: true,
};

/**
 * The project a repository states: every field but the node's facts, and a product release without
 * the registry file the node keeps. A fact written here is refused as a key the schema does not know.
 */
export const RepositoryReleaseProjectBaseSchema = ReleaseProjectBaseSchema.omit(
  BOUND_PROJECT_KEYS,
).extend({ productRelease: RepositoryProductReleaseDeclarationSchema.optional() });

/**
 * Each check is a function of its own; the order below is the order the refusals are reported in.
 * None reads a node fact, so the repository half and the bound project are judged alike.
 */
function validateReleaseProject(project: ReleaseProjectBase, ctx: z.RefinementCtx): void {
  validateProcessDeclarations(project, ctx);
  validateProcessWireServices(project, ctx);
  validateBuildDeclarations(project, ctx);
  validateRuntimeErrorSignals(project, ctx);
  validateProcessRuntime(project, ctx);
  validateRuntimeManifest(project, ctx);
  validateHostApps(project, ctx);
  validateRuntimeStatePathOverlap(project, ctx);
  validateDatabaseMaintenance(project, ctx);
  validateProbes(project, ctx);
  validateHostRequirementIds(project, ctx);
  validateBuildOwnership(project, ctx);
  validateStateDirectories(project, ctx);
  if (project.productRelease && project.productReleaseNotApplicable !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['productReleaseNotApplicable'],
      message: 'productReleaseNotApplicable cannot be declared alongside productRelease',
    });
  }
  if (
    project.availabilityMeasurement &&
    project.availabilityMeasurementNotApplicable !== undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['availabilityMeasurementNotApplicable'],
      message:
        'availabilityMeasurementNotApplicable cannot be declared alongside availabilityMeasurement',
    });
  }
  if (
    project.processActivation.targetBindingStrategy === 'zero-downtime' &&
    project.availabilityMeasurementNotApplicable !== undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['availabilityMeasurementNotApplicable'],
      message:
        'availabilityMeasurementNotApplicable cannot be declared with zero-downtime targetBindingStrategy',
    });
  }
}

function normalizeProjectRuntimeManifest<
  T extends {
    id: string;
    runtimeManifest?: ProductionRuntimeManifestDeclaration | undefined;
  },
>(
  project: T,
): Omit<T, 'runtimeManifest'> & {
  runtimeManifest?: NormalizedProductionRuntimeManifestDeclaration | undefined;
} {
  const { runtimeManifest, ...rest } = project;
  if (runtimeManifest === undefined) return rest;
  return {
    ...rest,
    runtimeManifest: normalizeDeclaredRuntimeManifest(runtimeManifest, project.id),
  };
}

/** A release project the engine can run: the repository half and the node's facts. */
export const ReleaseProjectSchema = ReleaseProjectBaseSchema.superRefine(
  validateReleaseProject,
).transform(normalizeProjectRuntimeManifest);

/** The repository half of a release project, before it is bound to a node. */
export const RepositoryReleaseProjectSchema =
  RepositoryReleaseProjectBaseSchema.superRefine(validateReleaseProject).transform(
    normalizeProjectRuntimeManifest,
  );
