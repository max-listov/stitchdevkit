import { z } from 'zod';

/** An owner-declared absolute prefix; trailing slash is significant. */
export const RoutePathPrefixSchema = z
  .string()
  .regex(/^\/(?:[A-Za-z0-9._~-]+\/?)*$/, 'route path prefix must be an absolute path');
