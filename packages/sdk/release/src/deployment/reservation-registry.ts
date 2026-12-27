import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  DEFAULT_RESERVATION_RANGE,
  type DeploymentReservationRegistry,
  DeploymentReservationRegistrySchema,
} from './reservation-contract.ts';
import { settlePreparedReservationRecoveries } from './reservation-recovery-journal.ts';

export function deploymentReservationFile(stateRoot: string): string {
  return path.join(stateRoot, 'deployment-reservations.json');
}

export async function readDeploymentReservations(
  stateRoot: string,
  range = DEFAULT_RESERVATION_RANGE,
): Promise<DeploymentReservationRegistry> {
  const raw = await readFile(deploymentReservationFile(stateRoot), 'utf8').catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (raw === null) {
    return DeploymentReservationRegistrySchema.parse({
      schema: 'deployment-reservations/v1',
      revision: 0,
      range,
      reservations: [],
      quarantined: [],
      runtimeLeases: [],
    });
  }
  const parsed = DeploymentReservationRegistrySchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) {
    throw new Error(
      `deployment-reservation-registry-corrupt: ${deploymentReservationFile(stateRoot)}`,
    );
  }
  return parsed.data;
}

export async function writeDeploymentReservationRegistryUnderLock(
  stateRoot: string,
  registry: DeploymentReservationRegistry,
): Promise<void> {
  await mkdirExactMode(stateRoot, { mode: 0o755, recursive: true });
  const target = deploymentReservationFile(stateRoot);
  const previous = await readFile(target, 'utf8').catch(
    (cause: NodeJS.ErrnoException) => {
      if (isMissing(cause)) return null;
      throw cause;
    },
  );
  if (previous !== null) await settlePreparedReservationRecoveries(stateRoot, previous);
  await writeFileAtomic(target, serializeDeploymentReservationRegistry(registry), {
    mode: 0o644,
    durability: 'directory',
  });
}

export function serializeDeploymentReservationRegistry(
  registry: DeploymentReservationRegistry,
): string {
  return `${JSON.stringify(DeploymentReservationRegistrySchema.parse(registry), null, 2)}\n`;
}
