import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { acquireRunScratch, canonicalJson, writeFileExactMode } from 'stitchdevkit';
import { OwnedLogSourceSchema } from '../src/contract/owned-log.ts';
import {
  initializeOwnedLogGenerations,
  rotateOwnedRouteLog,
} from '../src/node/logs/log-generation-owner.ts';
import { reconcileOwnedLogAction } from '../src/node/logs/log-generation-reconcile.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
} from '../src/node/logs/log-generation-storage.ts';
import { inspectRouteLogWriters } from '../src/node/route/route-log-writer.ts';

test('runtime interrupted rotation uses its native owner inspector; retired writer, wrong PID and shared authority refuse without replay', async () => {
  const scratch = await acquireRunScratch({ prefix: 'runtime-generation-reconcile' });
  const file = path.join(scratch.root, 'runtime.log');
  await writeFileExactMode(file, 'original runtime record\n', { mode: 0o640 });
  const source = OwnedLogSourceSchema.parse({
    sourceId: 'runtime-source',
    kind: 'runtime-out',
    scope: 'project',
    owner: 'node-owned',
    writerId: 'native-runtime-owner',
    file,
    format: 'text',
    semanticRevision: 'runtime-v1',
    resetCapability: 'preserve-inode',
    retentionSeconds: 86400,
    maxGenerations: 3,
    maxBytes: 1048576,
    mode: 0o640,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  });
  const binding = {
    source,
    stateRoot: path.join(scratch.root, 'state'),
    configDigest: 'a'.repeat(64),
  };
  const retired = await open(file, constants.O_WRONLY | constants.O_APPEND);
  let retiredOpen = true;
  let active: FileHandle | undefined;
  const inspect: typeof inspectRouteLogWriters = (input) =>
    inspectRouteLogWriters({ ...input, writerPids: [process.pid] });
  try {
    await initializeOwnedLogGenerations(binding);
    await expect(
      rotateOwnedRouteLog({
        ...binding,
        logRoot: scratch.root,
        inspect,
        reopen: async () => {
          active = await open(file, constants.O_WRONLY | constants.O_APPEND);
          await active.write('new runtime record\n');
          throw new Error('fixture after rename and new writer open');
        },
      }),
    ).rejects.toThrow('fixture after rename and new writer open');
    const stateFile = ownedLogStateFile(binding.stateRoot, source.sourceId);
    const state = await readOwnedLogState(stateFile);
    const destination = state?.pending?.to;
    if (!state || !destination) throw new Error('fixture intent missing');
    const request: Parameters<typeof reconcileOwnedLogAction>[0] = {
      ...binding,
      reviewedStateDigest: createHash('sha256')
        .update(canonicalJson(state))
        .digest('hex'),
      decision: 'accept-performed',
    };
    const old = await stat(destination);
    const current = await stat(file);
    await expect(reconcileOwnedLogAction(request)).rejects.toThrow(
      'requires its owning writer inspector',
    );
    await expect(reconcileOwnedLogAction({ ...request, inspect })).rejects.toThrow(
      'retired-generation-still-open',
    );
    await expect(
      reconcileOwnedLogAction({
        ...request,
        source: {
          ...source,
          kind: 'security',
          scope: 'shared-security',
          resetCapability: 'forbidden',
        },
        inspect,
      }),
    ).rejects.toThrow('cannot mutate shared security');
    expect(await readOwnedLogState(stateFile)).toEqual(state);
    await retired.close();
    retiredOpen = false;
    const wrongInspector: typeof inspectRouteLogWriters = (input) =>
      inspectRouteLogWriters({ ...input, writerPids: [] });
    await expect(
      reconcileOwnedLogAction({ ...request, inspect: wrongInspector }),
    ).rejects.toThrow('writer-not-open');
    expect(await readOwnedLogState(stateFile)).toEqual(state);
    const accepted = await reconcileOwnedLogAction({ ...request, inspect });
    expect(accepted.pending).toBeNull();
    expect(accepted.generations).toHaveLength(2);
    expect(accepted.generations[0]?.sealed).toBe(true);
    expect(accepted.generations[0]?.inode).toBe(old.ino);
    expect(accepted.generations[1]?.inode).toBe(current.ino);
    expect(await readFile(destination, 'utf8')).toBe('original runtime record\n');
    expect(await readFile(file, 'utf8')).toBe('new runtime record\n');
    await expect(reconcileOwnedLogAction({ ...request, inspect })).rejects.toThrow(
      'no pending generation action',
    );
  } finally {
    if (retiredOpen) await retired.close();
    await active?.close();
    await scratch.release();
  }
});
