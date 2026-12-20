import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { HostAppPresentationAssetReadSchema } from '../host-apps/presentation-contract.ts';
import { HostAppFailureEventCursorSchema } from '../node/read/read-cursors.ts';
import { readCompatibleDomainVersion } from './read-only-domain-version.ts';

export const CompatibleHostAppPresentationAssetReadSchema = z.union(
  HostAppPresentationAssetReadSchema.options.map((option) => option.loose()),
);

const CompatibleHostAppFailureEventSliceBaseSchema = z.looseObject({
  schema: z.literal('host-app-failure-event-slice/v1'),
});

export const CompatibleHostAppFailureEventSliceSchema = z.discriminatedUnion('status', [
  CompatibleHostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('ok'),
    identity: ReleaseObservationIdentitySchema.extend({
      targetId: z.string().regex(/^[a-z0-9-]+$/),
    }),
    releaseSha: GitShaSchema,
    catalogRevision: z.number().int().nonnegative(),
    catalogRevisionSha256: Sha256HexSchema,
    events: z.array(z.unknown()).max(1_000),
    byteLength: z.number().int().nonnegative().max(1_048_576),
    cursor: HostAppFailureEventCursorSchema,
  }),
  CompatibleHostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('gap'),
    reason: z.enum([
      'catalog-lineage-changed',
      'release-lineage-changed',
      'retention-gap',
      'evidence-corrupt',
    ]),
  }),
  CompatibleHostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('unavailable'),
    reason: z.enum([
      'target-unavailable',
      'ambiguous-target',
      'unsupported-contract',
      'inventory-unavailable',
      'catalog-changed',
      'cursor-unavailable',
      'evidence-unavailable',
    ]),
  }),
  CompatibleHostAppFailureEventSliceBaseSchema.extend({
    status: z.literal('expired'),
  }),
]);

export const CompatibleHostAppsSnapshotSchema = z.looseObject({
  /* Older residents answer `v2` or `v3`; current residents answer `v4` to a reader that asks for it. */
  schema: z.enum([
    'host-apps-snapshot/v2',
    'host-apps-snapshot/v3',
    'host-apps-snapshot/v4',
  ]),
  catalogRevision: z.number().int().nonnegative(),
  revisionSha256: Sha256HexSchema,
  capturedAt: UtcInstantSchema,
  outcome: z.enum(['ok', 'degraded']),
  rows: z.array(z.unknown()),
  errors: z.array(z.unknown()),
});

export const CompatibleHostAppsConditionalReadResultSchema = z.discriminatedUnion(
  'status',
  [
    z.looseObject({
      schema: z.literal('host-apps-conditional-read/v1'),
      status: z.literal('full'),
      revision: Sha256HexSchema,
      observedAt: UtcInstantSchema,
      snapshot: CompatibleHostAppsSnapshotSchema,
    }),
    z.looseObject({
      schema: z.literal('host-apps-conditional-read/v1'),
      status: z.literal('unchanged'),
      revision: Sha256HexSchema,
      observedAt: UtcInstantSchema,
    }),
  ],
);
export type CompatibleHostAppsConditionalReadResult = z.infer<
  typeof CompatibleHostAppsConditionalReadResultSchema
>;

const CompatibleHostAppsSnapshotBaseSchema = CompatibleHostAppsSnapshotSchema.extend({
  schema: z.string().min(1).max(200),
  outcome: z.string().min(1).max(100),
});
export type CompatibleHostAppsSnapshot = z.infer<
  typeof CompatibleHostAppsSnapshotBaseSchema
>;

type CompatibleHostAppsDomainRead =
  | { status: 'ok' }
  | { status: 'invalid'; issue?: z.core.$ZodIssue }
  | {
      status: 'unsupported-domain-version';
      schema: string;
      result: CompatibleHostAppsSnapshot;
    }
  | {
      status: 'unknown-domain-value';
      field: string;
      value: string;
      result: CompatibleHostAppsSnapshot;
    };

/**
 * The domain checks a snapshot gets before the envelope is matched.
 *
 * A conditional answer carries the snapshot one level down, and only when it is
 * full; that snapshot is checked exactly as a plain one is, and an `unchanged`
 * answer has none to check. A malformed conditional envelope is left to the
 * envelope match, which names what is wrong with it.
 */
export function readCompatibleHostAppsDomain(
  result: unknown,
): CompatibleHostAppsDomainRead {
  const conditional = z
    .looseObject({
      schema: z.literal('host-apps-conditional-read/v1'),
      snapshot: z.unknown().optional(),
    })
    .safeParse(result);
  if (conditional.success && conditional.data.snapshot === undefined)
    return { status: 'ok' };
  const path = conditional.success ? ['result', 'snapshot'] : ['result'];
  const snapshot = CompatibleHostAppsSnapshotBaseSchema.safeParse(
    conditional.success ? conditional.data.snapshot : result,
  );
  if (!snapshot.success) {
    const sourceIssue = snapshot.error.issues[0];
    return {
      status: 'invalid',
      ...(sourceIssue
        ? { issue: { ...sourceIssue, path: [...path, ...sourceIssue.path] } }
        : {}),
    };
  }
  /*
   * Older residents answer `v2` or `v3`, which `v4` only adds `management` to: normalize to current
   * version so rolling upgrades remain transparent.
   */
  const schema =
    snapshot.data.schema === 'host-apps-snapshot/v2' ||
    snapshot.data.schema === 'host-apps-snapshot/v3'
      ? 'host-apps-snapshot/v4'
      : snapshot.data.schema;
  const version = readCompatibleDomainVersion(schema, {
    domain: 'host-apps-snapshot',
    current: 4,
    path,
  });
  if (version.status === 'invalid') return version;
  if (version.status === 'later') {
    return {
      status: 'unsupported-domain-version',
      schema: snapshot.data.schema,
      result: snapshot.data,
    };
  }
  if (!['ok', 'degraded'].includes(snapshot.data.outcome)) {
    return {
      status: 'unknown-domain-value',
      field: [...path, 'outcome'].join('.'),
      value: snapshot.data.outcome,
      result: snapshot.data,
    };
  }
  return { status: 'ok' };
}
