import { expect, test } from 'bun:test';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { boundedGh, GH_TIMEOUT_MS } from '../src/transports/github-client.ts';

test('GitHub metadata refuses a 2 MiB response and success leaves no deadline timer', async () => {
  const oversized = await boundedGh({
    gh: process.execPath,
    args: ['-e', 'console.log("x".repeat(2 * 1024 * 1024))'],
    cwd: '/',
  });
  expect(oversized.exitCode).toBe(-1);
  expect(oversized.stdout).toBe('');
  expect(oversized.stderr).toContain('budget exceeded');
  expect(oversized.stderr).not.toContain('timeout');
  const source = `import {boundedGh} from ${JSON.stringify(new URL('../src/transports/github-client.ts', import.meta.url).pathname)}; const result=await boundedGh({gh:process.execPath,args:['-e','console.log("ok")'],cwd:'/'}); if(result.exitCode!==0||result.stdout!=='ok')throw new Error('wrong result');`;
  const started = performance.now();
  expect(
    (await runProcess([process.execPath, '-e', source], process.cwd())).exitCode,
  ).toBe(0);
  /* A timer left behind would hold the process until the deadline itself, whatever the load of the node. */
  expect(performance.now() - started).toBeLessThan(GH_TIMEOUT_MS);
});

test('a jobs request is allowed more than three seconds, and a call past its deadline is refused', async () => {
  /* The default is the contract: a normal jobs request can take longer than three seconds. */
  expect(GH_TIMEOUT_MS).toBe(15_000);
  const slow = await boundedGh({
    gh: process.execPath,
    args: ['-e', 'setTimeout(() => console.log("jobs"), 300)'],
    cwd: '/',
    timeoutMs: 5_000,
  });
  expect(slow.exitCode, slow.stderr).toBe(0);
  expect(slow.stdout).toBe('jobs');
  const timed = await boundedGh({
    gh: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: '/',
    timeoutMs: 500,
  });
  expect(timed.exitCode).toBe(-1);
  expect(timed.stdout).toBe('');
  expect(timed.stderr).toBe('gh command timeout exceeded (500 ms)');
});
