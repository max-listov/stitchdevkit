import { expect } from 'bun:test';
import { closeSync, constants, openSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
} from '../../../../test/fixtures/run-process.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { NodeUpdateResultSchema } from '../src/node/update/contract.ts';
import { configured } from './fixtures/node-update-node.ts';

/** A named pipe and the Linux node layout the CLI reads through `DEVKIT_NODE_ROOT`. */
const fifoTest = testRequiring(missingFrom(needs.linux(), needs.command('mkfifo')));

/** A writer end of `fifo` once a reader has opened it, or null while nobody reads it. */
function writerOnceRead(fifo: string): number | null {
  try {
    return openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENXIO') return null;
    throw error;
  }
}

/**
 * The incident shape at the real entry point: a step that does not take the signal (a read of a
 * file that never answers) keeps a pending operation, and with it the event loop, alive. SIGTERM
 * abandons the operation after its grace and the CLI answers; only its explicit exit ends a
 * process whose loop still holds that read.
 */
fifoTest(
  'devkit update exits after SIGTERM abandons a step whose read never answers',
  async () => {
    const node = await configured();
    const profile = path.join(node.targetRoot, 'etc/stitchdevkit/apps-profile.json');
    await rm(profile);
    const made = await runProcess(['mkfifo', '-m', '600', profile], node.root);
    expect(made.exitCode).toBe(0);
    const child = spawnUnderTest(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../src/devkit-cli.ts'),
        'update',
        '--check',
        '--json',
      ],
      {
        env: { ...Bun.env, DEVKIT_NODE_ROOT: node.targetRoot },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 20_000,
      },
    );
    const output = collectProcess(child);
    /* The updater opened the profile and waits on it: a writer that never writes keeps it waiting. */
    const writer = await untilRead(
      () => writerOnceRead(profile),
      (fd) => fd !== null,
      10_000,
      'the updater opened the host profile for reading',
    );
    try {
      child.kill('SIGTERM');
      const { exitCode, stdout } = await output;
      expect(exitCode).toBe(130);
      expect(NodeUpdateResultSchema.parse(JSON.parse(stdout.trim()))).toMatchObject({
        status: 'cancelled',
        mode: 'check',
        stage: 'preflight',
      });
    } finally {
      if (writer !== null) closeSync(writer);
    }
  },
  25_000,
);
