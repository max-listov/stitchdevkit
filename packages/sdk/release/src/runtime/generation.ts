import path from 'node:path';
import { canonicalDigest } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  assertReleaseProcessBindingEnvironment,
  captureReleaseProcessBindingEnvironment,
  getReleaseProcessBindingEnvironment,
  MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
} from '../contract/environment.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  CANONICAL_RELEASE_ENV_NAMES,
  resolveReleaseEnvironmentNames,
} from '../contract/release-environment-prefix.ts';
import { resolveProjectDeploymentStart } from '../deployment/profile.ts';
import {
  ContentSchema,
  type RuntimeGeneration,
  RuntimeGenerationSchema,
} from './generation-contract.ts';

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
      ...(!start.declaredCommand && (boot?.launcher ?? releaseProcess.interpreter)
        ? { interpreter: boot?.launcher ?? releaseProcess.interpreter }
        : {}),
      ...(!start.declaredCommand && releaseProcess.interpreterArgs
        ? { interpreterArgs: releaseProcess.interpreterArgs }
        : {}),
      ...(!start.declaredCommand && !boot && releaseProcess.interpreter
        ? { launch: 'command' }
        : {}),
      cwd: path.join(context.releaseRoot, releaseProcess.cwd),
    },
  });
  return RuntimeGenerationSchema.parse({ ...content, digest: canonicalDigest(content) });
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
  return {
    ...context.project,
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
  options?: { allowPriorReleasePrefix?: boolean },
): Record<string, string> {
  const generation = binding.runtimeGeneration
    ? assertRuntimeGeneration(binding.runtimeGeneration, name, binding, context.stateRoot)
    : binding.sha === context.sha && binding.releaseRoot === context.releaseRoot
      ? createRuntimeGeneration(context, name)
      : null;
  if (!generation) throw new Error(`Historical runtime generation is unproven: ${name}`);
  const allowPrior = options?.allowPriorReleasePrefix === true;
  const names = binding.releaseEnvironment
    ? resolveReleaseEnvironmentNames(binding.releaseEnvironment, allowPrior)
    : CANONICAL_RELEASE_ENV_NAMES;
  if (
    generation.managedIdentity &&
    binding.releaseEnvironment &&
    binding.releaseEnvironment[names.identityFile] !==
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
    !binding.releaseEnvironment[names.identityFile]
  )
    throw new Error('Managed historical release identity environment is missing');
  if (binding.releaseEnvironment)
    for (const [key, value] of Object.entries(generation.process.statePathsEnv)) {
      if (binding.releaseEnvironment[key] !== value)
        throw new Error(`Generation state path differs: ${key}`);
    }
  const environment = binding.releaseEnvironment
    ? assertReleaseProcessBindingEnvironment(
        project,
        name,
        input,
        binding.releaseEnvironment,
        { allowPriorReleasePrefix: allowPrior },
      )
    : getReleaseProcessBindingEnvironment(project, name, input);
  if (generation.managedIdentity)
    environment[names.identityFile] = path.join(
      binding.releaseRoot,
      MANAGED_APPLICATION_RUNTIME_IDENTITY_RELATIVE_PATH,
    );
  return environment;
}

export function captureGenerationEnvironment(
  context: ReleaseProcessContext,
  generation: RuntimeGeneration,
  observed: Readonly<Record<string, unknown>>,
  options?: { allowPriorReleasePrefix?: boolean },
): Record<string, string> {
  const allowPrior = options?.allowPriorReleasePrefix === true;
  const names = resolveReleaseEnvironmentNames(observed, allowPrior);
  if (generation.managedIdentity && typeof observed[names.identityFile] !== 'string')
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
    { allowPriorReleasePrefix: allowPrior },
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
                ? { launcher: entry.boot.launcher, args: entry.boot.args ?? [] }
                : null,
            ]),
          )
        : null,
  });
}
