import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createWorktreeObservationService } from '../src/node/worktree/observation-service.ts';
import { observeWorktree } from '../src/node/worktree/observer.ts';
import { createWorktreeGit } from '../src/node/worktree/read.ts';
import { watchWorktree } from '../src/node/worktree/watch.ts';

const tempRoot = temporaryRoots();
async function repository() {
  const root = await tempRoot('worktree-watch-failure-');
  const git = createWorktreeGit(root);
  await git(['init', '-b', 'main']);
  await writeFile(path.join(root, '.gitignore'), 'dependencies/\n');
  await mkdir(path.join(root, 'dependencies/deep'), { recursive: true });
  await writeFile(path.join(root, 'dependencies/deep/output'), 'initial');
  return { root, git };
}

test('ignored dependency churn does not wake a worktree observer', async () => {
  const { root, git } = await repository();
  const observer = observeWorktree({ root, git, settleMs: 1 });
  const iterator = observer.frames[Symbol.asyncIterator]();
  try {
    expect((await iterator.next()).value?.reason).toBe('opened');
    const next = iterator.next();
    await writeFile(path.join(root, 'dependencies/deep/output'), 'changed');
    expect(
      // sleeps: a quiet window: a change in an ignored directory must produce no frame.
      await Promise.race([next.then(() => 'frame'), Bun.sleep(150).then(() => 'quiet')]),
    ).toBe('quiet');
    await writeFile(path.join(root, 'source.ts'), 'export {};');
    expect((await next).value?.changedPaths).toContain('source.ts');
  } finally {
    observer.close();
    await iterator.return?.();
  }
});

