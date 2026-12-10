import type { z } from 'zod';
import type { ManagedApplicationGateScripts } from '../contract/managed-application-gates.ts';
import {
  managedApplicationGates,
  optionalComponentGates,
} from '../contract/managed-application-gates.ts';
import type { DeploymentRouteRole } from '../contract/routing.ts';
import type { RuntimeResourceBudgetSchema } from '../contract/runtime-manifest.ts';
import type { SingleInstanceDeclaration } from '../contract/single-instance.ts';
import {
  type ManagedWireService,
  managedWireServiceRefusals,
} from '../node/service/managed-application-wire-service.ts';
import {
  type ApplicationRole,
  type ExclusiveResourceSchema,
  resolveApplicationRoles,
} from './application-role.ts';
import {
  applicationRoleRefusals,
  exclusiveResourceRefusals,
} from './application-role-validation.ts';
import {
  type ManagedApplicationPart,
  managedApplicationPartRefusals,
  partStaticTargetId,
} from './managed-application-parts.ts';
import { hasPerRoleComponents } from './managed-application-role-components.ts';
import {
  roleComponentGateIds,
  roleGateRefusals,
} from './managed-application-role-gates.ts';
import {
  roleBuildRefusals,
  roleComponentRefusals,
  runtimeStatePathRefusals,
} from './managed-application-role-validation.ts';
import {
  type ManagedApplicationResourceLimits,
  type ManagedApplicationUniversalGate,
  managedApplicationUniversalGateRefusals,
} from './managed-application-universal-gates.ts';

type ExclusiveResource = z.infer<typeof ExclusiveResourceSchema>;
type RuntimeResourceBudget = z.infer<typeof RuntimeResourceBudgetSchema>;

export interface ManagedApplicationDeclarationCandidate {
  id: string;
  packageRoot: string;
  entrypoint?: string | undefined;
  inputs?: readonly string[] | undefined;
  outputs?: readonly string[] | undefined;
  runtimeStatePaths?: readonly string[] | undefined;
  parts?: readonly ManagedApplicationPart[] | undefined;
  dependencies?: readonly string[] | undefined;
  scripts: ManagedApplicationGateScripts & { build?: string | undefined };
  universalGates?: readonly ManagedApplicationUniversalGate[] | undefined;
  resourceLimits?: ManagedApplicationResourceLimits | undefined;
  runtime: {
    wireServices?: readonly ManagedWireService[] | undefined;
    handshake?: unknown;
  };
  resourceBudget: RuntimeResourceBudget;
  exclusive?: ExclusiveResource | undefined;
  singleInstance?: SingleInstanceDeclaration | undefined;
  roles: readonly ApplicationRole[];
  logs?: unknown;
  routes: readonly DeploymentRouteRole[];
}

function addRefusals(
  context: z.RefinementCtx,
  refusals: readonly { path: (string | number)[]; message: string }[],
  prefix: readonly (string | number)[] = [],
): void {
  for (const refusal of refusals) {
    context.addIssue({
      code: 'custom',
      path: [...prefix, ...refusal.path],
      message: refusal.message,
    });
  }
}

function resolveCoreEntryAndOutputs(
  value: ManagedApplicationDeclarationCandidate,
  context: z.RefinementCtx,
): { effectiveEntrypoint: string; effectiveOutputs: string[] } | null {
  const allRolesHaveInputs =
    value.roles.length > 0 && value.roles.every((role) => role.inputs !== undefined);
  const allRolesHaveOutputs =
    value.roles.length > 0 && value.roles.every((role) => role.outputs !== undefined);
  const effectiveEntrypoint = value.entrypoint ?? value.roles[0]?.entrypoint;
  const effectiveInputs =
    value.inputs ??
    (allRolesHaveInputs
      ? [...new Set(value.roles.flatMap((role) => role.inputs ?? []))]
      : undefined);
  const effectiveOutputs =
    value.outputs ??
    (allRolesHaveOutputs
      ? [...new Set(value.roles.flatMap((role) => role.outputs ?? []))]
      : undefined);

  if (effectiveEntrypoint === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['entrypoint'],
      message: 'managed application entrypoint is required when no roles are declared',
    });
  }
  if (effectiveInputs === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['inputs'],
      message:
        'managed application inputs are required unless every role declares its own inputs',
    });
  }
  if (effectiveOutputs === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['outputs'],
      message:
        'managed application outputs are required unless every role declares its own outputs',
    });
  }
  addRefusals(
    context,
    roleBuildRefusals({
      roles: value.roles,
      applicationBuildScript: value.scripts.build,
    }),
  );
  if (effectiveEntrypoint === undefined || effectiveOutputs === undefined) return null;
  if (new Set(effectiveOutputs).size !== effectiveOutputs.length) {
    context.addIssue({
      code: 'custom',
      path: ['outputs'],
      message: 'managed application outputs must be unique',
    });
  }
  return { effectiveEntrypoint, effectiveOutputs: [...effectiveOutputs] };
}

