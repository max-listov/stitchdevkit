import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  assertReleaseProcessBindingEnvironment,
  captureReleaseProcessBindingEnvironment,
  getReleaseProcessBindingEnvironment,
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
  RELEASE_IDENTITY_FILE_ENV,
} from '../contract/environment.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { resolveStatePaths } from '../contract/state-path.ts';
import { resolveProjectDeploymentStart } from '../deployment/profile.ts';
import {
  ContentSchema,
  type RuntimeGeneration,
  RuntimeGenerationSchema,
} from './generation-contract.ts';
import { verifyInstalledNodeRuntimeLauncher } from './node-runtime-store.ts';

export function createRuntimeGeneration(
  context: ReleaseProcessContext,
  name: string,
): RuntimeGeneration {
  const releaseProcess = context.project.processes.find((entry) => entry.name === name);
  if (!releaseProcess) throw new Error(`Unknown release process: ${name}`);
  const start = resolveProjectDeploymentStart({
    project: context.project,
    entrypoint: path.join(context.releaseRoot, releaseProcess.executable),
    ...(releaseProcess.args ? { args: releaseProcess.args } : {}),
  });
  const systemd = context.project.processSupervisor.runtimeBindings;
  const boot = systemd?.kind === 'systemd' ? systemd.processes[name]?.boot : undefined;
  const declaredInterpreter = boot?.launcher ?? releaseProcess.interpreter;
  const resolvedInterpreter = !start.declaredCommand
    ? (declaredInterpreter ??
      (boot ? context.project.nodeRuntimeLauncher?.executable : undefined))
    : undefined;
  if (!start.declaredCommand && boot && !resolvedInterpreter) {
    throw new Error(
      `node-runtime-launcher-unresolved: systemd process ${name} omits launcher and project has no resolved nodeRuntimeLauncher`,
    );
  }
  const launcherSha256 =
    !start.declaredCommand &&
    boot !== undefined &&
    declaredInterpreter === undefined &&
    context.project.nodeRuntimeLauncher?.sha256 &&
    resolvedInterpreter === context.project.nodeRuntimeLauncher.executable
      ? context.project.nodeRuntimeLauncher.sha256
      : undefined;
  const content = ContentSchema.parse({
    schema: 'runtime-generation/v1',
    sha: context.sha,
    declarationDigest: runtimeGenerationDeclarationDigest(context.project),
    releaseRoot: context.releaseRoot,
    stateRoot: context.stateRoot,
    process: releaseProcess,
    databaseNames: context.project.environmentNames?.database ?? [],
    managedIdentity: context.project.managedApplicationRuntime !== undefined,
    boot: {
      executable: start.executable,
      args: [...(!start.declaredCommand && boot ? (boot.args ?? []) : []), ...start.args],
      ...(resolvedInterpreter ? { interpreter: resolvedInterpreter } : {}),
      ...(launcherSha256 ? { launcherSha256 } : {}),
      ...(!start.declaredCommand && boot?.launcherArgs?.length
        ? { interpreterArgs: [...boot.launcherArgs] }
        : {}),
      ...(!start.declaredCommand && !boot && releaseProcess.interpreter
        ? { launch: 'command' }
        : {}),
      cwd: path.join(context.releaseRoot, releaseProcess.cwd),
    },
  });
  return RuntimeGenerationSchema.parse({ ...content, digest: canonicalDigest(content) });
}

/**
 * Strictly verifies the installed launcher binary referenced by a runtime generation
 * whenever the generation pins a `launcherSha256`.
 */
export async function verifyRuntimeGenerationLauncher(
  generation: RuntimeGeneration,
): Promise<void> {
  const expectedSha256 = generation.boot.launcherSha256;
  if (expectedSha256 === undefined) return;
  const executable = generation.boot.interpreter;
  if (executable === undefined) {
    throw new Error(
      `runtime-generation-launcher-missing: ${generation.sha}/${generation.process.name} pins launcherSha256 without an interpreter path`,
    );
  }
  await verifyInstalledNodeRuntimeLauncher({
    executable,
    expectedSha256,
    subject: `${generation.sha}/${generation.process.name}`,
  });
}

export function assertRuntimeGeneration(
  generation: RuntimeGeneration,
  name: string,
  binding: { sha: string; releaseRoot: string },
  stateRoot: string,
): RuntimeGeneration {
  const parsed = RuntimeGenerationSchema.parse(generation);
  if (
    parsed.sha !== binding.sha ||
    parsed.releaseRoot !== binding.releaseRoot ||
    parsed.stateRoot !== stateRoot ||
    parsed.process.name !== name
  ) {
    throw new Error(`Runtime generation provenance differs: ${name}`);
  }
  return parsed;
}

