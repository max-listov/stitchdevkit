import { randomUUID } from 'node:crypto';
import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';
import type { ReleaseEphemeralDatabaseContext } from '../contract/database-adapters.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { holderIsGone, type ProcessOwnerProbe } from '../process/process-owner-probe.ts';
import type {
  DeploymentDatabaseEntry,
  DeploymentDatabaseOutcome,
  DeploymentDatabaseRefusal,
  DeploymentDatabaseRegistry,
  DeploymentDatabaseReleaseOutcome,
  DeploymentDatabaseState,
} from './database-contract.ts';
import {
  DeploymentDatabaseEnvironmentNamesSchema,
  databaseEnvironmentDifferences,
} from './database-contract.ts';
import {
  type DatabaseOperationClock,
  ownsClaim,
  preserveEffectFailure,
  provisioningEntry,
  recordEffectFailure,
  validateProvisionEnvironment,
} from './database-operation.ts';
import { entryFor, readDeploymentDatabases, replaceEntry } from './database-registry.ts';

async function clock(input: {
  now?: (() => Date) | undefined;
  pid?: number | undefined;
  probeOwner?: ProcessOwnerProbe | undefined;
}): Promise<DatabaseOperationClock> {
  const observed = await observeProcessInstance(input.pid ?? process.pid);
  return {
    now: input.now ?? ((): Date => new Date()),
    pid: input.pid ?? process.pid,
    process: observed.state === 'observed' ? observed.instance : null,
    probeOwner: input.probeOwner ?? probeProcessOwner,
  };
}

async function abandoned(
  entry: DeploymentDatabaseEntry,
  held: DatabaseOperationClock,
): Promise<boolean> {
  if (!entry.holder) return false;
  return holderIsGone(held.probeOwner, entry.holder.pid, entry.holder.process ?? null);
}

function lock(stateRoot: string): { stateRoot: string; name: string } {
  return { stateRoot, name: 'deployment-databases' };
}

type IssueIntent =
  | { kind: 'claimed' }
  | { kind: 'settled'; environment: Record<string, string> }
  | { kind: 'refused'; reason: DeploymentDatabaseRefusal; detail: string };

type ReleaseIntent =
  | { kind: 'not-issued' }
  | {
      kind: 'releasing';
      environmentNames: readonly string[];
      drop: (context: ReleaseEphemeralDatabaseContext) => Promise<void>;
    }
  | {
      kind: 'owed';
      reason:
        | 'database-release-uncapable'
        | 'database-provision-in-flight'
        | 'database-release-in-flight'
        | 'database-claim-superseded';
      detail: string;
    };

