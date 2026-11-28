import { mock } from 'bun:test';
import native from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { probeProcessOwner } from 'stitchkit/process';
import {
  requireProcess,
  requireProcessSync,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DEAD_PID, writeRunScratchOwner } from './run-scratch-owner.ts';

const temp = temporaryRoots({ outsideRunner: 'caller-owns' });
const base = await temp('scratch-sweep-race-');
const directory = path.join(base, 'lane-dead');
const payload = path.join(directory, 'payload');
const kept = path.join(directory, 'kept');
const scenario = Bun.argv[2];
const readdirSync = native.readdirSync;
let changed = false;
const complaints: { message: string; cause: unknown; file: unknown }[] = [];
const originalError = console.error;
try {
  await mkdir(directory);
  await writeFile(payload, 'nonempty');
  await writeFile(kept, 'still there');
  await writeRunScratchOwner(directory, { pid: DEAD_PID, prefix: 'lane' });
  mock.module('node:fs', () => ({
    ...native,
    readdirSync: (...args: Parameters<typeof native.readdirSync>) => {
      const entries = readdirSync(...args);
      if (args[0] === directory && !changed && scenario !== 'root-before') {
        changed = true;
        if (scenario === 'nested') {
          /* Another process removes part of the tree and stops: the root and `kept` remain. */
          requireProcessSync(
            [
              process.execPath,
              '-e',
              "require('node:fs').unlinkSync(process.argv.at(-1))",
              payload,
            ],
            base,
          );
        } else native.rmSync(directory, { recursive: true });
      }
      return entries;
    },
  }));
  // biome-ignore lint/plugin: The isolated fixture installs the filesystem race before loading the sweep.
  const { sweepRunScratch } = await import('../../src/run-scratch-sweep.ts');
  console.error = (message: unknown, error: unknown) => {
    const cause = error instanceof Error ? error.cause : null;
    complaints.push({
      message: String(message),
      cause: cause instanceof Error && 'code' in cause ? cause.code : null,
      file: cause instanceof Error && 'path' in cause ? cause.path : null,
    });
  };
  const swept = await sweepRunScratch({
    prefix: 'lane',
    base,
    probe: async (pid, instance) => {
      if (scenario === 'root-before') {
        await requireProcess(
          [
            process.execPath,
            '-e',
            "require('node:fs').rmSync(process.argv.at(-1), { recursive: true })",
            directory,
          ],
          base,
        );
        changed = true;
      }
      return probeProcessOwner(pid, instance);
    },
  });
  const remaining = native.existsSync(directory)
    ? native.readdirSync(directory).sort()
    : null;
  console.log(JSON.stringify({ swept, complaints, changed, directory, remaining }));
} finally {
  console.error = originalError;
  await temp.removeAll();
}
