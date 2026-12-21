import type {
  DeclaredRouteHealthProbe,
  DeclaredRouteSwitchBinding,
} from '../contract/declared-node-route.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { HostAppsCatalog } from '../host-apps/contract.ts';
import { type TrafficSwitchClient, trafficSwitchClient } from './client.ts';
import type { TrafficSwitchStatus } from './contract.ts';
import { readTrafficSwitchNodePolicy } from './node-install.ts';
import { type TrafficSwitchNodeLayout, trafficSwitchNodeLayout } from './node-layout.ts';
import { switchRoutesOverlap } from './service-migration.ts';
import {
  formatSwitchOwner,
  legacyUnscopedSwitchServiceName,
  sameSwitchOwner,
  switchServiceName,
} from './service-name.ts';

/** Result of a bounded, side-effect-free read of the node's live `devkit-switch`. */
export type SwitchBindingObservation =
  | { readonly status: 'switch-absent' }
  | { readonly status: 'observed'; readonly switch: TrafficSwitchStatus }
  | { readonly status: 'unavailable'; readonly detail: string };

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  if (trimmed === '' || trimmed === '/') return '/';
  const withoutTrailing = trimmed.replace(/\/+$/u, '');
  return withoutTrailing === '' ? '/' : withoutTrailing;
}

function normalizeHosts(hosts: readonly string[]): string[] {
  return [
    ...new Set(hosts.map((host) => host.trim().toLowerCase()).filter(Boolean)),
  ].sort();
}

/** Extract a normalized health-probe summary from a catalog or manifest target declaration. */
export function extractTargetHealthProbe(
  target: HostAppsCatalog['deployments'][number]['targets'][number] | undefined,
): DeclaredRouteHealthProbe | null {
  if (target?.kind !== 'systemd') return null;
  const probe = target.operator?.boot?.probe;
  if (probe === undefined) return null;
  if (probe.kind === 'http') {
    const parsed = URL.parse(probe.url);
    return {
      kind: 'http',
      path: parsed?.pathname || '/',
      url: probe.url,
    };
  }
  return { kind: probe.kind, path: null, url: null };
}

/**
 * Bounded, side-effect-free observation of the node's `devkit-switch` for read-only contracts.
 * Never touches host `/etc/stitchdevkit/traffic-switch.json` unless `enableHostSwitch` is true
 * or an explicit `layout`/`client` is supplied.
 */
