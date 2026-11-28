import { writeSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { until } from '../../../../../test/fixtures/until.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../../src/engine/stage-log.ts';

const [mode, logFile] = process.argv.slice(2);
if (mode === 'large') {
  await runStageCommand({
    command: process.execPath,
    args: ['-e', "await Bun.write(Bun.stdout,'x'.repeat(2*1024*1024));"],
    cwd: '/',
    signal: new AbortController().signal,
    descendants: 'terminate-after-leader',
    output: 'operator',
  });
} else if (
  ['blocked-signal', 'blocked-bounded', 'blocked-announcement'].includes(mode ?? '') &&
  logFile
) {
  const fillPipe = async () => {
    void process.stdout;
    // A large write may refuse while a short announcement still fits.
    for (const bytes of [Buffer.alloc(65536, 120), Buffer.alloc(1, 120)]) {
      try {
        for (;;) writeSync(1, bytes);
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EAGAIN')
          throw error;
      }
    }
    await writeFileAtomic(path.join(logFile, 'pipe-full'), 'kernel-EAGAIN');
  };
  if (mode === 'blocked-announcement') await fillPipe();
  const lifetime = new AbortController();
  const reason = new Error('fixture-operator-pipe-cancel');
  const observe = setInterval(() => {
    if (Bun.file(path.join(logFile, 'cancel')).size > 0) lifetime.abort(reason);
  }, 5);
  try {
    const command = runStageCommand({
      command: process.execPath,
      args: [
        '-e',
        `await Bun.write(${JSON.stringify(path.join(logFile, 'native-started'))},String(process.pid));while(!await Bun.file(${JSON.stringify(path.join(logFile, 'transmit'))}).exists())await Bun.sleep(5);await Bun.write(Bun.stdout,'x'.repeat(2*1024*1024));`,
      ],
      cwd: '/',
      signal: lifetime.signal,
      descendants: 'terminate-after-leader',
      output: 'operator',
      ...(mode === 'blocked-bounded'
        ? { timeoutMs: 5000, maxOutputBytes: 4 * 1024 * 1024 }
        : {}),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    if (mode !== 'blocked-announcement') {
      await until(
        () => Bun.file(path.join(logFile, 'native-started')).exists(),
        5_000,
        'native control did not start',
      );
      await fillPipe();
      await writeFileAtomic(path.join(logFile, 'transmit'), 'transmit');
    }
    const error = await command;
    await writeFileAtomic(
      path.join(logFile, 'result'),
      error === reason ? 'cancelled' : String(error),
    );
  } finally {
    clearInterval(observe);
    lifetime.abort(reason);
  }
} else if (mode === 'failure') {
  try {
    await runStageCommand({
      command: process.execPath,
      args: ['-e', "console.error('native-failure');process.exit(17);"],
      cwd: '/',
      signal: new AbortController().signal,
      preserveFailureOutput: true,
      descendants: 'terminate-after-leader',
      output: 'operator',
    });
    throw new Error('expected native refusal');
  } catch (error) {
    console.error(String(error));
    process.exitCode = 17;
  }
} else if (mode === 'stage' && logFile) {
  const log = new StageLog(logFile, ['fixture-secret']);
  activateStageLog(log);
  try {
    await runStageCommand({
      command: process.execPath,
      args: ['-e', "console.log('output fixture-secret');console.error('reason');"],
      cwd: '/',
      signal: new AbortController().signal,
      descendants: 'terminate-after-leader',
      output: 'operator',
    });
    await log.flush();
  } finally {
    deactivateStageLog();
  }
} else throw new Error('fixture mode required');
