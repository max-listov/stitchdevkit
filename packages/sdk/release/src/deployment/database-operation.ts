import type { ProcessInstance } from 'stitchkit/process';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { ProcessOwnerProbe } from '../process/process-owner-probe.ts';
import {
  type DeploymentDatabaseEntry,
  DeploymentDatabaseEntrySchema,
  DeploymentDatabaseEnvironmentSchema,
  databaseEnvironmentDifferences,
} from './database-contract.ts';

export interface DatabaseOperationClock {
  now: () => Date;
  pid: number;
  probeOwner: ProcessOwnerProbe;
  process: ProcessInstance | null;
}

export function ownsClaim(
  entry: DeploymentDatabaseEntry | undefined,
  held: { pid: number; process: ProcessInstance | null },
  claim: string,
  state: 'provisioning' | 'releasing',
): entry is DeploymentDatabaseEntry {
  return (
    entry?.state === state &&
    entry.holder?.claim === claim &&
    entry.holder.pid === held.pid &&
    canonicalJson(entry.holder.process ?? null) === canonicalJson(held.process)
  );
}

export async function recordEffectFailure(
  primary: unknown,
  record: () => Promise<unknown>,
): Promise<void> {
  try {
    await record();
  } catch (settlement) {
    throw new AggregateError(
      [primary, settlement],
      'database-effect-and-settlement-failed',
    );
  }
}

export async function preserveEffectFailure(
  primary: unknown,
  record: () => Promise<unknown>,
): Promise<never> {
  await recordEffectFailure(primary, record);
  throw primary;
}

export function provisioningEntry(
  input: { identity: ReleaseObservationIdentity; environmentNames: readonly string[] },
  held: { pid: number; process: ProcessInstance | null; now: () => Date },
  claim: string,
  issuedAt: string | null,
): DeploymentDatabaseEntry {
  const stamp = held.now().toISOString();
  return DeploymentDatabaseEntrySchema.parse({
    identity: input.identity,
    environmentNames: [...input.environmentNames],
    state: 'provisioning',
    holder: { pid: held.pid, claim, process: held.process },
    issuedAt: issuedAt ?? stamp,
    updatedAt: stamp,
  });
}

export function validateProvisionEnvironment(
  environment: unknown,
  names: readonly string[],
):
  | { status: 'valid'; environment: Record<string, string> }
  | {
      status: 'invalid';
      reason: 'database-environment-invalid' | 'database-name-undeclared';
      detail: string;
      cause: Error;
    } {
  const validated = DeploymentDatabaseEnvironmentSchema.safeParse(environment);
  const differences = validated.success
    ? databaseEnvironmentDifferences(validated.data, names)
    : { missing: [], undeclared: [] };
  const missing = differences.missing;
  if (!validated.success || missing.length > 0) {
    const detail = !validated.success
      ? `database-environment-invalid: ${validated.error.message}`
      : `database-environment-invalid: missing declared names ${missing.join(', ')}`;
    return {
      status: 'invalid',
      reason: 'database-environment-invalid',
      detail,
      cause: new Error(
        detail,
        !validated.success ? { cause: validated.error } : undefined,
      ),
    };
  }
  const first = differences.undeclared[0];
  if (first !== undefined) {
    const detail = `the capability returned ${first}, which this repository does not declare`;
    return {
      status: 'invalid',
      reason: 'database-name-undeclared',
      detail,
      cause: new Error(detail),
    };
  }
  return { status: 'valid', environment: validated.data };
}