export async function issueDeploymentDatabase(declaration: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  environmentNames: readonly string[];
  provision?:
    | ((context: ReleaseEphemeralDatabaseContext) => Promise<Record<string, string>>)
    | undefined;
  now?: () => Date;
  pid?: number;
  probeOwner?: ProcessOwnerProbe;
}): Promise<DeploymentDatabaseOutcome> {
  const input = {
    ...declaration,
    identity: ReleaseObservationIdentitySchema.parse(declaration.identity),
    environmentNames: DeploymentDatabaseEnvironmentNamesSchema.parse(
      declaration.environmentNames,
    ),
  };
  if (!input.provision || input.environmentNames.length === 0) {
    return { status: 'not-declared' };
  }
  const held = await clock(input);
  const claim = randomUUID();
  const intent = await withNodeStateLock<IssueIntent>(lock(input.stateRoot), async () => {
    const registry = await readDeploymentDatabases(input.stateRoot);
    const existing = entryFor(registry, input.identity);
    if (!existing) {
      await replaceEntry(
        input.stateRoot,
        registry,
        input.identity,
        provisioningEntry(input, held, claim, null),
      );
      return { kind: 'claimed' };
    }
    if (existing.state === 'issued' && existing.environment) {
      const difference = databaseEnvironmentDifferences(
        existing.environment,
        input.environmentNames,
      );
      if (difference.missing.length || difference.undeclared.length)
        return {
          kind: 'refused',
          reason: 'database-environment-invalid',
          detail:
            'Issued database environment declaration differs from this invocation; reconcile the existing deployment before changing declared names.',
        };
      return { kind: 'settled', environment: { ...existing.environment } };
    }
    if (existing.state === 'release-failed') {
      return debtRefusal(existing);
    }
    if (!(await abandoned(existing, held))) {
      return {
        kind: 'refused',
        reason:
          existing.state === 'provisioning'
            ? 'database-provision-in-flight'
            : 'database-release-in-flight',
        detail: `process ${existing.holder?.pid} is ${existing.state} the database for this deployment; two runs must not create or drop one database at once`,
      };
    }
    if (existing.state === 'releasing') {
      await replaceEntry(input.stateRoot, registry, input.identity, {
        ...existing,
        state: 'release-failed',
        holder: null,
        updatedAt: held.now().toISOString(),
        detail: `the process dropping it (${existing.holder?.pid}) died before saying whether it had`,
      });
      return debtRefusal(existing);
    }
    await replaceEntry(input.stateRoot, registry, input.identity, {
      ...existing,
      state: 'release-failed',
      holder: null,
      updatedAt: held.now().toISOString(),
      detail:
        'Provisioning owner ended before confirming the external effect; reconcile or collect before issuing again.',
    });
    return debtRefusal(existing);
  });
  if (intent.kind === 'refused') {
    return { status: 'refused', reason: intent.reason, detail: intent.detail };
  }
  if (intent.kind === 'settled') {
    return { status: 'issued', environment: intent.environment };
  }
  return await provisionUnderClaim({
    ...input,
    provision: input.provision,
    held,
    claim,
  });
}

function debtRefusal(entry: DeploymentDatabaseEntry): IssueIntent {
  return {
    kind: 'refused',
    reason: 'database-release-debt',
    detail: `this deployment owes a database nobody confirmed dropping${entry.detail ? `: ${entry.detail}` : ''}; collect the debt before issuing another`,
  };
}

async function provisionUnderClaim(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  environmentNames: readonly string[];
  provision: (
    context: ReleaseEphemeralDatabaseContext,
  ) => Promise<Record<string, string>>;
  held: DatabaseOperationClock;
  claim: string;
}): Promise<DeploymentDatabaseOutcome> {
  let environment: Record<string, string>;
  try {
    environment = await input.provision({
      identity: { ...input.identity },
      environmentNames: [...input.environmentNames],
      stateRoot: input.stateRoot,
    });
  } catch (error) {
    return preserveEffectFailure(error, () => recordProvisionFailure(input, error));
  }
  const validated = validateProvisionEnvironment(environment, input.environmentNames);
  if (validated.status === 'invalid') {
    await recordEffectFailure(validated.cause, () =>
      recordProvisionFailure(input, validated.cause),
    );
    return { status: 'refused', reason: validated.reason, detail: validated.detail };
  }
  environment = validated.environment;
  const settled = await withNodeStateLock(
    lock(input.stateRoot),
    async (): Promise<boolean> => {
      const registry = await readDeploymentDatabases(input.stateRoot);
      const current = entryFor(registry, input.identity);
      if (!ownsClaim(current, input.held, input.claim, 'provisioning')) {
        if (!current)
          await replaceEntry(input.stateRoot, registry, input.identity, {
            ...provisioningEntry(input, input.held, input.claim, null),
            state: 'release-failed',
            holder: null,
            detail:
              'Provision returned after its operation claim disappeared; external effect requires reconciliation.',
          });
        return false;
      }
      await replaceEntry(input.stateRoot, registry, input.identity, {
        ...current,
        state: 'issued',
        environment,
        holder: null,
        updatedAt: input.held.now().toISOString(),
      });
      return true;
    },
  );
  if (!settled) {
    return {
      status: 'refused',
      reason: 'database-claim-superseded',
      detail:
        'another writer took the database record of this deployment while it was being created; the values were not handed out because the record no longer says they are current',
    };
  }
  return { status: 'issued', environment };
}

