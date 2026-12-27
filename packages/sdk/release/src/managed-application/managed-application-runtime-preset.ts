import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { ReleaseBuildCommand, ReleaseGateCommand } from '../contract/commands.ts';
import { managedApplicationGates } from '../contract/managed-application-gates.ts';
import {
  type ManagedApplicationRuntimeDeclaration,
  ManagedApplicationRuntimeDeclarationSchema,
  ManagedApplicationRuntimeObservedStateSchema,
  type ManagedApplicationRuntimePassport,
  ManagedApplicationRuntimePassportSchema,
  type ManagedApplicationRuntimeProjection,
  ManagedApplicationRuntimeProjectionSchema,
} from '../contract/managed-application-runtime.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  MANAGED_APPLICATION_RUNTIME_STATE_MAX_BYTES,
  MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
} from './managed-application-runtime-constants.ts';
import { readVerifyingApplicationPassport } from './managed-application-verifying-passport.ts';

export function createManagedApplicationRuntimePassport(input: {
  identity: ReleaseObservationIdentity;
  releaseSha: string;
  declaration: ManagedApplicationRuntimeDeclaration;
}): ManagedApplicationRuntimePassport {
  const declaration = ManagedApplicationRuntimeDeclarationSchema.parse(input.declaration);
  return ManagedApplicationRuntimePassportSchema.parse({
    schema: 'managed-application-runtime-passport/v2',
    identity: input.identity,
    releaseSha: input.releaseSha,
    declaration,
    declarationSha256: canonicalDigest(declaration),
  });
}

function unknownProjection(
  passport: ManagedApplicationRuntimePassport,
  reason: Extract<
    ManagedApplicationRuntimeProjection['state'],
    { status: 'unknown' }
  >['reason'],
): ManagedApplicationRuntimeProjection {
  return ManagedApplicationRuntimeProjectionSchema.parse({
    schema: 'managed-application-runtime-projection/v1',
    applicationId: passport.declaration.applicationId,
    runtimeMode: 'systemd',
    passportSha256: passport.declarationSha256,
    state: { status: 'unknown', reason },
  });
}

/**
 * Canonical `not-declared` projection for a systemd role covered by a sealed
 * managed-application passport when that role does not export application state
 * (for example, secondary roles of a multi-role application).
 */
export function undeclaredManagedApplicationRuntimeProjection(
  passport: ManagedApplicationRuntimePassport,
): ManagedApplicationRuntimeProjection {
  return unknownProjection(
    ManagedApplicationRuntimePassportSchema.parse(passport),
    'not-declared',
  );
}

export async function readManagedApplicationRuntimeProjection(input: {
  runtimeRoot: string;
  passport: ManagedApplicationRuntimePassport;
}): Promise<ManagedApplicationRuntimeProjection> {
  let passport = ManagedApplicationRuntimePassportSchema.parse(input.passport);
  if (!passport.declaration.stateExporter) {
    return unknownProjection(passport, 'not-declared');
  }
  const stateFile = path.join(
    input.runtimeRoot,
    MANAGED_APPLICATION_RUNTIME_STATE_RELATIVE_PATH,
  );
  try {
    const metadata = await lstat(stateFile);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      return unknownProjection(passport, 'unavailable');
    }
    if (metadata.size > MANAGED_APPLICATION_RUNTIME_STATE_MAX_BYTES)
      return unknownProjection(passport, 'oversized');
    const resolvedRoot = await realpath(input.runtimeRoot);
    const resolvedState = await realpath(stateFile);
    if (!resolvedState.startsWith(`${resolvedRoot}${path.sep}`)) {
      return unknownProjection(passport, 'unavailable');
    }
    const state = ManagedApplicationRuntimeObservedStateSchema.parse(
      JSON.parse(await readFile(resolvedState, 'utf8')),
    );
    if (state.releaseSha !== passport.releaseSha) {
      passport =
        (await readVerifyingApplicationPassport({
          runtimeRoot: input.runtimeRoot,
          published: passport,
          observedSha: state.releaseSha,
        })) ?? passport;
    }
    const exporterMatches =
      (state.schema === 'managed-application-runtime-server-state/v1' &&
        passport.declaration.stateExporter === 'stitchkit-managed-server/v1') ||
      (state.schema === 'managed-application-runtime-snapshot-state/v1' &&
        passport.declaration.stateExporter === 'stitchkit-application-snapshot/v1');
    if (!exporterMatches) return unknownProjection(passport, 'invalid');
    const expectedIdentity = {
      ...passport.identity,
      targetId: passport.declaration.runtime.targetId,
    };
    if (
      canonicalJson(state.identity) !== canonicalJson(expectedIdentity) ||
      state.applicationId !== passport.declaration.applicationId ||
      state.releaseSha !== passport.releaseSha ||
      state.declarationSha256 !== passport.declarationSha256
    ) {
      return unknownProjection(passport, 'identity-mismatch');
    }
    return ManagedApplicationRuntimeProjectionSchema.parse({
      schema: 'managed-application-runtime-projection/v1',
      applicationId: passport.declaration.applicationId,
      runtimeMode: 'systemd',
      passportSha256: passport.declarationSha256,
      state: { status: 'observed', value: state },
    });
  } catch (error) {
    if (isMissing(error)) {
      return unknownProjection(passport, 'missing');
    }
    if (error instanceof SyntaxError) return unknownProjection(passport, 'invalid');
    return unknownProjection(passport, 'invalid');
  }
}

