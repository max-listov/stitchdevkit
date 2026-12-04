import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { gitQuery } from '../quality/src/git-query.ts';
import { isolatedGitEnvironment } from '../src/git-environment.ts';

const tempRoot = temporaryRoots();

describe('isolatedGitEnvironment', () => {
  test('keeps only allowlisted keys plus GIT_OPTIONAL_LOCKS and GIT_TERMINAL_PROMPT', () => {
    const result = isolatedGitEnvironment({
      PATH: '/custom/bin:/usr/bin',
      HOME: '/tmp/test-home',
      TMPDIR: '/tmp/test-tmp',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      LC_CTYPE: 'UTF-8',
      SYSTEMROOT: 'C:\\Windows',
      XDG_CONFIG_HOME: '/tmp/test-xdg',
      GIT_DIR: '/wrong/.git',
      GIT_WORK_TREE: '/wrong',
      GIT_INDEX_FILE: '/wrong/index',
      GIT_OBJECT_DIRECTORY: '/wrong/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/wrong/alt',
      GIT_COMMON_DIR: '/wrong/common',
      GIT_NAMESPACE: 'bad',
      GIT_SUPER_PREFIX: 'sub/',
      GIT_CONFIG_PARAMETERS: "'core.bare=true'",
      BUN_INSPECT: '1',
      BUN_INSPECT_CONNECT_TO: 'ws://127.0.0.1:9999',
      SECRET_API_TOKEN: 'must-not-leak',
    });

    expect(result).toEqual({
      declared: {
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        PATH: '/custom/bin:/usr/bin',
        HOME: '/tmp/test-home',
        TMPDIR: '/tmp/test-tmp',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        LC_CTYPE: 'UTF-8',
        SYSTEMROOT: 'C:\\Windows',
        XDG_CONFIG_HOME: '/tmp/test-xdg',
      },
    });
  });

  test('falls back to a safe default PATH when PATH is absent or empty and drops empty values', () => {
    expect(isolatedGitEnvironment({})).toEqual({
      declared: {
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        PATH: '/usr/local/bin:/usr/bin:/bin',
      },
    });

    expect(
      isolatedGitEnvironment({
        PATH: '',
        HOME: '',
        TMPDIR: undefined,
        XDG_CONFIG_HOME: '/tmp/xdg',
      }),
    ).toEqual({
      declared: {
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        PATH: '/usr/local/bin:/usr/bin:/bin',
        XDG_CONFIG_HOME: '/tmp/xdg',
      },
    });
  });

  test('defaults to the current process environment and keeps gitQuery anchored on its root', async () => {
    const ambient = isolatedGitEnvironment();
    expect(ambient.declared.GIT_OPTIONAL_LOCKS).toBe('0');
    expect(ambient.declared.GIT_TERMINAL_PROMPT).toBe('0');
    expect(ambient.declared.PATH).toBeTruthy();

    const repo = await tempRoot('git-env-query-');
    await requireProcess(['git', 'init', '-q'], repo);
    await writeFile(path.join(repo, 'tracked.txt'), 'hello\n');
    await requireProcess(['git', 'add', 'tracked.txt'], repo);

    const listed = await gitQuery(repo, ['ls-files', '--cached'], 64 * 1024);
    expect(listed).not.toBeNull();
    expect(new TextDecoder('utf-8').decode(listed ?? new Uint8Array()).trim()).toBe(
      'tracked.txt',
    );
  });
});