async function recordProvisionFailure(
  input: {
    stateRoot: string;
    identity: ReleaseObservationIdentity;
    environmentNames: readonly string[];
    held: DatabaseOperationClock;
    claim: string;
  },
  error: unknown,
): Promise<void> {
  await withNodeStateLock(lock(input.stateRoot), async () => {
    const registry = await readDeploymentDatabases(input.stateRoot);
    const current = entryFor(registry, input.identity);
    if (!ownsClaim(current, input.held, input.claim, 'provisioning')) {
      if (!current)
        await replaceEntry(input.stateRoot, registry, input.identity, {
          ...provisioningEntry(input, input.held, input.claim, null),
          state: 'release-failed',
          holder: null,
          detail: `Provisioning claim disappeared during an uncertain effect: ${error instanceof Error ? error.message : String(error)}`,
        });
      return;
    }
    await replaceEntry(input.stateRoot, registry, input.identity, {
      ...current,
      state: 'release-failed',
      holder: null,
      updatedAt: input.held.now().toISOString(),
      detail: `creating it did not finish: ${error instanceof Error ? error.message : String(error)}`,
    });
  });
}

export async function releaseDeploymentDatabase(declaration: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  release?: ((context: ReleaseEphemeralDatabaseContext) => Promise<void>) | undefined;
  now?: () => Date;
  pid?: number;
  probeOwner?: ProcessOwnerProbe;
}): Promise<DeploymentDatabaseReleaseOutcome> {
  const input = {
    ...declaration,
    identity: ReleaseObservationIdentitySchema.parse(declaration.identity),
  };
  const held = await clock(input);
  const claim = randomUUID();
  const intent = await withNodeStateLock<ReleaseIntent>(
    lock(input.stateRoot),
    async () => {
      const registry = await readDeploymentDatabases(input.stateRoot);
      const existing = entryFor(registry, input.identity);
      if (!existing) return { kind: 'not-issued' };
      if (!(await abandoned(existing, held)) && existing.holder) {
        return {
          kind: 'owed',
          reason:
            existing.state === 'provisioning'
              ? 'database-provision-in-flight'
              : 'database-release-in-flight',
          detail: `process ${existing.holder.pid} is ${existing.state} the database for this deployment; it is not this caller's to drop`,
        };
      }
      if (!input.release) {
        await replaceEntry(input.stateRoot, registry, input.identity, {
          ...existing,
          state: 'release-failed',
          holder: null,
          updatedAt: held.now().toISOString(),
          detail: 'no capability to drop it was supplied, so nothing dropped it',
        });
        return {
          kind: 'owed',
          reason: 'database-release-uncapable',
          detail:
            'this caller has no way to drop a database, so the record is kept: a deployment that owes one must keep saying so until something drops it',
        };
      }
      await replaceEntry(input.stateRoot, registry, input.identity, {
        ...existing,
        state: 'releasing',
        holder: { pid: held.pid, claim, process: held.process },
        updatedAt: held.now().toISOString(),
      });
      return {
        kind: 'releasing',
        environmentNames: existing.environmentNames,
        drop: input.release,
      };
    },
  );
  if (intent.kind === 'not-issued') return { status: 'not-issued' };
  if (intent.kind === 'owed') {
    return { status: 'owed', reason: intent.reason, detail: intent.detail };
  }
  try {
    await intent.drop({
      identity: { ...input.identity },
      environmentNames: [...intent.environmentNames],
      stateRoot: input.stateRoot,
    });
  } catch (error) {
    return preserveEffectFailure(error, () =>
      settleClaim(input.stateRoot, input.identity, held, claim, {
        state: 'release-failed',
        detail: `dropping it failed: ${error instanceof Error ? error.message : String(error)}`,
      }),
    );
  }
  const settled = await settleClaim(input.stateRoot, input.identity, held, claim, null);
  return settled
    ? { status: 'released' }
    : {
        status: 'owed',
        reason: 'database-claim-superseded',
        detail:
          'The drop returned, but this operation no longer owns the database claim; reconciliation is required.',
      };
}