export async function readSwitchBindingObservation(
  options: {
    readonly layout?: TrafficSwitchNodeLayout;
    readonly client?: TrafficSwitchClient;
    readonly enableHostSwitch?: boolean;
  } = {},
): Promise<SwitchBindingObservation> {
  if (options.client !== undefined) {
    try {
      return { status: 'observed', switch: await options.client.status() };
    } catch (error) {
      return {
        status: 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (options.layout === undefined && options.enableHostSwitch !== true) {
    return { status: 'switch-absent' };
  }
  const layout = options.layout ?? trafficSwitchNodeLayout();
  try {
    const policy = await readTrafficSwitchNodePolicy(layout.policyFile);
    if (policy === null) return { status: 'switch-absent' };
  } catch (error) {
    return {
      status: 'unavailable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const status = await trafficSwitchClient({
      socketPath: layout.controlSocket,
      statusTimeoutMs: 2_000,
    }).status();
    return { status: 'observed', switch: status };
  } catch (error) {
    return {
      status: 'unavailable',
      detail: `${layout.controlSocket}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Evaluate one declared catalog route against the live `devkit-switch` snapshot without side
 * effects. Explicitly distinguishes `bound`, `missing`, `target-mismatch`, `host-conflict`,
 * `switch-absent`, and `not-measured`.
 */
export function resolveDeclaredRouteSwitchBinding(input: {
  readonly identity: ReleaseObservationIdentity;
  readonly routeId: string;
  readonly domains: readonly string[];
  readonly pathPrefix: string;
  readonly upstream: string | null | undefined;
  readonly standbyTarget?: string | null;
  readonly observation: SwitchBindingObservation;
}): DeclaredRouteSwitchBinding {
  const parsedUpstream =
    typeof input.upstream === 'string' &&
    (input.upstream.startsWith('http://') || input.upstream.startsWith('https://'))
      ? URL.parse(input.upstream)
      : null;
  const expectedTarget =
    parsedUpstream !== null && parsedUpstream.port !== '' ? parsedUpstream.host : null;
  if (expectedTarget === null) {
    return {
      status: 'not-measured',
      service: null,
      activeTarget: null,
      expectedTarget: null,
      hosts: [],
      detail: 'route serves static files without an HTTP loopback upstream',
    };
  }
  const service = switchServiceName(input.identity, input.routeId);
  if (input.observation.status === 'switch-absent') {
    return {
      status: 'switch-absent',
      service,
      activeTarget: null,
      expectedTarget,
      hosts: [],
      detail: 'node declares no devkit-switch',
    };
  }
  if (input.observation.status === 'unavailable') {
    return {
      status: 'not-measured',
      service,
      activeTarget: null,
      expectedTarget,
      hosts: [],
      detail: input.observation.detail,
    };
  }
  const live = input.observation.switch;
  if (live.stateUnreadable !== null) {
    return {
      status: 'not-measured',
      service,
      activeTarget: null,
      expectedTarget,
      hosts: [],
      detail: `devkit-switch state unreadable: ${live.stateUnreadable.detail}`,
    };
  }

  const expectedHosts = normalizeHosts(input.domains);
  const expectedPrefix = normalizePrefix(input.pathPrefix);
  const held = live.services.find((one) => one.name === service);
  if (held !== undefined) {
    const heldHosts = normalizeHosts(held.hosts);
    if (held.owner !== undefined && !sameSwitchOwner(held.owner, input.identity)) {
      return {
        status: 'host-conflict',
        service,
        activeTarget: held.target.address,
        expectedTarget,
        hosts: heldHosts,
        conflictService: held.name,
        detail: `switch service "${held.name}" is owned by ${formatSwitchOwner(held.owner)}`,
      };
    }
    const targetMatches =
      held.target.address === expectedTarget ||
      (input.standbyTarget !== undefined &&
        input.standbyTarget !== null &&
        held.target.address === input.standbyTarget);
    if (!targetMatches) {
      return {
        status: 'target-mismatch',
        service,
        activeTarget: held.target.address,
        expectedTarget,
        hosts: heldHosts,
        detail: `switch routes "${held.name}" to ${held.target.address} instead of ${expectedTarget}`,
      };
    }
    if (normalizePrefix(held.pathPrefix) !== expectedPrefix) {
      return {
        status: 'target-mismatch',
        service,
        activeTarget: held.target.address,
        expectedTarget,
        hosts: heldHosts,
        detail: `switch pathPrefix "${held.pathPrefix}" differs from declared "${expectedPrefix}"`,
      };
    }
    if (
      expectedHosts.length > 0 &&
      heldHosts.length > 0 &&
      !expectedHosts.every((domain) => heldHosts.includes(domain))
    ) {
      return {
        status: 'target-mismatch',
        service,
        activeTarget: held.target.address,
        expectedTarget,
        hosts: heldHosts,
        detail: `switch hosts [${heldHosts.join(', ')}] do not cover declared domains [${expectedHosts.join(', ')}]`,
      };
    }
    if (held.state === 'paused') {
      return {
        status: 'target-mismatch',
        service,
        activeTarget: held.target.address,
        expectedTarget,
        hosts: heldHosts,
        detail: `switch service "${held.name}" is paused since ${held.pausedAt ?? 'unknown'}`,
      };
    }
    return {
      status: 'bound',
      service,
      activeTarget: held.target.address,
      expectedTarget,
      hosts: heldHosts,
    };
  }

  const legacyName = legacyUnscopedSwitchServiceName(input.identity, input.routeId);
  const overlapping = live.services.find((other) =>
    switchRoutesOverlap(other.hosts, other.pathPrefix, expectedHosts, expectedPrefix),
  );
  if (overlapping !== undefined) {
    const otherHosts = normalizeHosts(overlapping.hosts);
    const sameTargetOnLegacy =
      overlapping.name === legacyName &&
      (overlapping.target.address === expectedTarget ||
        (input.standbyTarget !== undefined &&
          input.standbyTarget !== null &&
          overlapping.target.address === input.standbyTarget)) &&
      (overlapping.owner === undefined ||
        sameSwitchOwner(overlapping.owner, input.identity));
    if (sameTargetOnLegacy) {
      return {
        status: 'target-mismatch',
        service,
        activeTarget: overlapping.target.address,
        expectedTarget,
        hosts: otherHosts,
        conflictService: overlapping.name,
        detail: `route is still registered under legacy unscoped switch key "${overlapping.name}" instead of "${service}"`,
      };
    }
    return {
      status: 'host-conflict',
      service,
      activeTarget: overlapping.target.address,
      expectedTarget,
      hosts: otherHosts,
      conflictService: overlapping.name,
      detail: `declared domains [${expectedHosts.join(', ')}] collide with switch service "${overlapping.name}" (${overlapping.target.address})`,
    };
  }

  return {
    status: 'missing',
    service,
    activeTarget: null,
    expectedTarget,
    hosts: [],
    detail: `devkit-switch holds no service "${service}" for ${expectedHosts.join(', ') || input.routeId}`,
  };
}
