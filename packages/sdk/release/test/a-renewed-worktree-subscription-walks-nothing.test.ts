import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createWorktreeObservationService } from '../src/node/worktree/observation-service.ts';
import { createWorktreeGit, type WorktreeCommand } from '../src/node/worktree/read.ts';
import { createSharedWorktreeWatches } from '../src/node/worktree/shared-watch.ts';
import { watchWorktree } from '../src/node/worktree/watch.ts';

const tempRoot = temporaryRoots();

async function repository() {
  const root = await tempRoot('worktree-renewal-');
  const git = createWorktreeGit(root);
  await git(['init', '-b', 'main']);
  await writeFile(path.join(root, '.gitignore'), 'dependencies/\n');
  await mkdir(path.join(root, 'dependencies/deep'), { recursive: true });
  for (const name of ['p1', 'p2', 'p3', 'p4', 'p5'])
    await mkdir(path.join(root, name, 'sub'), { recursive: true });
  return root;
}

/** The git a watch runs, counted by subcommand. */
function countingGit(calls: string[]) {
  return (root: string, signal?: AbortSignal): WorktreeCommand => {
    const git = createWorktreeGit(root, signal);
    return (args, stdin) => {
      calls.push(args[0] ?? '');
      return git(args, stdin);
    };
  };
}

async function firstFrame(
  service: ReturnType<typeof createWorktreeObservationService>,
  root: string,
) {
  const controller = new AbortController();
  const frames = await service.observe({
    caller: 'panel',
    root,
    signal: controller.signal,
  });
  const iterator = frames[Symbol.asyncIterator]();
  const opened = await iterator.next();
  return { opened, iterator, controller };
}

test('a renewed subscription reuses the watch its predecessor left and still hears changes', async () => {
  const root = await repository();
  const calls: string[] = [];
  const watches = createSharedWorktreeWatches({
    git: countingGit(calls),
    lingerMs: 60_000,
  });
  const service = createWorktreeObservationService({
    declaredRoots: async () => [root],
    git: countingGit(calls),
    settleMs: 1,
    watches,
  });
  const first = await firstFrame(service, root);
  expect(first.opened.value?.reason).toBe('opened');
  first.controller.abort();
  await first.iterator.return?.(undefined);
  expect(service.open()).toEqual({});
  expect(service.watched()).toBe(1);

  const renewed = await firstFrame(service, root);
  try {
    expect(renewed.opened.value?.reason).toBe('opened');
    expect(calls.filter((call) => call === 'ls-files')).toHaveLength(1);
    const next = renewed.iterator.next();
    await writeFile(path.join(root, 'p1', 'sub', 'source.ts'), 'export {};');
    expect((await next).value?.changedPaths).toContain(
      path.join('p1', 'sub', 'source.ts'),
    );
  } finally {
    renewed.controller.abort();
    await renewed.iterator.return?.(undefined);
    watches.close();
  }
  expect(service.watched()).toBe(0);
});

test('a watch nobody renews is closed after its linger, and the next subscription walks again', async () => {
  const root = await repository();
  const calls: string[] = [];
  const service = createWorktreeObservationService({
    declaredRoots: async () => [root],
    git: countingGit(calls),
    settleMs: 1,
    watchLingerMs: 20,
  });
  const first = await firstFrame(service, root);
  first.controller.abort();
  await first.iterator.return?.(undefined);
  await until(() => service.watched() === 0);

  const later = await firstFrame(service, root);
  try {
    expect(service.watched()).toBe(1);
    expect(calls.filter((call) => call === 'ls-files')).toHaveLength(2);
  } finally {
    later.controller.abort();
    await later.iterator.return?.(undefined);
  }
});

test('a walk asks git for ignores once per level of the tree, not once per directory', async () => {
  const root = await repository();
  const calls: string[] = [];
  const controller = new AbortController();
  const watch = await watchWorktree({
    root,
    git: countingGit(calls)(root, controller.signal),
    signal: controller.signal,
    event: () => undefined,
    failed: () => undefined,
  });
  try {
    // The root's children, then p1..p5's children; the subs have none and the ignored tree is not entered.
    expect(calls.filter((call) => call === 'check-ignore')).toHaveLength(2);
  } finally {
    watch.close();
    controller.abort();
  }
});

test('a failing shared watch reaches every subscriber and the next one starts afresh', async () => {
  let started = 0;
  let fail: (error: unknown) => void = () => undefined;
  const watches = createSharedWorktreeWatches({
    git: () => async () => ({ code: 0, stdout: '' }),
    lingerMs: 60_000,
    watch: async (input) => {
      started += 1;
      fail = input.failed;
      return { close: () => undefined };
    },
  });
  const heard: string[] = [];
  const subscriber = (name: string) =>
    watches.acquire({
      root: '/tree',
      event: () => undefined,
      failed: () => heard.push(name),
    });
  await subscriber('a');
  await subscriber('b');
  expect(started).toBe(1);
  fail(new Error('gone'));
  expect(heard.sort()).toEqual(['a', 'b']);
  expect(watches.open()).toBe(0);
  const fresh = await subscriber('c');
  expect(started).toBe(2);
  fresh.close();
});
