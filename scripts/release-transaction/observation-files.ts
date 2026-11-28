import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  type CanonicalReleaseTransactionEvent,
  CanonicalReleaseTransactionEventSchema,
  UtcInstantSchema,
} from 'stitchdevkit';
import { z } from 'zod';
import { RELEASE_VERSION_PATTERN } from '../../packages/sdk/src/release-version.ts';
import { ReleaseTransactionStateSchema } from './contract.ts';
import { readRootOwnedFile } from './io.ts';

const MAX_EVENT_BYTES = 262_144;

const EVENT_FILE = /^([0-9]{12})\.json$/;

export class CorruptExistingObservationRecordError extends Error {
  constructor() {
    super('Canonical observation lane contains a corrupt event record');
    this.name = 'CorruptExistingObservationRecordError';
  }
}

export function opaque(value: unknown): string {
  return `crt1_${createHash('sha256').update(JSON.stringify(value)).digest('base64url')}`;
}

export function transactionRoot(stateRoot: string, version: string): string {
  return path.join(stateRoot, version);
}

export function observationRoot(stateRoot: string): string {
  return path.join(stateRoot, 'observation');
}

export function compareVersionDirectories(left: string, right: string): number {
  if (!RELEASE_VERSION_PATTERN.test(left) || !RELEASE_VERSION_PATTERN.test(right)) {
    return left.localeCompare(right);
  }
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export async function readOwned(
  file: string,
  expectedUid: number,
  maxBytes = MAX_EVENT_BYTES,
): Promise<string> {
  return await readRootOwnedFile(file, maxBytes, expectedUid);
}

export async function eventFiles(
  root: string,
): Promise<Array<{ sequence: number; file: string }>> {
  const entries = await readdir(path.join(root, 'entries')).catch(
    (error: unknown): string[] => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    },
  );
  return entries
    .map((entry) => {
      const match = EVENT_FILE.exec(entry);
      const sequence = match?.[1] ? Number(match[1]) : null;
      return sequence ? { sequence, file: path.join(root, 'entries', entry) } : null;
    })
    .filter((entry): entry is { sequence: number; file: string } => entry !== null)
    .sort((left, right) => left.sequence - right.sequence);
}

export async function findEventIndex(
  files: Array<{ sequence: number; file: string }>,
  cursor: string,
  expectedUid: number,
): Promise<number> {
  for (const [index, entry] of files.entries()) {
    const event = CanonicalReleaseTransactionEventSchema.safeParse(
      JSON.parse(await readOwned(entry.file, expectedUid)),
    );
    if (event.success && event.data.cursor === cursor) return index;
  }
  return -1;
}

export async function exactEvent(
  root: string,
  cursor: string,
  expectedUid: number,
): Promise<CanonicalReleaseTransactionEvent | null> {
  /* An event store that cannot be read is not an expired cursor: the read fails with its cause. */
  const files = await eventFiles(root);
  const index = await findEventIndex(files, cursor, expectedUid);
  if (index < 0) return null;
  const selected = files[index];
  if (!selected) return null;
  return CanonicalReleaseTransactionEventSchema.parse(
    JSON.parse(await readOwned(selected.file, expectedUid)),
  );
}

export const ControllerOutcomeSchema = z.strictObject({
  schema: z.literal('canonical-release-controller-outcome/v1'),
  outcome: z.enum(['identity-incomplete', 'failed', 'fenced']),
  occurredAt: UtcInstantSchema,
  state: ReleaseTransactionStateSchema,
});
