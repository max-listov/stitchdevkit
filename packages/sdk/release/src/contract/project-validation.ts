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
import { validateProcessWireServices } from './project-validation-wire.ts';

/**
 * A release project the engine can run. Each check is a function of its own; the order below is the
 * order the refusals are reported in.
 */
export const ReleaseProjectSchema = ReleaseProjectBaseSchema.superRefine(
  (project, ctx) => {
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
        message:
          'productReleaseNotApplicable cannot be declared alongside productRelease',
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
  },
);