test('concurrent admissions cannot exceed the caller subscription bound', async () => {
  const { root, git } = await repository();
  let created = 0;
  let closed = 0;
  const controllers = Array.from({ length: 12 }, () => new AbortController());
  const service = createWorktreeObservationService({
    declaredRoots: async () => [root],
    git: () => git,
    observe: () => {
      created += 1;
      return {
        frames: (async function* () {})(),
        close: () => {
          closed += 1;
        },
      };
    },
  });
  try {
    const results = await Promise.allSettled(
      controllers.map((controller) =>
        service.observe({ caller: 'reader', root, signal: controller.signal }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(8);
    expect(created).toBe(8);
    expect(service.open()).toEqual({ reader: 8 });
  } finally {
    for (const controller of controllers) controller.abort();
  }
  expect(service.open()).toEqual({});
  expect(closed).toBe(8);
});

test('aborting an unconsumed subscription releases its admission and watcher', async () => {
  const { root, git } = await repository();
  let closed = 0;
  const service = createWorktreeObservationService({
    declaredRoots: async () => [root],
    git: () => git,
    observe: () => ({
      frames: (async function* () {})(),
      close: () => {
        closed += 1;
      },
    }),
  });
  const controller = new AbortController();
  await service.observe({ caller: 'reader', root, signal: controller.signal });
  controller.abort();
  expect(service.open()).toEqual({});
  expect(closed).toBe(1);
});

test('partial ENOSPC closes acquired watchers, does not retry, and a new open can recover', async () => {
  const { root, git } = await repository();
  let created = 0;
  let closed = 0;
  const options = {
    root,
    git,
    signal: new AbortController().signal,
    event: () => {},
    failed: () => {},
  };
  await expect(
    watchWorktree({
      ...options,
      watchDirectory: () => {
        created += 1;
        if (created === 2)
          throw Object.assign(new Error('test inotify exhaustion'), { code: 'ENOSPC' });
        return {
          close: () => {
            closed += 1;
          },
        };
      },
    }),
  ).rejects.toMatchObject({
    code: 'WORKTREE_WATCH_UNAVAILABLE',
    details: { reason: 'ENOSPC' },
  });
  expect(closed).toBe(1);
  // sleeps: a quiet window: after the watch failed, no second watch may be created.
  await Bun.sleep(180);
  expect(created).toBe(2);
  const recovery = await watchWorktree({
    ...options,
    watchDirectory: () => {
      created += 1;
      return {
        close: () => {
          closed += 1;
        },
      };
    },
  });
  recovery.close();
  expect(created - 1).toBe(closed);
});

test('directory budget refuses a partial observation and returns every handle', async () => {
  const { root, git } = await repository();
  await mkdir(path.join(root, 'source/nested'), { recursive: true });
  let held = 0;
  await expect(
    watchWorktree({
      root,
      git,
      maxDirectories: 2,
      signal: new AbortController().signal,
      event: () => {},
      failed: () => {},
      watchDirectory: () => {
        held += 1;
        return {
          close: () => {
            held -= 1;
          },
        };
      },
    }),
  ).rejects.toMatchObject({ code: 'WORKTREE_WATCH_LIMIT' });
  expect(held).toBe(0);
});

test('tracked files and explicit witnesses keep ignored parent directories observable', async () => {
  const { root, git } = await repository();
  await git(['add', '-f', 'dependencies/deep/output']);
  let watched: string[] = [];
  const options = {
    root,
    git,
    signal: new AbortController().signal,
    event: () => {},
    failed: () => {},
    watchDirectory: (directory: string) => {
      watched.push(path.relative(root, directory));
      return { close() {} };
    },
  };
  const tracked = await watchWorktree(options);
  expect(watched).toContain('dependencies/deep');
  tracked.close();
  await git(['rm', '--cached', '-f', 'dependencies/deep/output']);
  watched = [];
  const explicit = await watchWorktree({ ...options, witnesses: ['dependencies/deep'] });
  expect(watched).toContain('dependencies/deep');
  explicit.close();
  watched = [];
  const pruned = await watchWorktree(options);
  expect(watched.sort()).toEqual(['', '.git']);
  const idle = watched.length;
  // sleeps: a quiet window: an idle tree must not install further watches.
  await Bun.sleep(180);
  expect(watched).toHaveLength(idle);
  pruned.close();
});

test('asynchronous watcher error terminates the frame iterator and releases admission', async () => {
  const { root, git } = await repository();
  let fail: ((error: unknown) => void) | undefined;
  let closed = 0;
  const service = createWorktreeObservationService({
    declaredRoots: async () => [root],
    git: () => git,
    observe: (options) =>
      observeWorktree({
        ...options,
        watchFactory: (_root, _event, failed) => {
          fail = failed;
          return {
            close: () => {
              closed += 1;
            },
          };
        },
      }),
  });
  const frames = await service.observe({
    caller: 'reader',
    root,
    signal: new AbortController().signal,
  });
  const iterator = frames[Symbol.asyncIterator]();
  await iterator.next();
  const next = iterator.next();
  fail?.(Object.assign(new Error('injected watcher error'), { code: 'ENOSPC' }));
  await expect(next).rejects.toMatchObject({ code: 'WORKTREE_WATCH_UNAVAILABLE' });
  expect(closed).toBe(1);
  expect(service.open()).toEqual({});
});

test('new nested directories become observable without polling', async () => {
  const { root, git } = await repository();
  const observer = observeWorktree({ root, git, settleMs: 1 });
  const iterator = observer.frames[Symbol.asyncIterator]();
  try {
    await iterator.next();
    const next = iterator.next();
    await mkdir(path.join(root, 'new/deep'), { recursive: true });
    await writeFile(path.join(root, 'new/deep/file'), 'first');
    await next;
    // One bounded event-driven rescan installs the child watches.
    // sleeps: lets the bounded rescan install the child watches of the new directory.
    await Bun.sleep(250);
    const changed = iterator.next();
    await writeFile(path.join(root, 'new/deep/file'), 'second');
    expect((await changed).value?.changedPaths).toContain('new/deep/file');
  } finally {
    observer.close();
    await iterator.return?.();
  }
});
