import { expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { runNativeCommand } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('a build scope settles on leader exit before a surviving member releases inherited pipes', async () => {
  const root = await tempRoot('build-command-settlement-');
  const pidFile = path.join(root, 'member');
  const counter = path.join(root, 'counter');
  const helper = `import {writeFileSync} from 'node:fs';let n=0;writeFileSync(${JSON.stringify(counter)},String(++n));await Bun.write(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>writeFileSync(${JSON.stringify(counter)},String(++n)),10);`;
  const script = `Bun.spawn([process.execPath,'-e',${JSON.stringify(helper)}],{stdout:'inherit',stderr:'inherit'});while(!(await Bun.file(${JSON.stringify(pidFile)}).exists()))await Bun.sleep(5);await Bun.sleep(30);process.exit(0);`;
  let settled = false;
  const settle = async () => {
    const pid = Number(await readFile(pidFile, 'utf8'));
    process.kill(pid, 'SIGTERM');
    settled = true;
  };
  await runNativeCommand({
    executable: process.execPath,
    args: ['-e', script],
    cwd: root,
    timeoutMs: 3000,
    descendants: 'leave',
    onLeaderSettled: settle,
    cleanupTimeoutMs: 12_000,
  });
  expect(settled).toBe(true);
  const stopped = await readFile(counter, 'utf8');
  expect(Number(stopped)).toBeGreaterThan(1);
  // sleeps: a quiet window: a settled command must leave nothing still counting.
  await Bun.sleep(80);
  expect(await readFile(counter, 'utf8')).toBe(stopped);
  await rm(pidFile);
  // Without the hook, an inherited pipe stays open until the group deadline.
  await expect(
    runNativeCommand({
      executable: process.execPath,
      args: ['-e', script],
      cwd: root,
      timeoutMs: 300,
      descendants: 'leave',
    }),
  ).rejects.toMatchObject({ code: 'COMMAND_LIMIT' });
  const cancelled = await readFile(counter, 'utf8');
  // sleeps: a quiet window: a settled command must leave nothing still counting.
  await Bun.sleep(80);
  expect(await readFile(counter, 'utf8')).toBe(cancelled);
}, 5000);
