import { expect, test } from 'bun:test';
import { rename, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { capturePm2StopLog } from '../src/adapters/pm2-stop-log.ts';

const tempRoot = temporaryRoots();
async function journal() {
  const root = await tempRoot('stop-journal-');
  const file = path.join(root, 'pm2.log');
  await writeFile(file, 'old App [worker:2] exited with code [0] via signal [SIGINT]\n');
  return { file, handle: await capturePm2StopLog(file) };
}

test('only a new exact process exit counts; code zero preserves SIGKILL', async () => {
  const { file, handle } = await journal();
  try {
    await writeFile(
      file,
      'App [worker:3] exited with code [0] via signal [SIGINT]\nApp [worker:2] exited with code [0] via signal [SIGKILL]\n',
      { flag: 'a' },
    );
    expect(await handle.readExit('worker', 2)).toEqual({ code: 0, signal: 'SIGKILL' });
  } finally {
    await handle.close();
  }
});

test('missing or ambiguous exit evidence is a refusal', async () => {
  const { file, handle } = await journal();
  try {
    await expect(handle.readExit('worker', 2)).rejects.toThrow('evidence-unavailable');
    await writeFile(
      file,
      'App [worker:2] exited with code [0] via signal [SIGINT]\nApp [worker:2] exited with code [0] via signal [SIGINT]\n',
      { flag: 'a' },
    );
    await expect(handle.readExit('worker', 2)).rejects.toThrow('evidence-unavailable');
  } finally {
    await handle.close();
  }
});

test('rotation and oversized append refuse instead of treating a partial journal as complete', async () => {
  const { file, handle } = await journal();
  try {
    await rename(file, `${file}.old`);
    await writeFile(file, 'App [worker:2] exited with code [0] via signal [SIGINT]\n');
    await expect(handle.readExit('worker', 2)).rejects.toThrow('journal changed');
  } finally {
    await handle.close();
  }
  const next = await journal();
  try {
    await truncate(next.file, 5 * 1024 * 1024);
    await expect(next.handle.readExit('worker', 2)).rejects.toThrow('exceeded its bound');
  } finally {
    await next.handle.close();
  }
});
