// biome-ignore-all lint/performance/noBarrelFile: This declared public contract shares the pure reader shapes without loading the release engine.
import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { HOST_APPS_PRESENTATION_ASSET_READ } from '../../host-apps/presentation-contract.ts';
import {
  type CompatibleNodeDevStandsReadResult,
  CompatibleNodeDevStandsReadResultSchema,
  readCompatibleNodeDevStandsDomain,
} from '../../read-only/read-only-dev-stands-contract.ts';
import {
  CompatibleHostAppFailureEventSliceSchema,
  CompatibleHostAppPresentationAssetReadSchema,
  CompatibleHostAppsConditionalReadResultSchema,
  type CompatibleHostAppsSnapshot,
  CompatibleHostAppsSnapshotSchema,
  readCompatibleHostAppsDomain,
} from '../../read-only/read-only-host-apps-contract.ts';
import { CompatibleObservationPageSchema } from '../../read-only/read-only-observation-contract.ts';
import { CompatibleNodeRoutesReadResultSchema } from '../../read-only/read-only-routes-contract.ts';
import {
  NODE_RELEASE_HISTORY_READ,
  NodeReleaseHistoryPageSchema,
} from '../../release-history/contract.ts';
import { NODE_TRAFFIC_SWITCH_READ } from '../../traffic-switch/node-report.ts';
import { NODE_DEV_STANDS_READ } from '../dev-stands/contract.ts';
import { NODE_EVENTS_READ, NodeEventPageSchema } from '../events/contract.ts';
import { NODE_TARGET_LOG_READ, NodeTargetLogPageSchema } from '../logs/contract.ts';
import {
  type ResidentNodeReadRequest,
  ResidentNodeReadRequestSchema,
} from '../resident/node-read-request.ts';
import { NODE_ROUTE_LOGS_READ, NodeRouteLogsPageSchema } from '../route-logs/contract.ts';
import { NODE_SNAPSHOT_READ, NodeSnapshotSchema } from '../snapshot/contract.ts';
import { NodeIdentityLineagePageSchema } from './identity-lineage-contract.ts';

const CompatibleResponseBaseSchema = z.looseObject({
  schema: z.string(),
  requestId: z.uuid(),
  status: z.string(),
});

const CompatibleResidentNodeOperationSchema = z.enum([
  'host-apps-snapshot',
  HOST_APPS_PRESENTATION_ASSET_READ,
  'node-targets-read',
  'host-app-failure-read',
  'node-release-observation-read',
  'node-plane-read',
  'node-release-receipt-read',
  'node-ports-read',
  'node-routes-read',
  'node-databases-read',
  'node-execution-capability-read',
  NODE_DEV_STANDS_READ,
  NODE_TRAFFIC_SWITCH_READ,
  'node-release-log-read',
  'node-release-live-log-read',
  NODE_SNAPSHOT_READ,
  NODE_EVENTS_READ,
  NODE_TARGET_LOG_READ,
  NODE_ROUTE_LOGS_READ,
  NODE_RELEASE_HISTORY_READ,
]);

/*
 * Read loosely on purpose, like every result above it.
 *
 * A consumer pinned to the owner's strict shapes refuses a node one release
 * ahead of it over a field it does not use — which is the failure this whole
 * module exists to avoid. What is asserted is the envelope a caller switches
 * on: the schema tag, and the status where the result carries one.
 */
const CompatibleNodePortMapSchema = z.looseObject({
  schema: z.enum(['node-port-map/v1', 'node-port-map/v2']),
});
const CompatibleNodeDatabasesSchema = z.looseObject({
  schema: z.literal('node-databases-read/v1'),
});
const CompatibleNodeExecutionCapabilitySchema = z.looseObject({
  schema: z.literal('node-execution-capability/v1'),
});
/*
 * The switch report, read by its tag and its open values: a finding, a route's slot or a reason
 * a newer node names is a string this reader keeps rather than a refusal of the whole answer.
 */
const CompatibleNodeTrafficSwitchSchema = z.looseObject({
  schema: z.literal('traffic-switch-node/v1'),
  declared: z.boolean(),
  findings: z.array(z.string()),
  routes: z.looseObject({ status: z.string() }),
});
export const CompatibleNodePlaneReadResultSchema = z.looseObject({
  schema: z.literal('node-plane-read/v1'),
  installed: z.string(),
});
export type CompatibleNodePlaneReadResult = z.infer<
  typeof CompatibleNodePlaneReadResultSchema
