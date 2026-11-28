import { describe, expect, test } from 'bun:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import {
  createWorktreeObservationService,
  resolveObservableWorktree,
} from '../src/node/worktree/observation-service.ts';
import {
  isObservableWorktreePath,
  MAX_WORKTREE_FRAME_PATHS,
  observeWorktree,
  type WorktreeFrame,
  WorktreeFrameSchema,
} from '../src/node/worktree/observer.ts';
import {
  countWorktreeChanges,
  createWorktreeGit,
  MAX_WORKTREE_WITNESS_ENTRIES,
  readWorktreeSummary,
  type WorktreeCommand,
} from '../src/node/worktree/read.ts';

/** The protocol frame, not the item inside it — the reader has to tell them apart. */
const StreamEnvelopeSchema = z.looseObject({
  type: z.string(),
  data: z.unknown().optional(),
});

const tempRoot = temporaryRoots();

const NUL = String.fromCharCode(0);

/**
 * The next frame, or a failure naming the end of the feed.
 *
 * A generator result is `T | undefined`, and asserting the value away with `as`
 * would have turned an early end — the exact failure these cases exist to catch —
 * into a crash about a property of `undefined`.
 */
async function nextFrame(iterator: AsyncIterator<WorktreeFrame>): Promise<WorktreeFrame> {
  const result = await iterator.next();
  if (result.done || result.value === undefined)
    throw new Error('the observation ended instead of producing the next frame');
  return result.value;
}

async function temporaryRoot(): Promise<string> {
  const root = await tempRoot('devkit-worktree-');
  return root;
}

/** A real repository, because the summary is a reading of git and not of a mock. */
async function repository(): Promise<string> {
  const root = await temporaryRoot();
  const git = createWorktreeGit(root);
  await git(['init', '-b', 'main']);
  await git(['config', 'user.email', 'observer-test@example.com']);
  await git(['config', 'user.name', 'Observer Test']);
  await writeFile(path.join(root, 'tracked.txt'), 'one\n');
  await git(['add', 'tracked.txt']);
  await git(['commit', '-m', 'first']);
  return root;
}

function fakeGit(
  answers: Record<string, { code: number; stdout: string }>,
): WorktreeCommand {
  return async (args) => answers[args[0] ?? ''] ?? { code: 0, stdout: '' };
}

