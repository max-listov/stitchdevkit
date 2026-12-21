import type { z } from 'zod';
import {
  type TrafficSwitchDeployRequest,
  TrafficSwitchDeployRequestSchema,
  type TrafficSwitchDeployResult,
  TrafficSwitchDeployResultSchema,
  TrafficSwitchErrorSchema,
  type TrafficSwitchHandoverResult,
  TrafficSwitchHandoverResultSchema,
  type TrafficSwitchMetricsResponse,
  TrafficSwitchMetricsResponseSchema,
  type TrafficSwitchPauseRequest,
  TrafficSwitchPauseRequestSchema,
  type TrafficSwitchPauseResult,
  TrafficSwitchPauseResultSchema,
  type TrafficSwitchRefusalCode,
  type TrafficSwitchRemoveRequest,
  TrafficSwitchRemoveRequestSchema,
  type TrafficSwitchRemoveResult,
  TrafficSwitchRemoveResultSchema,
  type TrafficSwitchRenameRequest,
  TrafficSwitchRenameRequestSchema,
  type TrafficSwitchRenameResult,
  TrafficSwitchRenameResultSchema,
  type TrafficSwitchReplaceRequest,
  TrafficSwitchReplaceRequestSchema,
  type TrafficSwitchReplaceResult,
  TrafficSwitchReplaceResultSchema,
  type TrafficSwitchRequestsResponse,
  TrafficSwitchRequestsResponseSchema,
  type TrafficSwitchResumeRequest,
  TrafficSwitchResumeRequestSchema,
  type TrafficSwitchResumeResult,
  TrafficSwitchResumeResultSchema,
  type TrafficSwitchStatus,
  TrafficSwitchStatusSchema,
} from './contract.ts';

/** The switch answered and declined: its machine code, the HTTP status and what to do. */
export class TrafficSwitchRefusal extends Error {
  readonly code: TrafficSwitchRefusalCode;
  readonly status: number;
  readonly detail: string;
  readonly action: string;

  constructor(input: {
    code: TrafficSwitchRefusalCode;
    status: number;
    message: string;
    action: string;
    cause?: unknown;
  }) {
    super(
      `${input.code}: ${input.message} (${input.action})`,
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = 'TrafficSwitchRefusal';
    this.code = input.code;
    this.status = input.status;
    this.detail = input.message;
    this.action = input.action;
  }
}

/** Why a call got no answer of the contract at all. */
type TrafficSwitchFailureCode =
  'traffic-switch-unreachable' | 'traffic-switch-timeout' | 'traffic-switch-protocol';

/** The switch could not be asked, did not answer in time, or answered outside the contract. */
export class TrafficSwitchFailure extends Error {
  readonly code: TrafficSwitchFailureCode;