>;
export const CompatibleNodePlaneConditionalReadResultSchema = z.discriminatedUnion(
  'status',
  [
    z.looseObject({
      schema: z.literal('node-plane-conditional-read/v1'),
      status: z.literal('full'),
      revision: Sha256HexSchema,
      observedAt: UtcInstantSchema,
      plane: CompatibleNodePlaneReadResultSchema,
    }),
    z.looseObject({
      schema: z.literal('node-plane-conditional-read/v1'),
      status: z.literal('unchanged'),
      revision: Sha256HexSchema,
      observedAt: UtcInstantSchema,
    }),
  ],
);
export type CompatibleNodePlaneConditionalReadResult = z.infer<
  typeof CompatibleNodePlaneConditionalReadResultSchema
>;
const CompatibleNodeReleaseReceiptReadResultSchema = z.looseObject({
  schema: z.literal('node-release-receipt-read/v1'),
  status: z.string(),
});
const CompatibleNodeReleaseLogReadResultSchema = z.looseObject({
  schema: z.literal('node-release-log-read/v1'),
  status: z.string(),
});
const CompatibleNodeReleaseLiveLogReadResultSchema = z.looseObject({
  schema: z.literal('node-release-log-follow/v1'),
  status: z.string(),
});

const CompatibleNodeTargetsReadResultSchema = z.looseObject({
  schema: z.literal('node-targets-read/v1'),
  revision: z.number().int().nonnegative(),
  /** `reason` is open: a code this reader does not know is still an unavailable index. */
  observation: z
    .looseObject({
      status: z.literal('unavailable'),
      reason: z.string().min(1),
      detail: z.string(),
    })
    .optional(),
  lineage: NodeIdentityLineagePageSchema.optional(),
  deployments: z.array(
    z.looseObject({
      identity: ReleaseObservationIdentitySchema,
      runtimeRoot: z.string().startsWith('/'),
      registeredAt: UtcInstantSchema,
      targets: z.array(z.unknown()),
    }),
  ),
});

const CompatibleResidentNodeReadResponseSchema = z.union([
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('host-apps-snapshot'),
    result: z.union([
      CompatibleHostAppsSnapshotSchema,
      CompatibleHostAppsConditionalReadResultSchema,
    ]),
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(HOST_APPS_PRESENTATION_ASSET_READ),
    result: CompatibleHostAppPresentationAssetReadSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-targets-read'),
    result: CompatibleNodeTargetsReadResultSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('host-app-failure-read'),
    result: CompatibleHostAppFailureEventSliceSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-observation-read'),
    result: CompatibleObservationPageSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-plane-read'),
    result: z.union([
      CompatibleNodePlaneReadResultSchema,
      CompatibleNodePlaneConditionalReadResultSchema,
    ]),
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-receipt-read'),
    result: CompatibleNodeReleaseReceiptReadResultSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-log-read'),
    result: CompatibleNodeReleaseLogReadResultSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-release-live-log-read'),
    result: CompatibleNodeReleaseLiveLogReadResultSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-ports-read'),
    result: CompatibleNodePortMapSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-routes-read'),
    result: CompatibleNodeRoutesReadResultSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-databases-read'),
    result: CompatibleNodeDatabasesSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal('node-execution-capability-read'),
    result: CompatibleNodeExecutionCapabilitySchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_DEV_STANDS_READ),
    result: CompatibleNodeDevStandsReadResultSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_TRAFFIC_SWITCH_READ),
    result: CompatibleNodeTrafficSwitchSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_SNAPSHOT_READ),
    result: NodeSnapshotSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_EVENTS_READ),
    result: NodeEventPageSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_TARGET_LOG_READ),
    result: NodeTargetLogPageSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_ROUTE_LOGS_READ),
    result: NodeRouteLogsPageSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('ok'),
    operation: z.literal(NODE_RELEASE_HISTORY_READ),
    result: NodeReleaseHistoryPageSchema,
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('refused'),
    reason: z.enum([
      'invalid-request',
      'unsupported-operation',
      'request-id-conflict',
      'request-oversized',
    ]),
  }),
  CompatibleResponseBaseSchema.extend({
    status: z.literal('unavailable'),
    reason: z.enum(['overloaded', 'operation-failed', 'response-oversized']),
  }),
]);
export type CompatibleResidentNodeReadResponse = z.infer<
  typeof CompatibleResidentNodeReadResponseSchema
>;

export type CompatibleResidentNodeReadFailureCode =
  | 'response-base-invalid'
  | 'response-contract-invalid'
  | 'response-not-json'
  | 'response-oversized'
  | 'response-id-mismatch'
  | 'response-operation-mismatch'
  | 'response-selector-mismatch'
  | 'timeout'
  | 'cancelled'
  | 'source-absent'
  | 'source-unavailable'
  | 'response-trailing-frame'
  | 'response-invalid-json'
  | 'delivery-failed';

