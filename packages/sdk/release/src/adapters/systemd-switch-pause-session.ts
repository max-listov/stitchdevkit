import type { ProcessActivationTimeline } from '../process/process-activation.ts';
import {
  type TrafficSwitchClient,
  TrafficSwitchRefusal,
} from '../traffic-switch/client.ts';
import type { OnCandidateUnhealthy } from './systemd-switch-diagnostics.ts';
import type { PauseSwitchRole } from './systemd-switch-roles.ts';

type SwitchPauseRecord = NonNullable<ProcessActivationTimeline['trafficPauses']>[number];

/** Live pause session across one or more single-instance services on the traffic switch. */
export interface SwitchPauseSession {
  readonly records: readonly SwitchPauseRecord[];
  readonly pausedServices: ReadonlySet<string>;
  pauseAll(): Promise<void>;
  resumeAll(options?: {
    tolerateNotPaused?: boolean;
    skipHealthCheck?: boolean;
  }): Promise<void>;
  forceResumeRemaining(): Promise<unknown[]>;
}

/** Disruptive activation hook that holds single-instance routed roles under switch pause. */
export interface DisruptiveSwitchPause {
  readonly records: readonly SwitchPauseRecord[];
  pause(): Promise<void>;
  resume(): Promise<void>;
  resumeAfterRecovery(): Promise<void>;
}

interface PausedEntry {
  role: PauseSwitchRole;
  pausedAt: string;
  drain: { completed: number; forced: number } | null;
}

function resumeRequestFor(role: PauseSwitchRole, skipHealthCheck: boolean) {
  if (skipHealthCheck || !role.service.healthPath) return {};
  const timeoutMs = Math.max(
    1_000,
    Math.min(role.service.healthTimeoutMs ?? 15_000, role.maxPauseMs),
  );
  return {
    health: {
      path: role.service.healthPath,
      timeoutMs,
    },
  };
}

/**
 * Coordinates `pause` and `resume` on the node's traffic switch for a set of single-instance
 * roles, guaranteeing every paused service is tracked so recovery never leaves a pause stuck.
 */
export function openSwitchPauseSession(
  client: TrafficSwitchClient,
  roles: readonly PauseSwitchRole[],
  sessionOptions?: { readonly onCandidateUnhealthy?: OnCandidateUnhealthy },
): SwitchPauseSession {
  const paused = new Map<string, PausedEntry>();
  const records: SwitchPauseRecord[] = [];

  return {
    records,
    get pausedServices() {
      return new Set(paused.keys());
    },
    async pauseAll() {
      const status = await client.status();
      if (status.stateUnreadable)
        throw new Error(
          `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
        );
      for (const role of roles) {
        const found = status.services.find((one) => one.name === role.service.name);
        if (!found)
          throw new Error(
            `traffic-switch-service-missing: the switch holds no service ${role.service.name}`,
          );
        if (found.state !== 'running')
          throw new Error(
            `traffic-switch-service-paused: ${role.service.name} is paused since ${found.pausedAt}`,
          );
      }
      for (const role of roles) {
        const pausedAt = new Date().toISOString();
        const result = await client.pause(role.service.name, {
          ...(role.service.drainTimeoutMs !== undefined
            ? { drainTimeoutMs: role.service.drainTimeoutMs }
            : {}),
          waitTimeoutMs: role.maxPauseMs,
          maxPauseMs: role.maxPauseMs,
        });
        paused.set(role.service.name, {
          role,
          pausedAt,
          drain: { completed: result.drain.completed, forced: result.drain.forced },
        });
      }
    },
    async resumeAll(options = {}) {
      const errors: unknown[] = [];
      for (const [name, entry] of [...paused.entries()].reverse()) {
        try {
          const resumed = await client.resume(
            name,
            resumeRequestFor(entry.role, options.skipHealthCheck === true),
          );
          paused.delete(name);
          records.push({
            service: name,
            pausedAt: entry.pausedAt,
            resumedAt: new Date().toISOString(),
            pausedMs: resumed.pausedMs,
            released: resumed.released,
            drain: entry.drain,
          });
        } catch (error) {
          if (
            options.tolerateNotPaused &&
            error instanceof TrafficSwitchRefusal &&
            error.code === 'service-not-paused'
          ) {
            paused.delete(name);
            continue;
          }
          errors.push(
            sessionOptions?.onCandidateUnhealthy
              ? await sessionOptions.onCandidateUnhealthy(error, {
                  service: entry.role.service,
                  slot: 'canonical',
                })
              : error,
          );
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new AggregateError(
          errors,
          'Failed to resume one or more paused traffic switch services',
        );
      const status = await client.status();
      if (status.stateUnreadable)
        throw new Error(
          `traffic-switch-state-unreadable: the switch answers 503 until its state is replaced: ${status.stateUnreadable.detail}`,
        );
      for (const role of roles) {
        const found = status.services.find((one) => one.name === role.service.name);
        if (found && found.state !== 'running')
          throw new Error(
            `traffic-switch-service-paused: ${role.service.name} remained paused after resume`,
          );
      }
    },
    async forceResumeRemaining() {
      const errors: unknown[] = [];
      for (const name of [...paused.keys()].reverse()) {
        try {
          await client.resume(name, {});
          paused.delete(name);
        } catch (error) {
          if (
            error instanceof TrafficSwitchRefusal &&
            error.code === 'service-not-paused'
          ) {
            paused.delete(name);
            continue;
          }
          errors.push(error);
        }
      }
      return errors;
    },
  };
}

/** Disruptive activation wrapper around `openSwitchPauseSession`. */
export function createDisruptiveSwitchPause(
  client: TrafficSwitchClient,
  roles: readonly PauseSwitchRole[],
  sessionOptions?: { readonly onCandidateUnhealthy?: OnCandidateUnhealthy },
): DisruptiveSwitchPause {
  const session = openSwitchPauseSession(client, roles, sessionOptions);
  return {
    records: session.records,
    pause: () => session.pauseAll(),
    resume: () => session.resumeAll(),
    async resumeAfterRecovery() {
      if (session.pausedServices.size === 0) return;
      try {
        await session.resumeAll({ tolerateNotPaused: true });
      } catch (error) {
        await session.forceResumeRemaining();
        throw error;
      }
    },
  };
}
