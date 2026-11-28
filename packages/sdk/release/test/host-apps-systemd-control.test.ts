import { expect, spyOn, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runStageCommand, STAGE_OUTPUT_MAX_BYTES } from '../src/engine/command.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';

const tempRoot = temporaryRoots();

test('systemd control captures noisy native children without contaminating the operator protocol', async () => {
  const root = await tempRoot('apps-systemd-control-');
  const script = path.join(root, 'manager.ts');
  await writeFile(
    script,
    'console.log("manager output"); console.error("manager diagnostic");',
  );
  const calls: Array<{ args: string[]; timeoutMs?: number; signal?: AbortSignal }> = [];
  const driver = createDefaultHostAppsDriver({
    capture: async (input) => {
      calls.push(input);
      return runStageCommand({
        ...input,
        command: process.execPath,
        args: [script],
      });
    },
  });
  const output: string[] = [];
  const write = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  const signal = new AbortController().signal;
  try {
    await driver.restart('fixture.service', { timeoutMs: 2_000, signal });
    await driver.start('fixture.service');
  } finally {
    write.mockRestore();
  }
  expect(output).toEqual([]);
  expect(calls).toMatchObject([
    { args: ['restart', 'fixture.service'], timeoutMs: 2_000, signal },
    { args: ['start', 'fixture.service'], timeoutMs: 300_000 },
  ]);
});

test('systemd control reports safe failures with the captured manager cause preserved', async () => {
  const cause = { exitCode: 7, stdout: 'manager details', stderr: 'manager failure' };
  const driver = createDefaultHostAppsDriver({ capture: async () => cause });
  for (const operation of [
    () => driver.start('fixture.service'),
    () => driver.restart('fixture.service'),
  ]) {
    const error = await operation().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Control failure absent');
    expect(error.message).toMatch(/^systemd (start|restart) failed$/);
    expect(error.cause).toBe(cause);
  }
});

test('systemd boot proof rejects a FIFO fragment without blocking the native reader', async () => {
  const root = await tempRoot('apps-systemd-fragment-');
  const fifo = path.join(root, 'fragment.service');
  expect(
    (
      await runStageCommand({
        command: '/usr/bin/mkfifo',
        args: [fifo],
        cwd: root,
        timeoutMs: 2_000,
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      })
    ).exitCode,
  ).toBe(0);
  const script = path.join(root, 'proof.ts');
  const source = path.resolve(import.meta.dir, '../src/host-apps/systemd-driver.ts');
  const proof = {
    unit: 'fixture.service',
    unitFragmentSha256: 'a'.repeat(64),
    executable: '/bin/true',
    cwd: '/',
    environmentFile: '/owned/environment',
    memoryLimitBytes: 1024,
    cpuPercent: 100,
    stopTimeoutMs: 1000,
  };
  await writeFile(
    script,
    `import { createDefaultHostAppsDriver } from ${JSON.stringify(source)};\nconst driver = createDefaultHostAppsDriver({ capture: async () => ({ exitCode: 0, stdout: ${JSON.stringify(`FragmentPath=${fifo}\n`)}, stderr: '' }) });\nconsole.log(await driver.proveBoot(${JSON.stringify(proof)}));\n`,
  );
  const result = await runStageCommand({
    command: process.execPath,
    args: [script],
    cwd: root,
    timeoutMs: 2_000,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe('false');
});
