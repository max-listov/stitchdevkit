import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CommandStartError } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  boundedEngineCommandPath,
  commandEnvironment,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { createReleaseFixture } from './project-fixture.ts';

const originalPath = Bun.env.PATH;

afterEach(async () => {
  if (originalPath === undefined) delete Bun.env.PATH;
  else Bun.env.PATH = originalPath;
});
const tempRoot = temporaryRoots();

describe('bounded engine command environment', () => {
  test('resolves system Git without inheriting an ambient executable directory', async () => {
    const ambientBin = await tempRoot('devkit-command-path-');
    const ambientOnly = path.join(ambientBin, 'ambient-only-tool');
    await writeFile(ambientOnly, '#!/bin/sh\necho leaked\n');
    await chmod(ambientOnly, 0o755);
    Bun.env.PATH = ambientBin;

    const git = await runStageCommand({
      command: 'git',
      args: ['--version'],
      cwd: process.cwd(),
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
    expect(git.stdout).toStartWith('git version ');
    expect(
      await runStageCommand({
        command: 'ambient-only-tool',
        args: [],
        cwd: process.cwd(),
        env: { PATH: ambientBin },
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      }),
    ).toMatchObject({ stdout: 'leaked' });
    await expect(
      runStageCommand({
        command: 'ambient-only-tool',
        args: [],
        cwd: process.cwd(),
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      }),
    ).rejects.toBeInstanceOf(CommandStartError);
  });

  test('syncs an exact release through system Git under a poisoned runner PATH', async () => {
    const fixture = await createReleaseFixture();
    Bun.env.PATH = '/caller-path-without-git';

    await syncSource(fixture.options);

    const fetched = await runStageCommand({
      command: '/usr/bin/git',
      args: ['cat-file', '-e', `${fixture.sha}^{commit}`],
      cwd: fixture.repositoryRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
    expect(fetched.exitCode).toBe(0);
  });

  test('preserves explicit release identity but refuses an explicit PATH override', async () => {
    const declared = commandEnvironment({
      pathPolicy: 'bounded-system',
      env: {
        DEVKIT_RELEASE_SHA: 'a'.repeat(40),
        PATH: '/caller-selected/bin',
      },
    });
    expect(declared.DEVKIT_RELEASE_SHA).toBe('a'.repeat(40));
    expect(declared.PATH).toBe(boundedEngineCommandPath());
    expect(declared.PATH).not.toContain('/caller-selected/bin');
    expect(declared.PATH?.split(path.delimiter)).toContain(
      path.dirname(process.execPath),
    );
    expect(declared.PATH?.split(path.delimiter)).toContain('/usr/bin');
  });

  test('strips inherited Bun inspector variables on ambient and bounded-system paths while preserving explicit env overrides', () => {
    const ambient = {
      PATH: '/usr/bin',
      KEEP_ME: 'kept',
      BUN_INSPECT: '1',
      BUN_INSPECT_CONNECT_TO: 'unix:///tmp/stale.sock',
      BUN_INSPECT_NOTIFY: 'unix:///tmp/notify.sock',
      BUN_INSPECT_PRELOAD: '/tmp/preload.ts',
    };
    for (const record of [
      commandEnvironment({}, ambient),
      commandEnvironment({ env: { EXTRA: '1' } }, ambient),
      commandEnvironment({ pathPolicy: 'bounded-system' }, ambient),
    ]) {
      expect(record.KEEP_ME).toBe('kept');
      expect(record.BUN_INSPECT).toBeUndefined();
      expect(record.BUN_INSPECT_CONNECT_TO).toBeUndefined();
      expect(record.BUN_INSPECT_NOTIFY).toBeUndefined();
      expect(record.BUN_INSPECT_PRELOAD).toBeUndefined();
    }

    const explicit = commandEnvironment(
      { env: { BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9229/debug' } },
      ambient,
    );
    expect(explicit.BUN_INSPECT_CONNECT_TO).toBe('ws://127.0.0.1:9229/debug');
    expect(explicit.BUN_INSPECT).toBeUndefined();

    const captured = commandEnvironment(
      { envPolicy: 'captured', env: { BUN_INSPECT: '1', ONLY: 'here' } },
      ambient,
    );
    expect(captured).toEqual({ BUN_INSPECT: '1', ONLY: 'here' });

    const declaredOnly = commandEnvironment(
      { envPolicy: 'declared-only', env: { ONLY: 'here' } },
      ambient,
    );
    expect(declaredOnly).toEqual({
      ONLY: 'here',
      PATH: boundedEngineCommandPath(),
    });
  });

  test('names a genuinely unavailable executable as a typed start failure', async () => {
    await expect(
      runStageCommand({
        command: 'devkit-tool-that-does-not-exist',
        args: [],
        cwd: process.cwd(),
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      }),
    ).rejects.toThrow(
      'Command executable is unavailable: devkit-tool-that-does-not-exist',
    );
  });
});