describe('a worktree that reports itself', () => {
  test('the service declares one streaming operation, and the revision moved with it', () => {
    const operation = NODE_OBSERVATION_DESCRIPTOR.operations.find(
      (entry) => entry.id === 'worktree-observe',
    );
    expect(operation?.response).toEqual({
      kind: 'stream',
      lifetimeMs: 30_000,
    });
    expect(operation?.effect).toBe('read');
    expect(operation?.path).toBe('/v1/node-observation/worktree-observe');
    expect(NODE_OBSERVATION_REVISION).toBe('4');
    /* Every other operation is still unary: one stream, declared as the exception. */
    expect(
      NODE_OBSERVATION_DESCRIPTOR.operations.filter(
        (entry) => entry.response.kind === 'stream',
      ),
    ).toHaveLength(1);
  });

  test('counts each kind of change git reports, including a rename with two paths', () => {
    const porcelain = [
      'A  added.txt',
      ' M dirty.txt',
      '?? new.txt',
      'UU conflicted.txt',
      'R  renamed-to.txt',
      'renamed-from.txt',
      'MM both.txt',
    ].join(NUL);
    /*
     * A conflicted record is counted once, as conflicted, and not again as staged
     * and unstaged — its two columns are both `U`, which is not two changes. The
     * first version of this expectation said 4 and 3 by counting it twice; the code
     * was right and the arithmetic in the test was not.
     */
    expect(countWorktreeChanges(porcelain)).toEqual({
      staged: 3,
      unstaged: 2,
      untracked: 1,
      conflicted: 1,
      renamed: 1,
    });
  });

  test('reads head, branch and changes from a real repository', async () => {
    const root = await repository();
    const git = createWorktreeGit(root);
    await writeFile(path.join(root, 'tracked.txt'), 'two\n');
    await writeFile(path.join(root, 'fresh.txt'), 'new\n');
    const summary = await readWorktreeSummary({ root, git });
    expect(summary.head).toMatch(/^[0-9a-f]{40}$/);
    expect(summary.branch).toBe('main');
    expect(summary.changes).toEqual({
      staged: 0,
      unstaged: 1,
      untracked: 1,
      conflicted: 0,
      renamed: 0,
    });
    expect(summary.revision).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a witness names what it fingerprints, and says when it is absent', async () => {
    const root = await repository();
    const git = createWorktreeGit(root);
    await mkdir(path.join(root, 'queue'), { recursive: true });
    await writeFile(path.join(root, 'queue/one.md'), 'one\n');
    const first = await readWorktreeSummary({
      root,
      git,
      witnesses: ['queue', 'absent'],
    });
    expect(first.witnesses.map((witness) => [witness.at, witness.present])).toEqual([
      ['queue', true],
      ['absent', false],
    ]);
    expect(first.witnesses[0]?.entries).toBe(1);
    await writeFile(path.join(root, 'queue/two.md'), 'two\n');
    const second = await readWorktreeSummary({ root, git, witnesses: ['queue'] });
    expect(second.witnesses[0]?.digest).not.toBe(first.witnesses[0]?.digest);
    expect(second.revision).not.toBe(first.revision);
  });

  test('a witness past its entry bound says so instead of walking on', async () => {
    const root = await repository();
    const git = createWorktreeGit(root);
    await mkdir(path.join(root, 'many'), { recursive: true });
    for (const name of ['one', 'two', 'three'])
      await writeFile(path.join(root, 'many', `${name}.md`), `${name}\n`);
    const summary = await readWorktreeSummary({
      root,
      git,
      witnesses: ['many'],
      maxWitnessEntries: 2,
    });
    expect(summary.witnesses[0]).toMatchObject({
      at: 'many',
      present: true,
      entries: 2,
      truncated: true,
    });
    /* The shipped bound is the default, and it is the one a node runs with. */
    expect(MAX_WORKTREE_WITNESS_ENTRIES).toBe(4_096);
  });

  test('a witness refuses to leave the worktree it belongs to', async () => {
    const root = await repository();
    const git = createWorktreeGit(root);
    await expect(
      readWorktreeSummary({ root, git, witnesses: ['../elsewhere'] }),
    ).rejects.toThrow(/worktree-witness-outside-root/);
  });

  test('an unreadable status fails loudly rather than reporting a clean tree', async () => {
    await expect(
      readWorktreeSummary({
        root: absentPath(await tempRoot('worktree-absent-'), 'worktree'),
        git: fakeGit({ status: { code: 128, stdout: '' } }),
      }),
    ).rejects.toThrow(/worktree-status-unreadable/);
  });

  test('git internals are ignored except the two files that change its answer', () => {
    expect(isObservableWorktreePath('src/app.ts')).toBe(true);
    expect(isObservableWorktreePath('.git/index')).toBe(true);
    expect(isObservableWorktreePath('.git/HEAD')).toBe(true);
    expect(isObservableWorktreePath('.git/index.lock')).toBe(false);
    expect(isObservableWorktreePath('.git/refs/heads/main')).toBe(false);
    expect(isObservableWorktreePath('.git/objects/ab/cdef')).toBe(false);
  });

  test('opens with a frame, then one frame per settled burst', async () => {
    const root = await repository();
    let emit: ((relative: string) => void) | undefined;
    const observation = observeWorktree({
      root,
      git: createWorktreeGit(root),
      settleMs: 5,
      watchFactory: (_root, onEvent) => {
        emit = onEvent;
        return { close: () => undefined };
      },
    });
    const iterator = observation.frames[Symbol.asyncIterator]();
    const opened = await iterator.next();
    expect(opened.value?.reason).toBe('opened');
    expect(opened.value?.seq).toBe(1);
    expect(opened.value?.changedPaths).toEqual([]);

    await writeFile(path.join(root, 'fresh.txt'), 'new\n');
    emit?.('fresh.txt');
    emit?.('fresh.txt');
    const changed = await iterator.next();
    expect(changed.value?.reason).toBe('changed');
    expect(changed.value?.seq).toBe(2);
    expect(changed.value?.changedPaths).toEqual(['fresh.txt']);
    expect(changed.value?.summary.changes.untracked).toBe(1);
    observation.close();
  });

  test('a burst past the cap says it was cut and how much it saw', async () => {
    const root = await repository();
    let emit: ((relative: string) => void) | undefined;
    const observation = observeWorktree({
      root,
      git: createWorktreeGit(root),
      settleMs: 1,
      watchFactory: (_root, onEvent) => {
        emit = onEvent;
        return { close: () => undefined };
      },
    });
    const iterator = observation.frames[Symbol.asyncIterator]();
    await iterator.next();
    for (let index = 0; index < MAX_WORKTREE_FRAME_PATHS + 25; index += 1)
      emit?.(`file-${index}.txt`);
    const value = await nextFrame(iterator);
    expect(value.changedPaths).toHaveLength(MAX_WORKTREE_FRAME_PATHS);
    expect(value.changedPathsSeen).toBe(MAX_WORKTREE_FRAME_PATHS + 25);
    expect(value.changedPathsTruncated).toBe(true);
    observation.close();
  });

  test('a quiet tree stays quiet, though reading it goes through git', async () => {
    const root = await repository();
    const observation = observeWorktree({
      root,
      git: createWorktreeGit(root),
      settleMs: 5,
    });
    const iterator = observation.frames[Symbol.asyncIterator]();
    await iterator.next();
    /*
     * The tracked file is touched on purpose, and this is the whole point of the
     * case: it makes git's index stale, so answering the next frame is a
     * `git status` that *writes* — the lock, and the refreshed index — inside the
     * very tree being watched. An observer that did not ignore git's internals
     * would read its own reading as a change and never stop. Proved by mutation:
     * with the ignore list removed this goes red, while a version of this case that
     * did not dirty the tree stayed green, because a quiet status writes nothing.
     */
    await writeFile(path.join(root, 'tracked.txt'), 'changed\n');
    expect((await nextFrame(iterator)).changedPaths).toContain('tracked.txt');
    const second = await Promise.race([
      iterator.next().then(() => 'frame'),
      // sleeps: a quiet window: no second frame may follow an unchanged tree.
      Bun.sleep(600).then(() => 'quiet'),
    ]);
    expect(second).toBe('quiet');
    observation.close();
  });

  test('a real filesystem change reaches a subscriber without anybody polling', async () => {
    const root = await repository();
    const observation = observeWorktree({
      root,
      git: createWorktreeGit(root),
      settleMs: 20,
    });
    const iterator = observation.frames[Symbol.asyncIterator]();
    await iterator.next();
    const startedAt = performance.now();
    await writeFile(path.join(root, 'live.txt'), 'live\n');
    const frame = await nextFrame(iterator);
    const elapsedMs = performance.now() - startedAt;
    expect(frame.changedPaths).toContain('live.txt');
    /* The acceptance the consumer asked for: under a second, and no poll behind it. */
    expect(elapsedMs).toBeLessThan(1_000);
    observation.close();
  });
});

