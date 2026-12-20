import { expect, test } from 'bun:test';
import { lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';

const tempRoot = temporaryRoots();

test('losing a required socket terminates the resident nonzero so its supervisor can recover', async () => {
  const root = await tempRoot('resident-lost-');
  const socketPath = path.join(root, 'read.sock');
  const modulePath = path.resolve(
    import.meta.dir,
    '../src/node/resident/node-read-run.ts',
  );
  const code = `import { runResidentNodeReadService } from ${JSON.stringify(modulePath)};
const fail = async () => { throw new Error('unused fixture read'); };
process.exitCode = await runResidentNodeReadService({ socketPath: ${JSON.stringify(socketPath)}, handlers: { snapshot: fail, targets: fail, failures: fail, observations: fail, plane: fail, ports: fail, routes: fail, databases: fail, publications: fail, receipt: fail, log: fail } });`;
  const child = spawnUnderTest([process.execPath, '-e', code], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 8_000,
  });
  const stdout = streamText(child.stdout);
  const stderr = streamText(child.stderr);
  try {
    await until(
      () =>
        lstat(`${socketPath}.http`).then(
          (info) => info.isSocket(),
          () => false,
        ),
      5_000,
      'the resident listened on its http socket',
    );
    await unlink(`${socketPath}.http`);
    expect(await child.exited).toBe(1);
    const out = await stdout;
    expect(out).toContain('resident-required-socket-lost');
    expect(out).toContain('"event":"stop-failed"');
    expect(out).toContain('"exitCode":1');
    expect(out).not.toContain('"event":"stopped"');
    expect(await stderr).toBe('');
  } finally {
    await stopProcessGroup(child);
    await child.exited;
  }
}, 10_000);
