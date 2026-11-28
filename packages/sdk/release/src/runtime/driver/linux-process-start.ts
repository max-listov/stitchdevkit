import path from 'node:path';
import type { RuntimeAction, RuntimeDefinition } from '../../contract/runtime-owner.ts';
import type { RuntimePortLease } from '../../deployment/reservation-contract.ts';
import { readDeploymentReservations } from '../../deployment/reservation-registry.ts';
import {
  launchProjectRunProcess,
  type ProjectRunReadiness,
  stopOwnedProjectRun,
  waitForProjectRunReadiness,
} from '../../run/project/project-run-process.ts';
import {
  acquireRuntimePortLease,
  releaseRuntimePortLease,
  renewRuntimePortLease,
} from '../port-lease.ts';
import { keepPortLeased } from '../port-lease-keeper.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';
import { DEFAULT_LEASE_TTL_MS } from './linux-process-observe.ts';
import {
  executable,
  type LinuxProcessConfig,
  type ProcessTarget,
  processStillMatches,
  targetIdentity,
  waitForHttp,
} from './linux-process-support.ts';

type StartInput = Parameters<RuntimeTargetAdapter<ProcessTarget>['start']>[0];
type StartResult = Awaited<ReturnType<RuntimeTargetAdapter<ProcessTarget>['start']>>;

const failed = (reason: string): StartResult => ({
  status: 'failed',
  identity: null,
  reason,
});

/** The variables an action reads from the endpoints of the actions it depends on. */
function providerEnvironment(input: {
  action: RuntimeAction;
  definition: RuntimeDefinition;
  operationId: string;
  leases: readonly RuntimePortLease[];
}): { environment: Record<string, string> } | { refusal: StartResult } {
  const environment: Record<string, string> = {};
  for (const binding of input.action.environmentBindings) {
    const provider = input.definition.actions.find(
      (candidate) => candidate.id === binding.providerActionId,
    );
    const endpoint = provider?.endpoints.find(
      (candidate) => candidate.id === binding.providerEndpointId,
    );
    const providerLease = endpoint
      ? input.leases.find(
          (candidate) =>
            candidate.operationId === input.operationId &&
            candidate.actionId === binding.providerActionId &&
            (provider?.port.kind !== 'automatic' ||
              candidate.binding === endpoint.binding),
        )
      : null;
    if (
      !endpoint ||
      !providerLease ||
      new Date(providerLease.expiresAt).getTime() <= Date.now()
    )
      return {
        refusal: failed(
          `provider binding ${binding.providerActionId}/${binding.providerEndpointId} is unavailable or stale`,
        ),
      };
    environment[binding.variable] =
      binding.value === 'port'
        ? String(providerLease.port)
        : `http:${'//'}127.0.0.1:${providerLease.port}${endpoint.path}`;
  }
  return { environment };
}

/** The port the action declares, leased to this operation, or the reason it cannot be. */
async function leasePort(
  config: LinuxProcessConfig,
  input: StartInput,
): Promise<{ lease: RuntimePortLease | null } | { refusal: StartResult }> {
  const { action } = input;
  if (action.port.kind === 'none') return { lease: null };
  const binding = action.port.kind === 'automatic' ? action.port.binding : 'fixed';
  const outcome = await acquireRuntimePortLease({
    stateRoot: config.stateRoot,
    operationId: input.operationId,
    definitionId: input.definitionId,
    actionId: input.actionId,
    binding,
    ttlMs: config.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
    ...(action.port.kind === 'fixed' ? { requestedPort: action.port.port } : {}),
    ...(config.portRange ? { range: config.portRange } : {}),
    ...(config.probePort ? { probe: config.probePort } : {}),
  });
  if (outcome.status !== 'leased')
    return {
      refusal: failed(
        outcome.status === 'port-conflict'
          ? `port ${outcome.port} is already owned`
          : 'runtime port range is exhausted',
      ),
    };
  return { lease: outcome.lease };
}

