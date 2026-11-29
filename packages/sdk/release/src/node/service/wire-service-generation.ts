import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, lstatOrNull, mkdirExactMode } from '../../../../src/index.ts';
import type { ReleaseProcessContext } from '../../contract/adapters.ts';
import { readPriorReleaseEnvironmentPrefix } from '../../contract/release-environment-prefix.ts';
import { resolveProcessWireServices } from '../../contract/wire-kit.ts';
import type { WireService } from '../../contract/wire-service.ts';
import { hashOutputTrees } from '../../engine/candidate.ts';
import type { ReleaseProcessBinding } from '../../process/process-binding.ts';
import { assertRuntimeGeneration } from '../../runtime/generation.ts';
import type { RuntimeGeneration } from '../../runtime/generation-contract.ts';
import { readRuntimeGeneration } from '../../runtime/generation-read.ts';
import { wireSocketState } from './socket-state.ts';
import { readWireDescriptor, type WireServiceFence } from './wire-service-fence.ts';
import { wireServiceSocketPath } from './wire-service-socket.ts';

export interface GenerationWireService {
  service: WireService;
  generation: RuntimeGeneration;
  descriptorFile: string;
  socketPath: string;
  fence: WireServiceFence;
}

/** The descriptor is authenticated by its owning immutable output, not merely by its service name. */
export async function generationWireServices(
  context: ReleaseProcessContext,
  name: string,
  binding: ReleaseProcessBinding,
): Promise<GenerationWireService[]> {
  if (
    !(
      binding.runtimeGeneration?.process.wireServices?.length ??
      context.project.processes.find((process) => process.name === name)?.wireServices
        ?.length
    )
  )
    return [];
  const generation = binding.runtimeGeneration
    ? assertRuntimeGeneration(binding.runtimeGeneration, name, binding, context.stateRoot)
    : await readRuntimeGeneration(context, name, binding);
  return resolveGenerationWireServices(generation, binding, context.stateRoot);
}

export async function resolveGenerationWireServices(
  generation: RuntimeGeneration,
  binding: ReleaseProcessBinding,
  stateRoot: string,
): Promise<GenerationWireService[]> {
  const name = generation.process.name;
  assertRuntimeGeneration(generation, name, binding, stateRoot);
  if (!generation.process.wireServices?.length) return [];
  const allowPriorManifestKey =
    binding.releaseEnvironment !== undefined &&
    readPriorReleaseEnvironmentPrefix(binding.releaseEnvironment) !== null;
  const services = resolveProcessWireServices(
    { releaseRoot: generation.releaseRoot, allowPriorManifestKey },
    generation.process,
  );
  const outputs = Object.keys(binding.outputs);
  if (
    !outputs.length ||
    canonicalDigest(
      await hashOutputTrees(generation.releaseRoot, outputs, {
        runtimeStatePaths: generation.process.runtimeStatePaths,
      }),
    ) !== canonicalDigest(binding.outputs)
  )
    throw new Error(`wire-service-output-proof-invalid: ${name}`);
  const result: GenerationWireService[] = [];
  for (const service of services) {
    if (
      generation.process.runtimeStatePaths.some(
        (state) =>
          service.descriptor === path.posix.normalize(state) ||
          service.descriptor.startsWith(
            `${path.posix.normalize(state).replace(/\/$/, '')}/`,
          ),
      )
    )
      throw new Error(`wire-service-descriptor-is-runtime-state: ${service.id}`);
    if (
      !outputs.some(
        (output) =>
          service.descriptor === output || service.descriptor.startsWith(`${output}/`),
      )
    )
      throw new Error(`wire-service-descriptor-output-unbound: ${service.id}`);
    const descriptorFile = path.join(generation.releaseRoot, service.descriptor);
    const descriptor = await readWireDescriptor(descriptorFile, generation.releaseRoot);
    if (descriptor.service !== service.id)
      throw new Error(`wire-service-descriptor-service-differs: ${service.id}`);
    const socketPath = wireServiceSocketPath({
      sha: generation.sha,
      stateRoot: generation.stateRoot,
      process: name,
      service,
    });
    result.push({
      service,
      generation,
      descriptorFile,
      socketPath,
      fence: {
        socketPath,
        endpointPath: service.endpointPath,
        descriptorSha256: canonicalDigest(descriptor),
      },
    });
  }
  return result;
}

/** Never chmod, follow a symlink or take ownership of a pre-existing directory. */
export async function prepareWireServiceSocket(
  binding: GenerationWireService,
): Promise<void> {
  const root = binding.generation.stateRoot;
  const owner = await lstat(root);
  if (!owner.isDirectory() || owner.isSymbolicLink() || owner.uid !== process.geteuid?.())
    throw new Error('wire-service-state-root-owner-invalid');
  const directory = path.dirname(binding.socketPath);
  const pieces = path.relative(root, directory).split(path.sep);
  let current = root;
  for (const [index, piece] of pieces.entries()) {
    current = path.join(current, piece);
    if ((await lstatOrNull(current)) === null)
      await mkdirExactMode(current, { mode: 0o700, recursive: false });
    const entry = await lstat(current);
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      entry.uid !== owner.uid ||
      (index > 0 && (entry.mode & 0o077) !== 0)
    )
      throw new Error('wire-service-socket-directory-untrusted');
  }
  const existing = await wireSocketState(binding.socketPath);
  if (existing.socket !== 'absent' && existing.socket !== 'listening')
    throw new Error(`wire-service-socket-${existing.socket}: ${binding.service.id}`);
}
