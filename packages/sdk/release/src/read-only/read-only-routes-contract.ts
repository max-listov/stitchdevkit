import { z } from 'zod';
import { DeclaredNodeRouteSchema } from '../contract/declared-node-route.ts';
import { RoutePathPrefixSchema } from '../contract/route-path-prefix.ts';

/**
 * An older response lacks pathPrefix (surface < 1.6) or writer (surface < 1.5).
 * Absence stays undefined; only the owning catalog can supply its default `/`.
 * Unknown future fields and writer values remain readable without claiming support.
 */
export const CompatibleDeclaredNodeRouteSchema = DeclaredNodeRouteSchema.loose().extend({
  pathPrefix: RoutePathPrefixSchema.optional(),
  writer: z.string().min(1).optional(),
});

/** The public route read DTO, preserving facts a newer node adds. */
export const CompatibleNodeRoutesReadResultSchema = z.looseObject({
  schema: z.literal('node-routes-read/v1'),
  declared: z.array(CompatibleDeclaredNodeRouteSchema).optional(),
});
