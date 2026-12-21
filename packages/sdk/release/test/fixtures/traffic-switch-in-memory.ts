import {
  type TrafficSwitchClient,
  TrafficSwitchRefusal,
} from '../../src/traffic-switch/client.ts';
import type {
  TrafficSwitchPauseRequest,
  TrafficSwitchServiceOwner,
  TrafficSwitchStatus,
} from '../../src/traffic-switch/contract.ts';

type Service = TrafficSwitchStatus['services'][number];

type InitialSwitchEntry =
  | string
  | {
      readonly target: string;
      readonly hosts?: readonly string[];
      readonly pathPrefix?: string;
      readonly owner?: TrafficSwitchServiceOwner;
    };

/** The switch's routing kept in memory: the calls the capabilities make, and the targets they leave. */
export function switchInMemory(initial: Record<string, InitialSwitchEntry> = {}) {
  const services = new Map<string, Service>();
  const calls: string[] = [];
  const pauseRequests = new Map<string, TrafficSwitchPauseRequest>();
  const pausedSinceMs = new Map<string, number>();
  let resumeHealthCheck: ((name: string, healthPath?: string) => boolean) | null = null;
  const route = (
    name: string,
    target: string,
    hosts: readonly string[] = [],
    pathPrefix = '/',
    owner?: TrafficSwitchServiceOwner,
  ): Service => ({
    name,
    hosts: [...hosts],
    pathPrefix,
    maxConnections: 0,
    state: 'running',
    pausedAt: null,
    queued: 0,
    target: { address: target, inflight: 0, webSockets: 0 },
    draining: [],
    counters: { requests: 0, failures: 0, rejected: 0, targetErrors: 0 },
    lastSwitchAt: null,
    ...(owner ? { owner } : {}),
  });
  for (const [name, entry] of Object.entries(initial)) {
    if (typeof entry === 'string') {
      services.set(name, route(name, entry));
    } else {
      services.set(
        name,
        route(
          name,
          entry.target,
          entry.hosts ?? [],
          entry.pathPrefix ?? '/',
          entry.owner,
        ),
      );
    }
  }
  let unreadable: TrafficSwitchStatus['stateUnreadable'] = null;
  const unsupported = async (): Promise<never> => {
    throw new Error('not a call a release handoff makes');
  };
  const client: TrafficSwitchClient = {
    async status() {
      return {
        schema: 'traffic-switch-status/v1',
        version: 'test',
        pid: 1,
        startedAt: '2026-12-08T00:00:00.000Z',
        listen: '127.0.0.1:8080',
        stateUnreadable: unreadable,
        services: [...services.values()],
      };
    },
    async deploy(name, request) {
      calls.push(
        `deploy ${name} ${request.target} health=${request.health?.path ?? '-'}`,
      );
      const existing = services.get(name);
      if (
        request.owner !== undefined &&
        existing?.owner !== undefined &&
        (existing.owner.projectId !== request.owner.projectId ||
          existing.owner.deploymentId !== request.owner.deploymentId ||
          existing.owner.environment !== request.owner.environment)
      ) {
        throw new TrafficSwitchRefusal({
          code: 'owner-conflict',
          status: 409,
          message: `service ${name} is owned by ${existing.owner.projectId}/${existing.owner.deploymentId}/${existing.owner.environment}`,
          action: 'use a distinct service name',
        });
      }
      const previous = existing?.target.address ?? null;
      services.set(
        name,
        route(
          name,
          request.target,
          request.hosts ?? [],
          request.pathPrefix ?? '/',
          request.owner ?? existing?.owner,
        ),
      );
      return {
        schema: 'traffic-switch-result/v1',
        operation: 'deploy',
        service: name,
        target: request.target,
        previous,
        switched: previous !== request.target,
        healthyAfterMs: 1,
        drain: previous
          ? { target: previous, completed: 2, forced: 0, durationMs: 3 }
          : null,
      };
    },
    async remove(name) {
      calls.push(`remove ${name}`);
      services.delete(name);
      return {
        schema: 'traffic-switch-result/v1',
        operation: 'remove',
        service: name,
        drain: { target: '', completed: 0, forced: 0, durationMs: 0 },
      };
    },
    async pause(name, request = {}) {
      calls.push(`pause ${name} maxPauseMs=${request.maxPauseMs ?? '-'}`);
      const found = services.get(name);
      if (!found) {
        throw new TrafficSwitchRefusal({
          code: 'service-not-found',
          status: 404,
          message: `service ${name} does not exist`,
          action: 'deploy the service first',
        });
      }
      pauseRequests.set(name, request);
      pausedSinceMs.set(name, Date.now());
      services.set(name, {
        ...found,
        state: 'paused',
        pausedAt: new Date().toISOString(),
      });
      return {
        schema: 'traffic-switch-result/v1',
        operation: 'pause',
        service: name,
        drain: {
          target: found.target.address,
          completed: 1,
          forced: 0,
          durationMs: 2,
        },
      };
    },
    async resume(name, request = {}) {
      calls.push(`resume ${name} health=${request.health?.path ?? '-'}`);
      const found = services.get(name);
      if (!found) {
        throw new TrafficSwitchRefusal({
          code: 'service-not-found',
          status: 404,
          message: `service ${name} does not exist`,
          action: 'deploy the service first',
        });
      }
      if (found.state !== 'paused') {
        throw new TrafficSwitchRefusal({
          code: 'service-not-paused',
          status: 409,
          message: `service ${name} is not paused`,
          action: 'nothing to resume',
        });
      }
      if (
        request.health &&
        resumeHealthCheck &&
        !resumeHealthCheck(name, request.health.path)
      ) {
        throw new TrafficSwitchRefusal({
          code: 'candidate-unhealthy',
          status: 503,
          message: `target ${found.target.address} did not answer healthy on ${request.health.path}; the service stays paused`,
          action: 'fix or restore the target and resume again',
        });
      }
      const started = pausedSinceMs.get(name) ?? Date.now();
      pausedSinceMs.delete(name);
      services.set(name, { ...found, state: 'running', pausedAt: null, queued: 0 });
      return {
        schema: 'traffic-switch-result/v1',
        operation: 'resume',
        service: name,
        released: 3,
        pausedMs: Math.max(0, Date.now() - started),
      };
    },
    async rename(from, request) {
      calls.push(`rename ${from} ${request.to}`);
      const existing = services.get(from);
      if (!existing) {
        throw new TrafficSwitchRefusal({
          code: 'service-not-found',
          status: 404,
          message: `service ${from} does not exist`,
          action: 'deploy the service first',
        });
      }
      if (
        request.expectedOwner !== undefined &&
        existing.owner !== undefined &&
        (existing.owner.projectId !== request.expectedOwner.projectId ||
          existing.owner.deploymentId !== request.expectedOwner.deploymentId ||
          existing.owner.environment !== request.expectedOwner.environment)
      ) {
        throw new TrafficSwitchRefusal({
          code: 'owner-conflict',
          status: 409,
          message: `service ${from} is owned by ${existing.owner.projectId}/${existing.owner.deploymentId}/${existing.owner.environment}`,
          action: 'use a distinct service name',
        });
      }
      if (from !== request.to && services.has(request.to)) {
        throw new TrafficSwitchRefusal({
          code: 'owner-conflict',
          status: 409,
          message: `target service ${request.to} already exists`,
          action: 'choose another service name',
        });
      }
      const owner = request.expectedOwner ?? existing.owner;
      services.delete(from);
      services.set(request.to, {
        ...existing,
        name: request.to,
        ...(owner ? { owner } : {}),
      });
      return {
        schema: 'traffic-switch-result/v1',
        operation: 'rename',
        from,
        to: request.to,
        ...(owner ? { owner } : {}),
      };
    },
    async replaceState(request) {
      calls.push(
        `replace ${request.services
          .map((s) => s.name)
          .sort()
          .join(',')}`,
      );
      services.clear();
      for (const svc of request.services) {
        services.set(
          svc.name,
          route(svc.name, svc.target, svc.hosts ?? [], svc.pathPrefix ?? '/', svc.owner),
        );
      }
      unreadable = null;
      return {
        schema: 'traffic-switch-result/v1',
        operation: 'replace',
        services: request.services.map((s) => s.name).sort(),
        drains: [],
      };
    },
    handover: unsupported,
    requests: unsupported,
    metrics: unsupported,
  };
  return {
    client,
    calls,
    target: (name: string) => services.get(name)?.target.address ?? null,
    state: (name: string) => services.get(name)?.state ?? null,
    owner: (name: string) => services.get(name)?.owner ?? null,
    lastPauseRequest: (name: string) => pauseRequests.get(name),
    setResumeHealthCheck: (
      check: ((name: string, healthPath?: string) => boolean) | null,
    ) => {
      resumeHealthCheck = check;
    },
    pause: (name: string) => {
      const found = services.get(name);
      if (found)
        services.set(name, {
          ...found,
          state: 'paused',
          pausedAt: new Date().toISOString(),
        });
    },
    breakState: () => {
      unreadable = { file: 'state.json', preservedAs: null, detail: 'torn' };
    },
  };
}