async function settleClaim(
  stateRoot: string,
  identity: ReleaseObservationIdentity,
  held: DatabaseOperationClock,
  claim: string,
  failure: { state: 'release-failed'; detail: string } | null,
): Promise<boolean> {
  return await withNodeStateLock(lock(stateRoot), async () => {
    const registry = await readDeploymentDatabases(stateRoot);
    const current = entryFor(registry, identity);
    if (!ownsClaim(current, held, claim, 'releasing')) return false;
    await replaceEntry(
      stateRoot,
      registry,
      identity,
      failure
        ? {
            ...current,
            state: failure.state,
            holder: null,
            updatedAt: held.now().toISOString(),
            detail: failure.detail,
          }
        : null,
    );
    return true;
  });
}

export interface DeploymentDatabaseDebt {
  identity: ReleaseObservationIdentity;
  reason: 'release-failed' | 'intent-abandoned';
  state: DeploymentDatabaseState;
  detail: string;
}

export async function deploymentDatabaseDebts(input: {
  registry: DeploymentDatabaseRegistry;
  pid?: number;
  probeOwner?: ProcessOwnerProbe;
}): Promise<DeploymentDatabaseDebt[]> {
  const held = await clock(input);
  const debts: DeploymentDatabaseDebt[] = [];
  for (const entry of input.registry.entries) {
    if (entry.state !== 'release-failed' && !(await abandoned(entry, held))) continue;
    debts.push({
      identity: entry.identity,
      reason: entry.state === 'release-failed' ? 'release-failed' : 'intent-abandoned',
      state: entry.state,
      detail:
        entry.detail ??
        `left ${entry.state} by process ${entry.holder?.pid ?? 'unknown'}, which is gone`,
    });
  }
  return debts;
}

export async function collectDeploymentDatabaseDebt(input: {
  stateRoot: string;
  projectId: string;
  release?: ((context: ReleaseEphemeralDatabaseContext) => Promise<void>) | undefined;
  now?: () => Date;
  pid?: number;
  probeOwner?: ProcessOwnerProbe;
}): Promise<{
  collected: ReleaseObservationIdentity[];
  owed: DeploymentDatabaseDebt[];
}> {
  const held = await clock(input);
  const registry = await readDeploymentDatabases(input.stateRoot);
  const mine = (
    await deploymentDatabaseDebts({
      registry,
      pid: held.pid,
      ...(input.probeOwner ? { probeOwner: input.probeOwner } : {}),
    })
  ).filter((debt) => debt.identity.projectId === input.projectId);
  const collected: ReleaseObservationIdentity[] = [];
  const owed: DeploymentDatabaseDebt[] = [];
  for (const debt of mine) {
    const outcome = await releaseDeploymentDatabase({
      stateRoot: input.stateRoot,
      identity: debt.identity,
      ...(input.release ? { release: input.release } : {}),
      ...(input.now ? { now: input.now } : {}),
      pid: held.pid,
      ...(input.probeOwner ? { probeOwner: input.probeOwner } : {}),
    });
    if (outcome.status === 'released') collected.push(debt.identity);
    else if (outcome.status === 'owed') owed.push({ ...debt, detail: outcome.detail });
  }
  return { collected, owed };
}

export function describeDeploymentDatabase(outcome: DeploymentDatabaseOutcome): string {
  if (outcome.status === 'issued') {
    return `issued a database for ${Object.keys(outcome.environment).sort().join(', ')}`;
  }
  return outcome.status === 'not-declared'
    ? 'this deployment declares no database of its own and keeps the one it was pointed at'
    : `${outcome.reason}: ${outcome.detail}`;
}
