import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';

/**
 * The topic a node offers subscribers, as an opaque name.
 *
 * Named by the node and not by this package on purpose. A topic belongs to the
 * bus it lives on, and the transport that carries it is the node's — binding
 * either one here would make every consumer of the release engine depend on a
 * bus it may not run.
 */
export const ReleaseLifecycleTopicSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9]+(?:[._:/-][a-z0-9]+)*$/, {
    error: 'release lifecycle topic must be a lowercase dotted or slashed name',
  });

/**
 * The node-owned adapter that carries lifecycle wake-ups.
 *
 * The root-owned node profile declares the bounded local socket used by the
 * scoped library client. A deployment can select neither a socket nor a
 * transport; it can only use the adapter its execution node declared.
 */
export const ReleaseLifecycleLibraryTransportSchema = z.strictObject({
  kind: z.literal('stitchwire-events/v1'),
  socketPath: absolutePath('release lifecycle transport socket must be absolute'),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(1_000),
  maxConcurrentNotifications: z.number().int().min(1).max(32).default(8),
});

/*
 * Parse installed command-backed profiles during the operator cutover, but do
 * not execute them. The node surface reports that binding as unavailable until
 * the root-owned profile declares the library client's local Unix socket.
 */
const ReleaseLifecycleCommandTransportSchema = z.strictObject({
  kind: z.literal('stitchwire-events/v1'),
  executable: absolutePath('release lifecycle transport executable must be absolute'),
  timeoutMs: z.number().int().min(50).max(60_000).default(750),
});

export const ReleaseLifecycleTransportSchema = z.union([
  ReleaseLifecycleLibraryTransportSchema,
  ReleaseLifecycleCommandTransportSchema,
]);