/** Whether the declared readiness was confirmed, and what was seen when it was not. */
async function confirmReadiness(input: {
  action: RuntimeAction;
  lease: RuntimePortLease | null;
  child: { processGroupId: number; pid: number; birth: string };
  signal: AbortSignal;
}): Promise<{
  ready: boolean;
  foreignListener: boolean;
  lastObservation: string | null;
}> {
  const { action, lease, child } = input;
  const alive = () => processStillMatches(child);
  let ready = true;
  let foreignListener = false;
  let lastObservation: string | null = null;
  if (action.readiness.kind === 'tcp') {
    const probed: ProjectRunReadiness =
      lease === null
        ? { status: 'timeout' }
        : await waitForProjectRunReadiness({
            port: lease.port,
            timeoutMs: action.readiness.timeoutMs,
            owner: { processGroupId: child.processGroupId },
          });
    ready = probed.status === 'ready';
    foreignListener = probed.status === 'foreign-listener';
  }
  if (action.readiness.kind === 'http') {
    if (lease === null) ready = false;
    else {
      const answered = await waitForHttp({
        port: lease.port,
        path: action.readiness.endpoint,
        statuses: action.readiness.statuses,
        ...(action.readiness.bodyIncludes === undefined
          ? {}
          : { bodyIncludes: action.readiness.bodyIncludes }),
        timeoutMs: action.readiness.timeoutMs,
        alive,
        signal: input.signal,
      });
      ready = answered.ready;
      if (!answered.ready) lastObservation = answered.last;
    }
  }
  return { ready, foreignListener, lastObservation };
}

function releaseLease(
  config: LinuxProcessConfig,
  lease: RuntimePortLease,
  operationId: string,
) {
  return releaseRuntimePortLease({
    stateRoot: config.stateRoot,
    leaseId: lease.leaseId,
    operationId,
  });
}

/** Launch the target's process under its own session and confirm it is ready before saying so. */
export async function startProcess(
  config: LinuxProcessConfig,
  input: StartInput,
): Promise<StartResult> {
  const { action, target, definition, operationId, actionId, signal } = input;
  if (action.secretRefs.length > 0)
    return failed('this node has no declared runtime secret resolver');
  const registry = await readDeploymentReservations(config.stateRoot);
  const provided = providerEnvironment({
    action,
    definition,
    operationId,
    leases: registry.runtimeLeases,
  });
  if ('refusal' in provided) return provided.refusal;
  const leased = await leasePort(config, input);
  if ('refusal' in leased) return leased.refusal;
  const { lease } = leased;
  const leaseTtlMs = config.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const sessionRoot = path.join(
    config.stateRoot,
    'runtime-owner',
    'runs',
    operationId,
    actionId,
  );
  try {
    const selected = executable(target);
    const child = await launchProjectRunProcess({
      executable: selected.command,
      args: selected.args,
      cwd: target.checkoutRoot,
      port: lease?.port ?? null,
      stateRoot: sessionRoot,
      sessionRoot,
      logFile: path.join(sessionRoot, 'run.log'),
      environment: Object.fromEntries([
        ...action.envAllowlist.map((name) => [name, Bun.env[name]]),
        ...Object.entries(provided.environment),
      ]),
      inheritEnvironment: false,
      maxLogBytes: 16 * 1_048_576,
    });
    const alive = () => processStillMatches(child);
    const readiness = await confirmReadiness({ action, lease, child, signal });
    if (!readiness.ready || !(await alive())) {
      await stopOwnedProjectRun({ identity: child });
      if (lease) await releaseLease(config, lease, operationId);
      return failed(
        readiness.foreignListener
          ? `port ${lease?.port} answered, but the listening socket is held outside the process group this node started, so the declared readiness belongs to someone else`
          : `declared readiness was not confirmed for the owned process${
              readiness.lastObservation === null
                ? ''
                : ` (last observed: ${readiness.lastObservation})`
            }`,
      );
    }
    if (lease)
      keepPortLeased({
        lease,
        ttlMs: leaseTtlMs,
        alive,
        renew: () =>
          renewRuntimePortLease({
            stateRoot: config.stateRoot,
            leaseId: lease.leaseId,
            operationId,
            ttlMs: leaseTtlMs,
          }),
      });
    return {
      status: 'ready',
      identity: {
        nodeId: config.nodeId,
        bootId: await config.bootId(),
        targetIdentity: targetIdentity(target),
        startToken: `${child.pid}:${child.processGroupId}:${child.birth}`,
        ...(child.instance ? { processInstance: child.instance } : {}),
        managerInvocation: lease ? `${lease.leaseId}:${lease.operationId}` : null,
        startedAt: null,
      },
      reason: null,
    };
  } catch (error) {
    if (lease) await releaseLease(config, lease, operationId);
    return failed(String(error));
  }
}