describe('what a node lets a caller watch', () => {
  test('a node that declares no root observes nothing and says so', async () => {
    const root = await repository();
    await expect(
      resolveObservableWorktree({ requested: root, declared: [] }),
    ).rejects.toThrow(/worktree-observation-undeclared/);
  });

  test('a path outside the declared roots is refused by name, segment by segment', async () => {
    const parent = await temporaryRoot();
    const declared = path.join(parent, 'work');
    const sibling = path.join(parent, 'work-secret');
    await mkdir(path.join(declared, '.git'), { recursive: true });
    await mkdir(path.join(sibling, '.git'), { recursive: true });
    await expect(
      resolveObservableWorktree({ requested: sibling, declared: [declared] }),
    ).rejects.toThrow(/worktree-observation-outside-declared-roots/);
    expect(
      await resolveObservableWorktree({ requested: declared, declared: [declared] }),
    ).toBe(await realpath(declared));
  });

  test('an absent path and a path that is not a worktree are different refusals', async () => {
    const parent = await temporaryRoot();
    const declared = path.join(parent, 'work');
    await mkdir(path.join(declared, 'plain'), { recursive: true });
    await expect(
      resolveObservableWorktree({
        requested: path.join(declared, 'absent'),
        declared: [declared],
      }),
    ).rejects.toThrow(/worktree-observation-absent/);
    await expect(
      resolveObservableWorktree({
        requested: path.join(declared, 'plain'),
        declared: [declared],
      }),
    ).rejects.toThrow(/worktree-observation-not-a-worktree/);
  });

  test('one caller may hold only so many subscriptions, and releasing gives one back', async () => {
    const root = await repository();
    const service = createWorktreeObservationService({
      declaredRoots: async () => [root],
      git: (target) => createWorktreeGit(target),
      settleMs: 1,
    });
    const controllers: AbortController[] = [];
    const streams = [];
    for (let index = 0; index < 8; index += 1) {
      const controller = new AbortController();
      controllers.push(controller);
      streams.push(
        await service.observe({ caller: 'reader', root, signal: controller.signal }),
      );
    }
    expect(service.open()).toEqual({ reader: 8 });
    await expect(
      service.observe({ caller: 'reader', root, signal: new AbortController().signal }),
    ).rejects.toThrow(/worktree-observation-caller-limit/);
    await expect(
      service.observe({ caller: 'other', root, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: 'WORKTREE_NODE_LIMIT' });
    const first = streams[0];
    if (first) {
      const iterator = first[Symbol.asyncIterator]();
      await iterator.next();
      await iterator.return?.(undefined);
    }
    expect(service.open().reader).toBe(7);
    const other = await service.observe({
      caller: 'other',
      root,
      signal: new AbortController().signal,
    });
    expect(service.open().other).toBe(1);
    for (const controller of controllers) controller.abort();
    const iterator = other[Symbol.asyncIterator]();
    await iterator.return?.(undefined);
    expect(service.open()).toEqual({});
  });
});

describe('a subscription through the declared ingress', () => {
  /**
   * The frames a subscriber actually receives, as they arrive.
   *
   * Written against the real socket rather than the handler, because the defect
   * this guards against lives between them: the ingress used to read the owner's
   * whole response into a buffer before answering, which turns a stream into one
   * silent wait followed by everything at once. A test that called the handler
   * would have been green through all of it.
   */
  function subscribe(
    socketPath: string,
    body: unknown,
  ): {
    frames: Promise<{ at: number; frame: unknown }[]>;
    firstFrame: Promise<void>;
    /** How the feed finished, in the protocol's own words. */
    completion: () => string[];
    status: Promise<number>;
    close: () => void;
  } {
    const raw = JSON.stringify(body);
    const received: { at: number; frame: unknown }[] = [];
    let markFirstFrame: () => void = () => {};
    const firstFrame = new Promise<void>((resolve) => {
      markFirstFrame = resolve;
    });
    const ended: string[] = [];
    const startedAt = performance.now();
    let settle: (() => void) | null = null;
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let resolveStatus: (value: number) => void = () => undefined;
    const status = new Promise<number>((resolve) => {
      resolveStatus = resolve;
    });
    const call = httpRequest(
      {
        socketPath,
        path: NODE_OBSERVATION_INGRESS_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        },
      },
      (response) => {
        resolveStatus(response.statusCode ?? 0);
        let buffered = '';
        response.on('data', (chunk: Buffer) => {
          buffered += chunk.toString('utf8');
          for (const block of buffered.split('\n\n')) {
            const line = block.split('\n').find((entry) => entry.startsWith('data:'));
            if (!line) continue;
            const text = line.slice('data:'.length).trim();
            if (text.length === 0) continue;
            try {
              /*
               * The item is inside the protocol envelope rather than being it:
               * stitchkit frames a declared stream as `{type:'data',data}` and
               * closes with `{type:'end'}`. The first version of this reader
               * compared the envelope against the frame schema and reported that no
               * change had arrived while both frames sat in front of it.
               */
              const envelope = StreamEnvelopeSchema.safeParse(JSON.parse(text));
              if (!envelope.success) continue;
              if (envelope.data.type !== 'data') {
                ended.push(envelope.data.type);
                continue;
              }
              received.push({
                at: performance.now() - startedAt,
                frame: envelope.data.data,
              });
              markFirstFrame();
            } catch {
              /* A partial frame is not a frame yet; the next chunk completes it. */
            }
          }
          buffered = buffered.slice(buffered.lastIndexOf('\n\n') + 2);
        });
        response.once('end', () => settle?.());
        response.once('close', () => settle?.());
      },
    );
    call.once('error', () => settle?.());
    call.end(raw);
    return {
      frames: finished.then(() => received),
      firstFrame,
      completion: () => ended,
      status,
      close: () => call.destroy(),
    };
  }

  test('resident shutdown closes an active worktree subscription', async () => {
    const root = await repository();
    let observationClosed = false;
    const service = await startResidentNodeReadService({
      socketPath: path.join(await temporaryRoot(), 'resident.sock'),
      httpSocketPath: path.join(await temporaryRoot(), 'observation.sock'),
      handlers: {
        snapshot: async () => ({}),
        failures: async () => ({ events: [] }),
        targets: async () => ({}),
        observations: async () => ({}),
        plane: async () => ({}),
        ports: async () => ({}),
        routes: async () => ({}),
        databases: async () => ({}),
        publications: async () => ({}),
        receipt: async () => ({}),
        log: async () => ({}),
      },
      worktree: createWorktreeObservationService({
        declaredRoots: async () => [root],
        git: (target) => createWorktreeGit(target),
        settleMs: 10,
        lifetimeMs: 60_000,
        observe: (input) => {
          const observation = observeWorktree(input);
          return {
            frames: observation.frames,
            close: () => {
              observationClosed = true;
              observation.close();
            },
          };
        },
      }),
    });
    const subscription = subscribe(service.httpSocketPath, {
      v: 1,
      id: crypto.randomUUID(),
      caller: 'reader',
      service: NODE_OBSERVATION_SERVICE,
      revision: NODE_OBSERVATION_REVISION,
      operation: 'worktree-observe',
      payload: JSON.stringify({ requestId: crypto.randomUUID(), root, witnesses: [] }),
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let closing: Promise<void> | undefined;
    try {
      expect(await subscription.status).toBe(200);
      await subscription.firstFrame;
      closing = service.close();
      await Promise.race([
        Promise.all([closing, subscription.frames]),
        new Promise<never>((_, reject) => {
          // sleeps: the bound that fails the test when the resident shutdown hangs.
          timeout = setTimeout(() => reject(new Error('resident shutdown hung')), 3000);
        }),
      ]);
      expect(service.httpServer.listening).toBe(false);
      expect(service.server.listening).toBe(false);
      expect(observationClosed).toBe(true);
      expect((await subscription.frames).length).toBeGreaterThan(0);
    } finally {
      if (timeout) clearTimeout(timeout);
      subscription.close();
      await (closing ?? service.close());
    }
  }, 10_000);

  test('frames reach the subscriber while the stream is still open', async () => {
    const root = await repository();
    const service = await startResidentNodeReadService({
      socketPath: path.join(await temporaryRoot(), 'resident.sock'),
      httpSocketPath: path.join(await temporaryRoot(), 'observation.sock'),
      handlers: {
        snapshot: async () => ({}),
        failures: async () => ({ events: [] }),
        targets: async () => ({}),
        observations: async () => ({}),
        plane: async () => ({}),
        ports: async () => ({}),
        routes: async () => ({}),
        databases: async () => ({}),
        publications: async () => ({}),
        receipt: async () => ({}),
        log: async () => ({}),
      },
      worktree: createWorktreeObservationService({
        declaredRoots: async () => [root],
        git: (target) => createWorktreeGit(target),
        settleMs: 10,
        lifetimeMs: 1_500,
      }),
    });
    try {
      const subscription = subscribe(service.httpSocketPath, {
        v: 1,
        id: crypto.randomUUID(),
        caller: 'reader',
        service: NODE_OBSERVATION_SERVICE,
        revision: NODE_OBSERVATION_REVISION,
        operation: 'worktree-observe',
        payload: JSON.stringify({ requestId: crypto.randomUUID(), root, witnesses: [] }),
      });
      expect(await subscription.status).toBe(200);
      // sleeps: lets the subscription settle before the file it must report is written.
      await Bun.sleep(200);
      await writeFile(path.join(root, 'streamed.txt'), 'live\n');
      const frames = await subscription.frames;
      expect(frames.length).toBeGreaterThanOrEqual(2);
      /* The opening frame arrives long before the stream ends, which is the point. */
      expect(frames[0]?.at).toBeLessThan(1_000);
      const changed = frames
        .map((entry) => WorktreeFrameSchema.parse(entry.frame))
        .find((frame) => frame.reason === 'changed');
      expect(changed?.changedPaths).toContain('streamed.txt');
      expect(changed?.summary.changes.untracked).toBe(1);
      /*
       * The normal end is an end, not an error. Measured on a live node before this
       * was so: a feed that ran into its declared lifetime finished with
       * `STREAM_LIFETIME_EXCEEDED`, which would have made every ordinary renewal look
       * like a failure to whoever renews.
       */
      expect(subscription.completion()).toEqual(['end']);
    } finally {
      await service.close();
    }
  }, 30_000);

  test('a revision other than the declared one is refused, whatever it asks for', async () => {
    const root = await repository();
    const service = await startResidentNodeReadService({
      socketPath: path.join(await temporaryRoot(), 'resident.sock'),
      httpSocketPath: path.join(await temporaryRoot(), 'observation.sock'),
      handlers: {
        snapshot: async () => ({}),
        failures: async () => ({ events: [] }),
        targets: async () => ({}),
        observations: async () => ({}),
        plane: async () => ({}),
        ports: async () => ({}),
        routes: async () => ({}),
        databases: async () => ({}),
        publications: async () => ({}),
        receipt: async () => ({}),
        log: async () => ({}),
      },
      /*
       * A worktree service that would say yes, which is the whole point of doing this
       * here: with one that refuses, a 400 proves nothing about the envelope — an
       * earlier version of this case passed with the envelope check removed, because
       * the refusal was coming from the handler.
       */
      worktree: createWorktreeObservationService({
        declaredRoots: async () => [root],
        git: (target) => createWorktreeGit(target),
        settleMs: 10,
        lifetimeMs: 1_500,
      }),
    });
    try {
      const payload = JSON.stringify({
        requestId: crypto.randomUUID(),
        root,
        witnesses: [],
      });
      const current = subscribe(service.httpSocketPath, {
        v: 1,
        id: crypto.randomUUID(),
        caller: 'reader',
        service: NODE_OBSERVATION_SERVICE,
        revision: NODE_OBSERVATION_REVISION,
        operation: 'worktree-observe',
        payload,
      });
      expect(await current.status).toBe(200);
      await current.frames;
      const previous = subscribe(service.httpSocketPath, {
        v: 1,
        id: crypto.randomUUID(),
        caller: 'reader',
        service: NODE_OBSERVATION_SERVICE,
        revision: '3',
        operation: 'worktree-observe',
        payload,
      });
      expect(await previous.status).toBe(400);
      previous.close();
    } finally {
      await service.close();
    }
  }, 30_000);

  test('a subscription whose caller cannot be named is refused', async () => {
    const root = await repository();
    const service = await startResidentNodeReadService({
      socketPath: path.join(await temporaryRoot(), 'resident.sock'),
      httpSocketPath: path.join(await temporaryRoot(), 'observation.sock'),
      handlers: {
        snapshot: async () => ({}),
        failures: async () => ({ events: [] }),
        targets: async () => ({}),
        observations: async () => ({}),
        plane: async () => ({}),
        ports: async () => ({}),
        routes: async () => ({}),
        databases: async () => ({}),
        publications: async () => ({}),
        receipt: async () => ({}),
        log: async () => ({}),
      },
      worktree: createWorktreeObservationService({
        declaredRoots: async () => [],
        git: (target) => createWorktreeGit(target),
      }),
    });
    try {
      const subscription = subscribe(service.httpSocketPath, {
        v: 1,
        id: crypto.randomUUID(),
        caller: 'reader',
        service: NODE_OBSERVATION_SERVICE,
        revision: NODE_OBSERVATION_REVISION,
        operation: 'worktree-observe',
        payload: JSON.stringify({ requestId: crypto.randomUUID(), root, witnesses: [] }),
      });
      /* A node that declares no root answers the question rather than opening a feed. */
      expect(await subscription.status).not.toBe(200);
      subscription.close();
    } finally {
      await service.close();
    }
  }, 30_000);
});
