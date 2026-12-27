import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { NodeRouteDomainPolicy } from '../node/route/domain-policy.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import {
  type TrafficSwitchClient,
  TrafficSwitchRefusal,
  trafficSwitchClient,
} from '../traffic-switch/client.ts';
import { readTrafficSwitchNodePolicy } from '../traffic-switch/node-install.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../traffic-switch/node-layout.ts';
import {
  type EffectiveNginxReader,
  memoizedEffectiveNginx,
  safeEffectiveNginx,
} from '../traffic-switch/node-nginx-routes.ts';
import { auditTrafficSwitchParity } from '../traffic-switch/node-parity.ts';
import {
  readExpectedSwitchServices,
  switchServiceFindings,
} from '../traffic-switch/node-services.ts';
import {
  backfillOwnedSwitchServiceOwners,
  migrateNodeLegacySwitchServices,
  type SwitchServiceOwnershipSpec,
} from '../traffic-switch/service-migration.ts';
import { switchOwnerOf } from '../traffic-switch/service-name.ts';
import type { HostAppsCatalog } from './contract.ts';
import type {
  HostAppsReconcileReceipt,
  HostAppsReconcileTrafficSwitch,
} from './contract-events.ts';

type ReconcileTarget = HostAppsReconcileReceipt['targets'][number];

const HEALTHY_TARGET_STATUSES: ReadonlySet<ReconcileTarget['status']> = new Set([
  'already-running',
  'started',
]);

function targetHealthPath(
  target: HostAppsCatalog['deployments'][number]['targets'][number] | undefined,
): { readonly path: string; readonly timeoutMs: number } {
  if (target?.kind !== 'systemd') return { path: '/', timeoutMs: 5_000 };
  const probe = target.operator?.boot?.probe;
  if (probe?.kind === 'http') {
    const parsed = URL.parse(probe.url);
    if (parsed !== null) {
      return {
        path: parsed.pathname || '/',
        timeoutMs: Math.min(probe.timeoutMs, 10_000),
      };
    }
  }
  return { path: '/', timeoutMs: 5_000 };
}

/**
 * Reconcile the node's live `devkit-switch` against `catalog.json` and effective `nginx`:
 * 1. Atomically migrates unambiguously owned legacy unscoped keys (`primary-production-*`).
 * 2. Safely restores missing expected switch routes for targets proven running in this reconcile
 *    pass (using each target's declared HTTP readiness path and deployment owner).
 * 3. Audits remaining service drift (`missing`, `foreign`, `owner-mismatch`, `paused`, `draining`)
 *    and node-wide `catalog <-> devkit-switch <-> nginx` parity (orphaned services, unrouted nginx
 *    hosts sent to `:8080`, and switch services whose nginx still bypasses `:8080`).
 */
