import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { HostAppFailureEventCursorSchema } from '../node/read/read-cursors.ts';
import { createCursorStore, MAX_CURSOR_FILES } from './cursor-store.ts';

export const CURSOR_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

const CURSOR_TOMBSTONE_MS = 7 * 24 * 60 * 60 * 1_000;

const CursorStateSchema = z.strictObject({
  schema: z.literal('host-app-failure-event-cursor-state/v1'),
  identity: z.strictObject({
    schemaVersion: z.literal(1),
    projectId: z.string().regex(/^[a-z0-9-]+$/),
    deploymentId: z.string().regex(/^[a-z0-9-]+$/),
    environment: z.string().regex(/^[a-z0-9-]+$/),
    targetId: z.string().regex(/^[a-z0-9-]+$/),
  }),
  releaseSha: GitShaSchema,
  catalogRevisionSha256: Sha256HexSchema,
  afterSequence: z.number().int().nonnegative(),
  issuedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
});

export type CursorState = z.infer<typeof CursorStateSchema>;

/** The failure-event cursors under `<stateRoot>/failure-event-cursors`, kept thirty days. */
export function createFailureCursorStore(input: {
  directory: string;
  now: () => Date;
  pruneIntervalMs?: number;
  maximumFiles?: number;
}) {
  return createCursorStore<CursorState>({
    directory: input.directory,
    prefix: 'haf1',
    tokenSchema: HostAppFailureEventCursorSchema,
    stateSchema: CursorStateSchema,
    stateSchemaName: 'host-app-failure-event-cursor-state/v1',
    retention: {
      ttlMs: CURSOR_TTL_MS,
      tombstoneMs: CURSOR_TOMBSTONE_MS,
      maximumFiles: input.maximumFiles ?? MAX_CURSOR_FILES,
    },
    label: 'host app event cursor',
    now: input.now,
    ...(input.pruneIntervalMs === undefined
      ? {}
      : { pruneIntervalMs: input.pruneIntervalMs }),
  });
}