/**
 * The processes the application's one component owns: every role's, in declaration order.
 *
 * It used to be the first role's alone, from the fields that describe the role the passport is
 * primarily about. A second role was then a project process no component owned, and the deploy
 * config refused it, so an application with two HTTP roles was declared and never released. An
 * empty role list is the single role those fields already describe.
 */
function componentProcesses(declaration: ManagedApplicationRuntimeDeclaration): string[] {
  return declaration.roles.length > 0
    ? declaration.roles.map((role) => role.processName)
    : [declaration.processName];
}

export function createManagedApplicationRuntimeComponentPreset(
  declarationInput: ManagedApplicationRuntimeDeclaration,
  options?: { commandCwd?: string },
) {
  const declaration = ManagedApplicationRuntimeDeclarationSchema.parse(declarationInput);
  const prefix = declaration.componentId;
  const commandCwd = options?.commandCwd ?? declaration.packageRoot;
  /* Declared once for all three gates, because they are one kind of work; a
   * command that declares nothing keeps asking for the node's default class. */
  const gateLimits = declaration.resourceLimits?.gates
    ? { buildResourceLimits: declaration.resourceLimits.gates }
    : {};
  const gateExecution = declaration.gateExecution
    ? { execution: declaration.gateExecution }
    : {};
  const buildLimits = declaration.resourceLimits?.builds
    ? { buildResourceLimits: declaration.resourceLimits.builds }
    : {};
  const applicationGates = managedApplicationGates(declaration);
  const gates: Record<string, ReleaseGateCommand> = Object.fromEntries(
    applicationGates.map(({ id, script }) => [
      id,
      {
        executable: 'bun',
        args: ['run', script],
        cwd: commandCwd,
        phase: 'validate',
        dependsOn: [],
        ...gateLimits,
        ...gateExecution,
      } satisfies ReleaseGateCommand,
    ]),
  );
  const builds: Record<string, ReleaseBuildCommand> =
    declaration.scripts.build !== undefined
      ? {
          [`${prefix}-build`]: {
            executable: 'bun',
            args: ['run', declaration.scripts.build],
            cwd: commandCwd,
            dependsOn: [],
            ...buildLimits,
          },
        }
      : {};
  return {
    component: {
      id: declaration.componentId,
      inputs: declaration.inputs,
      dependencies: [],
      gates: applicationGates.map((gate) => gate.id),
      builds: Object.keys(builds),
      outputs: [...declaration.artifactPaths].sort(),
      processes: componentProcesses(declaration),
      probes: [declaration.readinessProbeId],
    },
    commands: { gates, builds },
  };
}
