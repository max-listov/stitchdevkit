import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from './observation.ts';
import { RoutePathPrefixSchema } from './route-path-prefix.ts';

/** Catalog facts projected by the node, independently of effective nginx observation. */
export const DeclaredNodeRouteSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  routeId: z.string().min(1),
  targetId: z.string().min(1),
  domains: z.array(z.string().min(1)),
  upstream: z.string().min(1),
  /** Required in a current producer response; never inferred from routeId. */
  pathPrefix: RoutePathPrefixSchema,
  /** Certificate and log ownership do not grant vhost writing. */
  writer: z.enum(['project', 'node']),
  /** Registry membership does not prove serving. */
  installed: z.boolean(),
});