export async function reconcileNodeTrafficSwitch(input: {
  readonly stateRoot: string;
  readonly catalog: HostAppsCatalog;
  readonly targets: readonly ReconcileTarget[];
  readonly layout?: TrafficSwitchNodeLayout;
  readonly client?: TrafficSwitchClient;
  readonly includeRoot?: string | null;
  readonly domainPolicies?: readonly NodeRouteDomainPolicy[];
  readonly effectiveNginx?: EffectiveNginxReader;
}): Promise<HostAppsReconcileTrafficSwitch> {
  const layout = input.layout ?? trafficSwitchNodeLayout();
  if (input.client === undefined) {
    try {
      const policy = readTrafficSwitchNodePolicy(layout.settingsDirectory);
      if (policy === null) return { status: 'undeclared' };
    } catch (error) {
      return {
        status: 'unavailable',
        reason: 'policy-unreadable',
        detail: describeFailure(error),
      };
    }
  }
  const client =
    input.client ?? trafficSwitchClient({ socketPath: layout.controlSocket });
  let status: Awaited<ReturnType<TrafficSwitchClient['status']>>;
  try {
    status = await client.status();
  } catch (error) {
    return {
      status: 'unavailable',
      reason: 'switch-not-answering',
      detail: describeFailure(error),
    };
  }
  if (status.stateUnreadable !== null) {
    return {
      status: 'unavailable',
      reason: 'state-unreadable',
      detail: status.stateUnreadable.detail,
    };
  }

  const migrated: Array<{ from: string; to: string }> = [];
  const restored: Array<{ service: string; route: string; target: string }> = [];
  const findings: Array<{
    code: string;
    service: string | null;
    host: string | null;
    detail: string;
  }> = [];

  try {
    const migration = await migrateNodeLegacySwitchServices({
      client,
      stateRoot: input.stateRoot,
    });
    for (const entry of migration.migrated) {
      migrated.push({ from: entry.from, to: entry.to });
    }
  } catch (error) {
    findings.push({
      code: 'switch-legacy-migration-failed',
      service: null,
      host: null,
      detail: describeFailure(error),
    });
  }

  const memoizedNginx = input.effectiveNginx
    ? memoizedEffectiveNginx(input.effectiveNginx)
    : undefined;
  const expected = await readExpectedSwitchServices({
    stateRoot: input.stateRoot,
    listen: status.listen,
    includeRoot: input.includeRoot ?? null,
    ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
    ...(memoizedNginx ? { effectiveNginx: memoizedNginx } : {}),
  });

  const targetStatusByKey = new Map<string, ReconcileTarget['status']>();
  for (const target of input.targets) {
    targetStatusByKey.set(canonicalJson(target.identity), target.status);
  }

  status = await client.status();
  const heldNames = new Set(status.services.map((one) => one.name));
  const backfillSpecs: SwitchServiceOwnershipSpec[] = [];
  for (const exp of expected) {
    if (!heldNames.has(exp.name) || exp.identity === undefined) continue;
    const deployment = input.catalog.deployments.find(
      (entry) => canonicalJson(entry.identity) === canonicalJson(exp.identity),
    );
    const route = deployment?.routes.find((one) => one.id === exp.route);
    const parsedUpstream = route?.upstream ? URL.parse(route.upstream) : null;
    if (!route || !parsedUpstream || parsedUpstream.port === '') continue;
    backfillSpecs.push({
      name: exp.name,
      owner: switchOwnerOf(exp.identity),
      host: parsedUpstream.hostname,
      canonicalPort: Number(parsedUpstream.port),
      hosts: route.domains,
      pathPrefix: route.pathPrefix,
    });
  }
  if (backfillSpecs.length > 0) {
    try {
      await backfillOwnedSwitchServiceOwners({
        client,
        services: backfillSpecs,
        status,
      });
    } catch (error) {
      findings.push({
        code:
          error instanceof TrafficSwitchRefusal
            ? error.code
            : 'switch-owner-backfill-failed',
        service: null,
        host: null,
        detail: describeFailure(error),
      });
    }
  }

  for (const exp of expected) {
    if (heldNames.has(exp.name)) continue;
    if (exp.identity === undefined || exp.targetId === undefined) continue;
    const targetKey = canonicalJson({ ...exp.identity, targetId: exp.targetId });
    const targetStatus = targetStatusByKey.get(targetKey);
    if (targetStatus === undefined || !HEALTHY_TARGET_STATUSES.has(targetStatus))
      continue;
    const deployment = input.catalog.deployments.find(
      (entry) => canonicalJson(entry.identity) === canonicalJson(exp.identity),
    );
    const route = deployment?.routes.find((one) => one.id === exp.route);
    if (!deployment || !route) continue;
    const target = deployment.targets.find((one) => one.id === exp.targetId);
    const health = targetHealthPath(target);
    try {
      await client.deploy(exp.name, {
        target: exp.target,
        ...(route.domains.length > 0 ? { hosts: [...route.domains] } : {}),
        pathPrefix: route.pathPrefix,
        health: { path: health.path, timeoutMs: health.timeoutMs },
        owner: switchOwnerOf(exp.identity),
      });
      restored.push({ service: exp.name, route: exp.route, target: exp.target });
      heldNames.add(exp.name);
    } catch (error) {
      const code =
        error instanceof TrafficSwitchRefusal ? error.code : 'switch-restore-failed';
      findings.push({
        code,
        service: exp.name,
        host: route.domains[0] ?? null,
        detail: describeFailure(error),
      });
    }
  }

  const finalStatus = await client.status();
  let effectiveNginxText: string | undefined;
  if (memoizedNginx) {
    const effective = await safeEffectiveNginx(memoizedNginx);
    if (effective.status === 'ok') effectiveNginxText = effective.text;
    else {
      findings.push({
        code: 'nginx-unreadable',
        service: null,
        host: null,
        detail:
          'nginx effective configuration could not be read for ingress parity check',
      });
    }
  }

  for (const serviceFinding of switchServiceFindings(
    finalStatus,
    expected,
    effectiveNginxText,
  )) {
    findings.push({
      code: serviceFinding.finding,
      service: serviceFinding.service,
      host: null,
      detail: `${serviceFinding.service} (route ${serviceFinding.route}): ${serviceFinding.finding}`,
    });
  }

  for (const parityFinding of auditTrafficSwitchParity({
    status: finalStatus,
    catalog: input.catalog,
    ...(effectiveNginxText !== undefined ? { effectiveNginxText } : {}),
  })) {
    findings.push({
      code: parityFinding.code,
      service: parityFinding.service,
      host: parityFinding.host,
      detail: parityFinding.detail,
    });
  }

  return {
    status: findings.length === 0 ? 'ok' : 'degraded',
    listen: finalStatus.listen,
    migrated,
    restored,
    findings,
  };
}