function generationProject(
  context: ReleaseProcessContext,
  generation: RuntimeGeneration,
): ReleaseProject {
  /*
   * `componentCommands` belongs to the candidate declaration, not to a sealed `RuntimeGeneration`:
   * a serving process started before `DEVKIT_RELEASE_GATE_HANDOFF_DIR` existed (or before the
   * project declared a `reads: ['database']` gate) never received it. Leaving `componentCommands`
   * off the reconstructed generation lets historical observation and rollback succeed, while
   * candidate bindings (`expectedEnvironment` + `assertExactBindingSnapshot`) still enforce the
   * variable on new activations and `assertReleaseProcessBindingEnvironment` still validates its
   * path whenever present.
   */
  const { componentCommands: _candidateCommands, ...project } = context.project;
  return {
    ...project,
    processes: [generation.process],
    environmentNames: {
      required: context.project.environmentNames?.required ?? [],
      ports: context.project.environmentNames?.ports ?? [],
      database: generation.databaseNames,
    },
    managedApplicationRuntime: generation.managedIdentity
      ? context.project.managedApplicationRuntime
      : undefined,
  };
}

export function generationEnvironment(
  context: ReleaseProcessContext,
  name: string,
  binding: {
    sha: string;
    releaseRoot: string;
    runtimeGeneration?: RuntimeGeneration;
    releaseEnvironment?: Readonly<Record<string, string>>;
  },
): Record<string, string> {
  const generation = binding.runtimeGeneration
    ? assertRuntimeGeneration(binding.runtimeGeneration, name, binding, context.stateRoot)
    : binding.sha === context.sha && binding.releaseRoot === context.releaseRoot
      ? createRuntimeGeneration(context, name)
      : null;
  if (!generation) throw new Error(`Historical runtime generation is unproven: ${name}`);
  if (
    generation.managedIdentity &&
    binding.releaseEnvironment &&
    binding.releaseEnvironment[RELEASE_IDENTITY_FILE_ENV] !==
      path.join(binding.releaseRoot, MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH)
  )
    throw new Error('Managed historical release identity path differs');
  const project = generationProject(context, generation);
  const input = {
    sha: binding.sha,
    releaseRoot: binding.releaseRoot,
    stateRoot: context.stateRoot,
    issuedPorts: context.issuedPorts,
    issuedDatabase: context.issuedDatabase,
  };
  if (
    generation.managedIdentity &&
    binding.releaseEnvironment &&
    !binding.releaseEnvironment[RELEASE_IDENTITY_FILE_ENV]
  )
    throw new Error('Managed historical release identity environment is missing');
  if (binding.releaseEnvironment)
    for (const [key, value] of Object.entries(
      resolveStatePaths(context.stateRoot, generation.process.statePathsEnv),
    )) {
      if (binding.releaseEnvironment[key] !== value)
        throw new Error(`Generation state path differs: ${key}`);
    }
  const environment = binding.releaseEnvironment
    ? assertReleaseProcessBindingEnvironment(
        project,
        name,
        input,
        binding.releaseEnvironment,
      )
    : getReleaseProcessBindingEnvironment(project, name, input);
  if (generation.managedIdentity)
    environment[RELEASE_IDENTITY_FILE_ENV] = path.join(
      binding.releaseRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
  return environment;
}

export function captureGenerationEnvironment(
  context: ReleaseProcessContext,
  generation: RuntimeGeneration,
  observed: Readonly<Record<string, unknown>>,
): Record<string, string> {
  if (
    generation.managedIdentity &&
    typeof observed[RELEASE_IDENTITY_FILE_ENV] !== 'string'
  )
    throw new Error('Managed historical release identity environment is missing');
  const captured = captureReleaseProcessBindingEnvironment(
    generationProject(context, generation),
    generation.process.name,
    {
      sha: generation.sha,
      releaseRoot: generation.releaseRoot,
      stateRoot: generation.stateRoot,
    },
    observed,
  );
  return captured;
}

/** Source declaration identity excludes resolved release/state roots and issued secrets. */
function runtimeGenerationDeclarationDigest(project: ReleaseProject): string {
  const runtime = project.processSupervisor.runtimeBindings;
  return canonicalDigest({
    processes: project.processes,
    databaseNames: project.environmentNames?.database ?? [],
    managedIdentity: project.managedApplicationRuntime !== undefined,
    deployment: project.deployment ?? null,
    systemdBoot:
      runtime?.kind === 'systemd'
        ? Object.fromEntries(
            Object.entries(runtime.processes).map(([name, entry]) => [
              name,
              entry.boot
                ? {
                    ...(entry.boot.launcher !== undefined
                      ? { launcher: entry.boot.launcher }
                      : {}),
                    ...(entry.boot.launcherArgs?.length
                      ? { launcherArgs: [...entry.boot.launcherArgs] }
                      : {}),
                    args: entry.boot.args ?? [],
                  }
                : null,
            ]),
          )
        : null,
  });
}
