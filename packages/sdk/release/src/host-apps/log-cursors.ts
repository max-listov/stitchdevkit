import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from '../../../src/index.ts';
import { HostAppIdentitySchema } from './contract.ts';
import { HostAppsLogCursorSchema } from './contract-events.ts';
import { createCursorStore, MAX_CURSOR_FILES } from './cursor-store.ts';

const CURSOR_TTL_MS = 15 * 60 * 1_000;
const EXPIRED_TOMBSTONE_MS = 24 * 60 * 60 * 1_000;

const HostAppsFileCursorSchema = z.strictObject({
  dev: z.number().int().nonnegative(),
  ino: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  anchorSha256: Sha256HexSchema.optional(),
});
export type HostAppsFileCursor = z.infer<typeof HostAppsFileCursorSchema>;

const HostAppsLogCursorStateSchema = z.strictObject({
  schema: z.literal('host-apps-log-cursor-state/v1'),
  identity: HostAppIdentitySchema,
  releaseSha: GitShaSchema,
  sourceSha256: Sha256HexSchema,
  backend: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('journal'), cursor: z.string().min(1).max(16_384) }),
    z.strictObject({ kind: z.literal('file'), ...HostAppsFileCursorSchema.shape }),
    z.strictObject({
      kind: z.literal('pm2-files'),
      streams: z
        .array(
          z.strictObject({
            source: z.enum(['stdout', 'stderr']),
            ...HostAppsFileCursorSchema.shape,
          }),
        )
        .min(1)
        .max(2),
    }),
  ]),
  issuedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
});

export type HostAppsLogCursorState = z.infer<typeof HostAppsLogCursorStateSchema>;

/** The log cursors under a state directory's `log-cursors`, kept fifteen minutes. */
export function createHostAppsLogCursorStore(input: {
  directory: string;
  now: () => Date;
}) {
  return createCursorStore<HostAppsLogCursorState>({
    directory: input.directory,
    prefix: 'hal1',
    tokenSchema: HostAppsLogCursorSchema,
    stateSchema: HostAppsLogCursorStateSchema,
    stateSchemaName: 'host-apps-log-cursor-state/v1',
    retention: {
      ttlMs: CURSOR_TTL_MS,
      tombstoneMs: EXPIRED_TOMBSTONE_MS,
      maximumFiles: MAX_CURSOR_FILES,
    },
    label: 'host app log cursor',
    now: input.now,
  });
}