export type CompatibleResidentNodeReadFailure = {
  schema: 'resident-node-read-failure/v1';
  category: 'transport' | 'framing' | 'limit' | 'correlation' | 'contract';
  code: CompatibleResidentNodeReadFailureCode;
  path?: string;
  issue?: string;
  causeName?: string;
};

export type CompatibleResidentNodeRead =
  | { status: 'supported'; response: CompatibleResidentNodeReadResponse }
  | { status: 'unsupported-version'; requestId: string; schema: string }
  | {
      status: 'unsupported-domain-version';
      requestId: string;
      operation: 'host-apps-snapshot';
      schema: string;
      result: CompatibleHostAppsSnapshot;
    }
  | {
      status: 'unsupported-domain-version';
      requestId: string;
      operation: typeof NODE_DEV_STANDS_READ;
      schema: string;
      result: CompatibleNodeDevStandsReadResult;
    }
  | {
      status: 'unknown-domain-value';
      requestId: string;
      operation: 'host-apps-snapshot';
      field: string;
      value: string;
      result: CompatibleHostAppsSnapshot;
    }
  | { status: 'unknown-outcome'; requestId: string; outcome: string; raw: unknown }
  | {
      status: 'malformed';
      requestId?: string;
      detail: string;
      failure: CompatibleResidentNodeReadFailure;
    };

function contractFailure(
  detail: 'response-base-invalid' | 'response-contract-invalid',
  issue?: z.core.$ZodIssue,
  requestId?: string,
): CompatibleResidentNodeRead {
  const path = issue?.path
    .map((part) => String(part).replaceAll(/[^a-zA-Z0-9_-]/g, ''))
    .filter(Boolean)
    .join('.');
  return {
    status: 'malformed',
    ...(requestId ? { requestId } : {}),
    detail,
    failure: {
      schema: 'resident-node-read-failure/v1',
      category: 'contract',
      code: detail,
      ...(path ? { path } : {}),
      ...(issue ? { issue: issue.code } : {}),
    },
  };
}

export function readCompatibleResidentNodeResponse(
  raw: unknown,
): CompatibleResidentNodeRead {
  const base = CompatibleResponseBaseSchema.safeParse(raw);
  if (!base.success) {
    return contractFailure('response-base-invalid', base.error.issues[0]);
  }
  if (base.data.schema !== 'resident-node-read-response/v1') {
    return {
      status: 'unsupported-version',
      requestId: base.data.requestId,
      schema: base.data.schema,
    };
  }
  if (!['ok', 'refused', 'unavailable'].includes(base.data.status)) {
    return {
      status: 'unknown-outcome',
      requestId: base.data.requestId,
      outcome: base.data.status,
      raw,
    };
  }

  if (base.data.status === 'ok') {
    const okBase = z
      .looseObject({
        operation: CompatibleResidentNodeOperationSchema,
        result: z.unknown(),
      })
      .safeParse(raw);
    if (!okBase.success) {
      return contractFailure(
        'response-contract-invalid',
        okBase.error.issues[0],
        base.data.requestId,
      );
    }
    if (okBase.data.operation === 'host-apps-snapshot') {
      const domain = readCompatibleHostAppsDomain(okBase.data.result);
      if (domain.status === 'invalid') {
        return contractFailure(
          'response-contract-invalid',
          domain.issue,
          base.data.requestId,
        );
      }
      if (domain.status !== 'ok') {
        return {
          ...domain,
          requestId: base.data.requestId,
          operation: okBase.data.operation,
        };
      }
    }
    if (okBase.data.operation === NODE_DEV_STANDS_READ) {
      const domain = readCompatibleNodeDevStandsDomain(okBase.data.result);
      if (domain.status === 'invalid') {
        return contractFailure(
          'response-contract-invalid',
          domain.issue,
          base.data.requestId,
        );
      }
      if (domain.status !== 'ok') {
        return {
          ...domain,
          requestId: base.data.requestId,
          operation: NODE_DEV_STANDS_READ,
        };
      }
    }
    if (okBase.data.operation === 'node-routes-read') {
      const domain = z
        .looseObject({ result: CompatibleNodeRoutesReadResultSchema })
        .safeParse(raw);
      if (!domain.success) {
        return contractFailure(
          'response-contract-invalid',
          domain.error.issues[0],
          base.data.requestId,
        );
      }
    }
  }
  const parsed = CompatibleResidentNodeReadResponseSchema.safeParse(raw);
  return parsed.success
    ? { status: 'supported', response: parsed.data }
    : contractFailure(
        'response-contract-invalid',
        parsed.error.issues[0],
        base.data.requestId,
      );
}

export function parseResidentNodeRequest(raw: unknown): ResidentNodeReadRequest {
  return ResidentNodeReadRequestSchema.parse(raw);
}
