import { expect, test } from 'bun:test';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  acknowledgeReleaseWakeup,
  readReleaseWakeupAck,
  readReleaseWakeupHead,
} from '../src/node/release/wakeup-state.ts';
import { wakeupFixture } from './release-wakeup-fixture.ts';

const tempRoot = temporaryRoots();

test('ack is bounded, durable and fail-closed for corrupt or redirected state', async () => {
  const f = await wakeupFixture(tempRoot);
  expect(await readReleaseWakeupHead(f.stateRoot)).toBeNull();
  expect(await readReleaseWakeupAck(f.stateRoot)).toBeNull();
  const value = {
    topic: 'release.fixture.lifecycle',
    revision: 'a'.repeat(64),
    sequence: 1,
  };
  await acknowledgeReleaseWakeup(f.stateRoot, value);
  expect(await readReleaseWakeupAck(f.stateRoot)).toEqual({
    schema: 'node-release-wakeup-ack/v1',
    ...value,
  });
  const file = path.join(f.stateRoot, 'wakeup-ack.json');
  await writeFile(file, '{}');
  await expect(readReleaseWakeupAck(f.stateRoot)).rejects.toThrow();
  await writeFile(file, 'a'.repeat(4097));
  await expect(readReleaseWakeupAck(f.stateRoot)).rejects.toThrow('byte bound');
  await rm(file);
  await mkdir(file);
  await expect(readReleaseWakeupAck(f.stateRoot)).rejects.toThrow('not a file');
  await rm(file, { recursive: true });
  await symlink(f.profileFile, file);
  await expect(readReleaseWakeupAck(f.stateRoot)).rejects.toThrow();
});
