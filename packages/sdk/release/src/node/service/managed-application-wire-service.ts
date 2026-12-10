import { z } from 'zod';
import { normalizePosixPath } from '../../../../src/posix-path.ts';
import { KebabIdentifierSchema } from '../../contract/primitives.ts';
import { wireServiceRefusals } from '../../contract/wire-service.ts';
import {
  WireKitServiceSchema,
  WireServiceSchema,
} from '../../contract/wire-service-contract.ts';

/**
 * A Wire service a managed application serves, declared as what the application owns and nothing the
 * node decides.
 *
 * The application names the service, the file in its release that describes it, the path it answers on
 * and the environment variable through which it learns where to listen. It names no caller and no socket
 * path: the callers come from the node's policy, and the socket lives in a private directory the unit is
 * given, so a project cannot grant itself an audience or a place to listen outside the sandbox.
 */
const ROLE = {
  /** The role that serves it; absent when the application has one role. */
  role: KebabIdentifierSchema.optional(),
};
export const ManagedWireServiceSchema = z.union([
  WireServiceSchema.extend(ROLE),
  WireKitServiceSchema.extend(ROLE),
]);
export type ManagedWireService = z.infer<typeof ManagedWireServiceSchema>;

/** What a declaration of wire services gets wrong, as the issue path and the message. */
export function managedWireServiceRefusals(input: {
  services: readonly ManagedWireService[];
  outputs: readonly string[];
  roleIds: readonly string[];
  runtimeStatePaths?: readonly string[];
}): Array<{ path: (string | number)[]; message: string }> {
  const refusals = wireServiceRefusals(input);
  const runtimeStatePaths = (input.runtimeStatePaths ?? []).map((state) =>
    normalizePosixPath(state).replace(/\/$/, ''),
  );
  input.services.forEach((service, index) => {
    const name = 'kit' in service ? `the service of ${service.kit}` : service.id;
    if (service.role === undefined && input.roleIds.length > 1)
      refusals.push({
        path: ['wireServices', index, 'role'],
        message: `${name} names the role that serves it, because the application runs several`,
      });
    if (service.role !== undefined && !input.roleIds.includes(service.role))
      refusals.push({
        path: ['wireServices', index, 'role'],
        message: `${name} names the role ${service.role}, which the application does not declare`,
      });
    if (
      !('kit' in service) &&
      runtimeStatePaths.some(
        (state) =>
          service.descriptor === state || service.descriptor.startsWith(`${state}/`),
      )
    ) {
      refusals.push({
        path: ['wireServices', index, 'descriptor'],
        message:
          'wire descriptor must be an immutable output, outside every runtime state path',
      });
    }
  });
  return refusals;
}