function validateShorthandAndExclusiveFields(
  value: ManagedApplicationDeclarationCandidate,
  effectiveEntrypoint: string,
  effectiveOutputs: readonly string[],
  context: z.RefinementCtx,
): void {
  if (value.runtimeStatePaths !== undefined && value.roles.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['runtimeStatePaths'],
      message:
        'an application of several roles declares runtimeStatePaths on each role that owns them',
    });
  }
  if (value.roles.length === 0 && value.runtimeStatePaths !== undefined) {
    addRefusals(
      context,
      runtimeStatePathRefusals({
        paths: value.runtimeStatePaths,
        outputs: effectiveOutputs,
        entrypoints: [effectiveEntrypoint],
        issuePath: ['runtimeStatePaths'],
      }),
    );
  }
  if (value.runtime.handshake !== undefined && value.roles.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['runtime', 'handshake'],
      message:
        'an application of several roles declares its handshake on each role that sends it',
    });
  }
  if (value.exclusive && value.roles.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['exclusive'],
      message:
        'an application of several roles declares its exclusive resource on the role that holds it',
    });
  }
  if (value.singleInstance !== undefined && value.roles.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['singleInstance'],
      message:
        'an application of several roles declares singleInstance on each role that cannot run two instances',
    });
  }
  const roleIdSet = new Set(value.roles.map((role) => role.id));
  const hasUnknownRoleDependency = value.roles.some((role) =>
    (role.dependsOn ?? []).some((dependencyId) => !roleIdSet.has(dependencyId)),
  );
  if (!hasUnknownRoleDependency) {
    addRefusals(
      context,
      exclusiveResourceRefusals({
        roles: resolveApplicationRoles({
          applicationId: value.id,
          entrypoint: effectiveEntrypoint,
          roles: value.roles,
          resourceBudget: value.resourceBudget,
          exclusive: value.exclusive,
          singleInstance: value.singleInstance,
          runtimeStatePaths: value.runtimeStatePaths,
        }),
      }),
    );
  }
  if (value.logs !== undefined && value.roles.length > 0) {
    context.addIssue({
      code: 'custom',
      path: ['logs'],
      message:
        'an application of several roles declares logs on each role that writes them',
    });
  }
}

function validateGatesAndWireServices(
  value: ManagedApplicationDeclarationCandidate,
  declaredParts: readonly ManagedApplicationPart[],
  resolvedRoleIds: readonly string[],
  effectiveOutputs: readonly string[],
  context: z.RefinementCtx,
): void {
  const applicationGates = managedApplicationGates({
    componentId: value.id,
    scripts: value.scripts,
  });
  if (hasPerRoleComponents(value.roles)) {
    addRefusals(
      context,
      roleGateRefusals({
        roles: value.roles,
        context: { applicationPackageRoot: value.packageRoot, applicationGates },
        applicationGateLimits: value.resourceLimits?.gates,
      }),
    );
  }
  if (value.universalGates && value.universalGates.length > 0) {
    const reservedGateIds = new Set<string>(applicationGates.map((gate) => gate.id));
    for (const role of value.roles) {
      for (const gateId of roleComponentGateIds(role)) reservedGateIds.add(gateId);
    }
    for (const part of declaredParts) {
      for (const gate of optionalComponentGates(part.id, part.scripts))
        reservedGateIds.add(gate.id);
    }
    addRefusals(
      context,
      managedApplicationUniversalGateRefusals({
        gates: value.universalGates,
        reservedGateIds,
      }),
    );
  }
  const declaredWireServices = value.runtime.wireServices ?? [];
  if (declaredWireServices.length > 0) {
    const allRuntimeStatePaths =
      value.roles.length === 0
        ? (value.runtimeStatePaths ?? [])
        : value.roles.flatMap((role) => role.runtimeStatePaths ?? []);
    addRefusals(
      context,
      managedWireServiceRefusals({
        services: declaredWireServices,
        outputs: effectiveOutputs,
        roleIds: resolvedRoleIds,
        runtimeStatePaths: allRuntimeStatePaths,
      }),
      ['runtime'],
    );
  }
}

/** Validate cross-field invariants of a managed application release declaration. */
export function validateManagedApplicationDeclaration(
  value: ManagedApplicationDeclarationCandidate,
  context: z.RefinementCtx,
): void {
  const core = resolveCoreEntryAndOutputs(value, context);
  if (core === null) return;
  const resolvedRoleIds =
    value.roles.length === 0 ? [value.id] : value.roles.map((role) => role.id);
  const declaredParts = value.parts ?? [];
  addRefusals(
    context,
    managedApplicationPartRefusals({
      applicationId: value.id,
      applicationOutputs: core.effectiveOutputs,
      applicationDependencies: value.dependencies ?? [],
      roleIds: resolvedRoleIds,
      parts: declaredParts,
    }),
  );
  addRefusals(
    context,
    roleComponentRefusals({
      applicationId: value.id,
      roles: value.roles,
      parts: declaredParts,
    }),
  );
  const staticTargetIds = declaredParts
    .filter((part) => part.serving !== undefined)
    .map(partStaticTargetId);
  addRefusals(
    context,
    applicationRoleRefusals({
      roles: value.roles,
      outputs: core.effectiveOutputs,
      routeTargetIds: value.routes.map((route) => route.targetId),
      staticTargetIds,
    }),
  );
  validateShorthandAndExclusiveFields(
    value,
    core.effectiveEntrypoint,
    core.effectiveOutputs,
    context,
  );
  validateGatesAndWireServices(
    value,
    declaredParts,
    resolvedRoleIds,
    core.effectiveOutputs,
    context,
  );
}
