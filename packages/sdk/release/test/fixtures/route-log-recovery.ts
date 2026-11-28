import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFile, readFile, stat } from 'node:fs/promises';
import { canonicalJson } from 'stitchdevkit';
import { until } from '../../../../../test/fixtures/until.ts';
import {
  type OwnedLogGenerationBinding,
  rotateOwnedRouteLog,
} from '../../src/node/logs/log-generation-owner.ts';
import { reconcileOwnedLogAction } from '../../src/node/logs/log-generation-reconcile.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
} from '../../src/node/logs/log-generation-storage.ts';
import type { inspectRouteLogWriters } from '../../src/node/route/route-log-writer.ts';

/** The actual nginx writer must retire its old inode before a performed intent is accepted. */
export async function verifyInterruptedRouteRotation(
  binding: OwnedLogGenerationBinding & { logRoot: string },
  reopen: () => Promise<{ exitCode: number }>,
  inspectWriters: typeof inspectRouteLogWriters,
) {
  await expect(
    rotateOwnedRouteLog({
      ...binding,
      reopen: async () => {
        await appendFile(binding.source.file, 'a record in the fresh file\n');
        throw new Error('fixture interrupted before reopen');
      },
    }),
  ).rejects.toThrow('fixture interrupted before reopen; still pending');
  const stateFile = ownedLogStateFile(binding.stateRoot, binding.source.sourceId);
  const state = await readOwnedLogState(stateFile);
  const intent = state?.pending;
  const recorded = state?.generations.at(-1);
  if (!state || !intent?.to || !recorded) throw new Error('fixture intent missing');
  const request: Parameters<typeof reconcileOwnedLogAction>[0] = {
    ...binding,
    reviewedStateDigest: createHash('sha256').update(canonicalJson(state)).digest('hex'),
    decision: 'accept-performed',
    inspect: inspectWriters,
  };
  const inspect = () =>
    inspectWriters({
      sources: [binding.source],
      inventorySha256: binding.configDigest,
      capturedAt: new Date().toISOString(),
      retired: [{ device: String(recorded.device), inode: String(recorded.inode) }],
    });
  expect((await inspect()).reasons).toContain('retired-generation-still-open');
  await expect(reconcileOwnedLogAction(request)).rejects.toThrow('writer not verified');
  expect(await readOwnedLogState(stateFile)).toEqual(state);
  const sealedBefore = await stat(intent.to);
  const activeBefore = await stat(binding.source.file);
  const sealedBytes = await readFile(intent.to);
  expect((await reopen()).exitCode).toBe(0);
  await until(async () => (await inspect()).status === 'verified');
  const accepted = await reconcileOwnedLogAction(request);
  expect(accepted.pending).toBeNull();
  expect(accepted.generations).toHaveLength(state.generations.length + 1);
  expect(accepted.generations.at(-2)?.sealed).toBe(true);
  expect(accepted.generations.at(-1)?.inode).toBe(activeBefore.ino);
  expect((await stat(intent.to)).ino).toBe(sealedBefore.ino);
  expect(await readFile(intent.to)).toEqual(sealedBytes);
  await expect(reconcileOwnedLogAction(request)).rejects.toThrow(
    'no pending generation action',
  );
}
