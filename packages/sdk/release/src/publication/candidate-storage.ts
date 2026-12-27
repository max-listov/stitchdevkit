import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ZodError } from 'zod';
import packageMetadata from '../../../package.json' with { type: 'json' };
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  type PublicationCandidateCheckpoint,
  PublicationCandidateCheckpointSchema,
  PublicationDiscoveryAttemptSchema,
  type PublicationObservationHealth,
  StrictPublicationCandidateCheckpointSchema,
  StrictPublicationDiscoveryAttemptSchema,
} from './candidate-contract.ts';

function checkpointPath(root: string, observerId: string): string {
  return path.join(root, 'coordination', `${observerId}.json`);
}

function discoveryAttemptPath(root: string, observerId: string): string {
  return path.join(root, 'coordination', `${observerId}.discovery.json`);
}

export function publicationCandidateTransitionLockPath(
  root: string,
  observerId: string,
): string {
  return `${checkpointPath(root, observerId)}.lock`;
}

export async function writePublicationCandidateCheckpoint(
  root: string,
  checkpoint: PublicationCandidateCheckpoint,
): Promise<PublicationCandidateCheckpoint> {
  const target = checkpointPath(root, checkpoint.declaration.observerId);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  const stamped = StrictPublicationCandidateCheckpointSchema.parse({
    ...checkpoint,
    writtenByVersion: packageMetadata.version,
  });
  await writeFileAtomic(target, `${JSON.stringify(stamped, null, 2)}\n`, { mode: 0o644 });
  return stamped;
}

function projectPublicationObservationHealth(
  health: PublicationObservationHealth,
  nowMs: number,
): PublicationObservationHealth {
  if (health.status === 'settled') return health;
  const ageMs = nowMs - new Date(health.observedAt).getTime();
  if (ageMs <= health.staleAfterMs) return health;
  const age = `no observation for ${Math.round(ageMs / 1_000)}s against a ${Math.round(
    health.staleAfterMs / 1_000,
  )}s freshness budget`;
  return {
    ...health,
    status: 'stale',
    detail: (health.detail === null ? age : `${health.detail} · ${age}`).slice(0, 512),
  };
}

export async function readPublicationCandidateCheckpoint(input: {
  root: string;
  observerId: string;
  now?: string;
}): Promise<PublicationCandidateCheckpoint | null> {
  try {
    const raw = await readFile(checkpointPath(input.root, input.observerId));
    if (raw.byteLength > 1_048_576)
      throw new Error('Publication checkpoint is oversized');
    const checkpoint = PublicationCandidateCheckpointSchema.parse(
      JSON.parse(raw.toString('utf8')),
    );
    const nowMs = input.now === undefined ? Date.now() : new Date(input.now).getTime();
    return {
      ...checkpoint,
      coordination: {
        ...checkpoint.coordination,
        health: projectPublicationObservationHealth(
          checkpoint.coordination.health,
          nowMs,
        ),
      },
    };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * When the registry was last asked for undeclared releases, or `null` when it never was or the
 * record cannot be read. Only a throttle lives here: a damaged record costs one early read, which
 * rewrites it, and must not stop an observer from noticing a release.
 */
export async function readPublicationDiscoveryAttempt(input: {
  root: string;
  observerId: string;
}): Promise<string | null> {
  try {
    const raw = await readFile(discoveryAttemptPath(input.root, input.observerId));
    return PublicationDiscoveryAttemptSchema.parse(JSON.parse(raw.toString('utf8')))
      .attemptedAt;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError || error instanceof ZodError)
      return null;
    throw error;
  }
}

export async function writePublicationDiscoveryAttempt(input: {
  root: string;
  observerId: string;
  attemptedAt: string;
}): Promise<void> {
  const target = discoveryAttemptPath(input.root, input.observerId);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  const record = StrictPublicationDiscoveryAttemptSchema.parse({
    schema: 'publication-discovery-attempt/v1',
    writtenByVersion: packageMetadata.version,
    attemptedAt: input.attemptedAt,
  });
  await writeFileAtomic(target, `${JSON.stringify(record)}\n`, { mode: 0o644 });
}
