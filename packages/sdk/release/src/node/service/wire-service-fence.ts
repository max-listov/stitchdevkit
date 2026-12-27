import path from 'node:path';
import { ServiceDescriptorSchema } from '@stitchwire/client/contracts';
import { createManagedFileBoundary, ManagedFileError } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import { withNodeStateLock } from '../state-lock.ts';

/**
 * Which published binding a caller owns: the socket its application listens on, and, when it names them,
 * the endpoint and the descriptor digest. A field a fence does not name is not compared. A systemd unit
 * keeps one socket for its whole life while each revision brings its own descriptor, so the unit names
 * the socket alone.
 */
const WireServiceFenceSchema = z.strictObject({
  socketPath: z.string().min(1),
  endpointPath: z.string().min(1).optional(),
  descriptorSha256: Sha256HexSchema.optional(),
});
export type WireServiceFence = z.infer<typeof WireServiceFenceSchema>;

class WireServiceBindingConflict extends Error {
  constructor(service: string) {
    super(`wire-service-binding-changed: ${service} belongs to a different generation`);
    this.name = 'WireServiceBindingConflict';
  }
}

export function withWireServiceLock<T>(
  stateRoot: string,
  service: string,
  action: () => Promise<T>,
): Promise<T> {
  return withNodeStateLock(
    { stateRoot, name: `wire-service-${canonicalDigest(service)}` },
    action,
  );
}

async function readJson(
  root: string,
  relative: string,
): Promise<{ value: unknown } | null> {
  if ((await lstatOrNull(root)) === null) return null;
  try {
    const boundary = await createManagedFileBoundary({ root, maxReadBytes: 1024 * 1024 });
    const file = await boundary.read(relative, {
      rejectSymlinks: true,
      singleLink: true,
      stable: true,
    });
    return {
      value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)),
    };
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND') return null;
    throw error;
  }
}

/**
 * A descriptor to be published, as the wire agent will load it. A refusal names the first thing the
 * agent's own schema objects to, so a descriptor the agent would not load never reaches the disk.
 */
export async function readWireDescriptor(file: string, root = path.dirname(file)) {
  const value = await readJson(root, path.relative(root, file));
  if (value === null) throw new Error('wire-service-descriptor-absent');
  const parsed = ServiceDescriptorSchema.safeParse(value.value);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  throw new Error(
    `wire-service-descriptor-invalid: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'not a service descriptor'}`,
  );
}

const DeclarationSchema = z.object({
  binding: z.object({
    service: z.string(),
    descriptorPath: z.string(),
    socketPath: z.string(),
    endpointPath: z.string(),
  }),
});

/** Called only under the service lock; absence never authorizes removing a different declaration. */
export async function assertWireServiceFence(input: {
  service: string;
  declarationPath: string;
  descriptorPath: string;
  allowed: readonly WireServiceFence[];
  requirePresent?: boolean;
}): Promise<void> {
  const raw = await readJson(
    path.dirname(input.declarationPath),
    path.basename(input.declarationPath),
  );
  if (raw === null) {
    if (input.requirePresent)
      throw new Error(`wire-service-declaration-absent: ${input.service}`);
    const descriptor = await readJson(
      path.dirname(input.descriptorPath),
      path.basename(input.descriptorPath),
    );
    if (
      descriptor !== null &&
      !input.allowed.some(
        (fence) =>
          fence.descriptorSha256 === undefined ||
          fence.descriptorSha256 ===
            canonicalDigest(ServiceDescriptorSchema.parse(descriptor.value)),
      )
    )
      throw new WireServiceBindingConflict(input.service);
    return;
  }
  const { binding } = DeclarationSchema.parse(raw.value);
  if (
    binding.service !== input.service ||
    binding.descriptorPath !== input.descriptorPath
  )
    throw new WireServiceBindingConflict(input.service);
  const digest = input.allowed.some((fence) => fence.descriptorSha256 !== undefined)
    ? canonicalDigest(await readWireDescriptor(input.descriptorPath))
    : undefined;
  if (
    !input.allowed.some(
      (fence) =>
        fence.socketPath === binding.socketPath &&
        (fence.endpointPath === undefined ||
          fence.endpointPath === binding.endpointPath) &&
        (fence.descriptorSha256 === undefined || fence.descriptorSha256 === digest),
    )
  )
    throw new WireServiceBindingConflict(input.service);
}
