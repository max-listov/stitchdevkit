import { expect } from 'bun:test';
import { mkdir, readFile, readlink, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { NodeUpdateCancelled } from '../src/node/update/cancellation.ts';
import { NodeUpdateResultSchema } from '../src/node/update/contract.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

nodeUpdateTest(
  'manual and scheduler admission have only one installation winner',
  async () => {
    const node = await configured();
    let installations = 0;
    const input = {
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: verified,
      apply: async ({ version }: { version: string }) => {
        installations += 1;
        // sleeps: a slow installation, so a second update meets the lock of the first.
        await Bun.sleep(30);
        await mkdir(path.join(node.libraryRoot, version));
        await rm(path.join(node.libraryRoot, 'current'));
        await symlink(
          path.join(node.libraryRoot, version),
          path.join(node.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'fixture install' };
      },
    } satisfies Parameters<typeof runNodeUpdate>[0];
    const outcomes = await Promise.all([
      runNodeUpdate(input),
      runNodeUpdate({ ...input, sourcePolicy: 'bound-store' }),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
      'current',
      'updated',
    ]);
    expect(installations).toBe(1);
  },
);

nodeUpdateTest(
  'typed pre-switch installer cancellation records a terminal cancellation',
  async () => {
    const node = await configured();
    const previous = await readlink(path.join(node.libraryRoot, 'current'));
    const result = await runNodeUpdate({
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: verified,
      apply: async ({ onStage }) => {
        onStage?.('install', 'started');
        throw new NodeUpdateCancelled();
      },
    });
    expect(result.status).toBe('cancelled');
    expect(await readlink(path.join(node.libraryRoot, 'current'))).toBe(previous);
    const receipt = NodeUpdateResultSchema.parse(
      JSON.parse(await readFile(path.join(node.stateRoot, 'node-update.json'), 'utf8')),
    );
    expect(receipt.status).toBe('cancelled');
  },
);