  constructor(code: TrafficSwitchFailureCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`, { cause });
    this.name = 'TrafficSwitchFailure';
    this.code = code;
  }
}

interface TrafficSwitchClientOptions {
  /** The switch's control socket. */
  socketPath: string;
  /** Bound of a status read; 5 s by default. */
  statusTimeoutMs?: number;
  /**
   * Bound of a deploy, pause, resume or remove. These return only when the drain is over, so the
   * bound must exceed the health budget plus the drain budget the call declares; 180 s by default.
   */
  operationTimeoutMs?: number;
}

/** Query parameters accepted by `GET /v1/requests` on the traffic switch control socket. */
export interface TrafficSwitchRequestsQuery {
  readonly epoch?: string;
  readonly afterSeq?: number;
  readonly service?: string;
  readonly host?: string;
  readonly method?: string;
  readonly statusClass?: '2xx' | '3xx' | '4xx' | '5xx';
  readonly pathPrefix?: string;
  readonly since?: string;
  readonly limit?: number;
}

export interface TrafficSwitchClient {
  status(options?: { readonly includeOwner?: boolean }): Promise<TrafficSwitchStatus>;
  requests(query?: TrafficSwitchRequestsQuery): Promise<TrafficSwitchRequestsResponse>;
  metrics(options?: {
    readonly windowMinutes?: number;
  }): Promise<TrafficSwitchMetricsResponse>;
  deploy(
    service: string,
    request: TrafficSwitchDeployRequest,
  ): Promise<TrafficSwitchDeployResult>;
  pause(
    service: string,
    request?: TrafficSwitchPauseRequest,
  ): Promise<TrafficSwitchPauseResult>;
  resume(
    service: string,
    request?: TrafficSwitchResumeRequest,
  ): Promise<TrafficSwitchResumeResult>;
  remove(
    service: string,
    request?: TrafficSwitchRemoveRequest,
  ): Promise<TrafficSwitchRemoveResult>;
  /** Atomically renames a routed service without detaching its target or dropping traffic. */
  rename?(
    service: string,
    request: TrafficSwitchRenameRequest,
  ): Promise<TrafficSwitchRenameResult>;
  /** Replaces the whole routing at once; written by the switch before it is in force. */
  replaceState(request: TrafficSwitchReplaceRequest): Promise<TrafficSwitchReplaceResult>;
  /**
   * Starts the binary now at the switch's path on the same sockets; the unit's `ExecReload=`
   * runs this, so `systemctl reload` is the way a node takes it.
   */
  handover(): Promise<TrafficSwitchHandoverResult>;
}

/**
 * The request as the contract states it, refused here with the switch's own code when it is not:
 * a malformed request never reaches the socket.
 */
function checked<Schema extends z.ZodType>(
  schema: Schema,
  request: unknown,
): z.infer<Schema> {
  const parsed = schema.safeParse(request);
  if (parsed.success) return parsed.data;
  throw new TrafficSwitchRefusal({
    code: 'invalid-request',
    status: 400,
    message: `the request is not the operation's JSON object: ${parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
      .join('; ')}`,
    action: 'correct the request and send it again',
  });
}

const STATUS_TIMEOUT_MS = 5_000;
const OPERATION_TIMEOUT_MS = 180_000;

/** A client of the switch's control contract over its unix socket. */
export function trafficSwitchClient(
  options: TrafficSwitchClientOptions,
): TrafficSwitchClient {
  const call = async <Schema extends z.ZodType>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body: unknown,
    schema: Schema,
    timeoutMs: number,
  ): Promise<z.infer<Schema>> => {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetch(`http://traffic-switch${path}`, {
        unix: options.socketPath,
        method,
        signal,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            }),
      });
    } catch (cause) {
      if (signal.aborted) {
        throw new TrafficSwitchFailure(
          'traffic-switch-timeout',
          `${method} ${path} got no answer within ${timeoutMs} ms`,
          cause,
        );
      }
      throw new TrafficSwitchFailure(
        'traffic-switch-unreachable',
        `nothing answers on ${options.socketPath}; is the switch running?`,
        cause,
      );
    }
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw new TrafficSwitchFailure(
        signal.aborted ? 'traffic-switch-timeout' : 'traffic-switch-unreachable',
        `${method} ${path} broke off while its answer was read`,
        cause,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (cause) {
      throw new TrafficSwitchFailure(
        'traffic-switch-protocol',
        `${method} ${path} answered ${response.status} with a body that is not JSON`,
        cause,
      );
    }
    if (!response.ok) {
      const refusal = TrafficSwitchErrorSchema.safeParse(json);
      if (!refusal.success) {
        throw new TrafficSwitchFailure(
          'traffic-switch-protocol',
          `${method} ${path} answered ${response.status} outside the error contract`,
          refusal.error,
        );
      }
      throw new TrafficSwitchRefusal({ ...refusal.data, status: response.status });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new TrafficSwitchFailure(
        'traffic-switch-protocol',
        `${method} ${path} answered outside its result contract`,
        parsed.error,
      );
    }
    return parsed.data;
  };
  const statusTimeout = options.statusTimeoutMs ?? STATUS_TIMEOUT_MS;
  const operationTimeout = options.operationTimeoutMs ?? OPERATION_TIMEOUT_MS;
  const servicePath = (service: string, operation: string) =>
    `/v1/services/${encodeURIComponent(service)}/${operation}`;
  const isUnknownOwnerFieldRefusal = (error: unknown): boolean =>
    error instanceof TrafficSwitchRefusal &&
    error.code === 'invalid-request' &&
    error.detail.includes('unknown field "owner"');
  return {
    status: (opts = {}) =>
      call(
        'GET',
        opts.includeOwner === false ? '/v1/status' : '/v1/status?includeOwner=1',
        undefined,
        TrafficSwitchStatusSchema,
        statusTimeout,
      ),
    requests: (query = {}) => {
      const params = new URLSearchParams();
      if (query.epoch) params.set('epoch', query.epoch);
      if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq));
      if (query.service) params.set('service', query.service);
      if (query.host) params.set('host', query.host);
      if (query.method) params.set('method', query.method);
      if (query.statusClass) params.set('statusClass', query.statusClass);
      if (query.pathPrefix) params.set('pathPrefix', query.pathPrefix);
      if (query.since) params.set('since', query.since);
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      const qs = params.toString();
      return call(
        'GET',
        qs ? `/v1/requests?${qs}` : '/v1/requests',
        undefined,
        TrafficSwitchRequestsResponseSchema,
        statusTimeout,
      );
    },
    metrics: (opts = {}) => {
      const qs =
        opts.windowMinutes !== undefined
          ? `?windowMinutes=${encodeURIComponent(String(opts.windowMinutes))}`
          : '';
      return call(
        'GET',
        `/v1/metrics${qs}`,
        undefined,
        TrafficSwitchMetricsResponseSchema,
        statusTimeout,
      );
    },
    deploy: async (service, request) => {
      const validated = checked(TrafficSwitchDeployRequestSchema, request);
      try {
        return await call(
          'POST',
          servicePath(service, 'deploy'),
          validated,
          TrafficSwitchDeployResultSchema,
          operationTimeout,
        );
      } catch (error) {
        if (validated.owner !== undefined && isUnknownOwnerFieldRefusal(error)) {
          const { owner: _owner, ...withoutOwner } = validated;
          return call(
            'POST',
            servicePath(service, 'deploy'),
            withoutOwner,
            TrafficSwitchDeployResultSchema,
            operationTimeout,
          );
        }
        throw error;
      }
    },
    pause: async (service, request = {}) =>
      call(
        'POST',
        servicePath(service, 'pause'),
        checked(TrafficSwitchPauseRequestSchema, request),
        TrafficSwitchPauseResultSchema,
        operationTimeout,
      ),
    resume: async (service, request = {}) =>
      call(
        'POST',
        servicePath(service, 'resume'),
        checked(TrafficSwitchResumeRequestSchema, request),
        TrafficSwitchResumeResultSchema,
        operationTimeout,
      ),
    remove: async (service, request = {}) =>
      call(
        'POST',
        servicePath(service, 'remove'),
        checked(TrafficSwitchRemoveRequestSchema, request),
        TrafficSwitchRemoveResultSchema,
        operationTimeout,
      ),
    rename: async (service, request) =>
      call(
        'POST',
        servicePath(service, 'rename'),
        checked(TrafficSwitchRenameRequestSchema, request),
        TrafficSwitchRenameResultSchema,
        operationTimeout,
      ),
    replaceState: async (request) => {
      const validated = checked(TrafficSwitchReplaceRequestSchema, request);
      try {
        return await call(
          'PUT',
          '/v1/state',
          validated,
          TrafficSwitchReplaceResultSchema,
          operationTimeout,
        );
      } catch (error) {
        if (
          validated.services.some((svc) => svc.owner !== undefined) &&
          isUnknownOwnerFieldRefusal(error)
        ) {
          return call(
            'PUT',
            '/v1/state',
            {
              ...validated,
              services: validated.services.map(({ owner: _owner, ...svc }) => svc),
            },
            TrafficSwitchReplaceResultSchema,
            operationTimeout,
          );
        }
        throw error;
      }
    },
    handover: async () =>
      call(
        'POST',
        '/v1/handover',
        {},
        TrafficSwitchHandoverResultSchema,
        operationTimeout,
      ),
  };
}
