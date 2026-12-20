import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import {
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createConnection, type Socket } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createDevStandsReadCache } from '../src/node/dev-stands/read-cache.ts';
import { createNodeEventIndexer } from '../src/node/events/indexer.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_MAX_INGRESS_BYTES,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
  NODE_OBSERVATION_TIMEOUT_MS,
} from '../src/node/observation/policy.ts';
import { installedNodeReadHandlers } from '../src/node/resident/node-read-handlers.ts';
import { createDeclaredHttpServer } from '../src/node/resident/node-read-ingress.ts';
import { listenLocalReadSocket } from '../src/node/resident/node-read-local-socket.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { createResidentSocketOwnership } from '../src/node/resident/socket-ownership.ts';
import { createWorktreeObservationService } from '../src/node/worktree/observation-service.ts';
import { observeWorktree } from '../src/node/worktree/observer.ts';
import { createSharedWorktreeWatches } from '../src/node/worktree/shared-watch.ts';
import { watchWorktree } from '../src/node/worktree/watch.ts';

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const tempRoot = temporaryRoots();

const unusedHandler = async () => {
  throw new Error('unused fixture handler');
};

function makeUnusedHandlers() {
  return {
    snapshot: unusedHandler,
    failures: unusedHandler,
    targets: unusedHandler,
    observations: unusedHandler,
    plane: unusedHandler,
    ports: unusedHandler,
    routes: unusedHandler,
    databases: unusedHandler,
    receipt: unusedHandler,
    log: unusedHandler,
  };
}

describe('deterministic resident socket and shutdown guards', () => {
  test('listenLocalReadSocket absorbs peer and post-listen server errors without throwing uncaught', async () => {
    const root = await tempRoot('local-socket-err-');
    const socketPath = path.join(root, 'read.sock');
    const ownership = createResidentSocketOwnership();
    const processRequest = createResidentNodeReadProcessor({
      handlers: makeUnusedHandlers(),
      ready: () => true,
      audit: async () => undefined,
    });
    const listener = await listenLocalReadSocket({
      socketPath,
      ownership,
      processRequest,
    });
    cleanups.push(listener.close);

    let accepted: Socket | null = null;
    listener.server.once('connection', (socket) => {
      accepted = socket;
    });
    const client = createConnection(socketPath);
    client.on('error', () => {});
    cleanups.push(() => client.destroy());
    await until(() => accepted !== null, 3_000, 'server accepted peer socket');

    // Emit EPIPE & ECONNRESET directly on the peer socket and on the post-listen server.
    // Without socket.on('error') and server.on('error'), EventEmitter throws synchronously here.
    expect(() =>
      accepted?.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })),
    ).not.toThrow();
    expect(() =>
      accepted?.emit(
        'error',
        Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      ),
    ).not.toThrow();
    expect(() =>
      listener.server.emit(
        'error',
        Object.assign(new Error('accept ECONNABORTED'), { code: 'ECONNABORTED' }),
      ),
    ).not.toThrow();
    expect(listener.server.listenerCount('error')).toBeGreaterThan(0);

    client.destroy();
    await listener.close();
  }, 10_000);

  test('createDeclaredHttpServer absorbs socket/request/response/server errors and cancels SSE body on writeHead throw', async () => {
    const root = await tempRoot('http-ingress-err-');
    const socketPath = path.join(root, 'http.sock');
    let bodyCancelled = false;
    let firstMode: 'error-emit' | 'writehead-throw' = 'error-emit';
    let capturedReq: IncomingMessage | null = null;
    let capturedRes: ServerResponse | null = null;

    const owner = createDeclaredHttpServer({
      ingress: {
        path: NODE_OBSERVATION_INGRESS_PATH,
        maxBytes: NODE_OBSERVATION_MAX_INGRESS_BYTES,
        timeoutMs: NODE_OBSERVATION_TIMEOUT_MS,
        descriptor: NODE_OBSERVATION_DESCRIPTOR,
      },
      ownerHandler: async () => {
        if (firstMode === 'error-emit') {
          return Response.json({ ok: true });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {}\n\n'));
            },
            cancel() {
              bodyCancelled = true;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    cleanups.push(owner.close);

    let acceptedSocket: Socket | null = null;
    owner.server.on('connection', (socket) => {
      acceptedSocket = socket;
    });
    owner.server.prependListener(
      'request',
      (req: IncomingMessage, res: ServerResponse) => {
        capturedReq = req;
        capturedRes = res;
        if (firstMode === 'writehead-throw') {
          spyOn(res, 'writeHead').mockImplementation(() => {
            throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          });
        }
      },
    );

    await new Promise<void>((resolve) => owner.server.listen(socketPath, resolve));
    expect(owner.server.listenerCount('error')).toBeGreaterThan(0);
    expect(() =>
      owner.server.emit(
        'error',
        Object.assign(new Error('accept ECONNRESET'), { code: 'ECONNRESET' }),
      ),
    ).not.toThrow();

    // Step 1: emit EPIPE directly on accepted socket, request, and response.
    const req1 = httpRequest({
      socketPath,
      path: NODE_OBSERVATION_INGRESS_PATH,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    req1.on('error', () => {});
    req1.write('{');
    await until(
      () => acceptedSocket !== null && capturedReq !== null && capturedRes !== null,
      3_000,
      'http request reached ingress',
    );
    expect(() =>
      acceptedSocket?.emit(
        'error',
        Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
      ),
    ).not.toThrow();
    expect(() =>
      capturedReq?.emit(
        'error',
        Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      ),
    ).not.toThrow();
    expect(() =>
      capturedRes?.emit(
        'error',
        Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
      ),
    ).not.toThrow();
    req1.destroy();

    // Step 2: SSE writeHead throws -> owner.body MUST be cancelled (no leaked stream/watch).
    firstMode = 'writehead-throw';
    const req2 = httpRequest({
      socketPath,
      path: NODE_OBSERVATION_INGRESS_PATH,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    req2.on('error', () => {});
    req2.end(
      JSON.stringify({
        v: 1,
        id: crypto.randomUUID(),
        caller: 'fixture-reader',
        service: NODE_OBSERVATION_SERVICE,
        revision: NODE_OBSERVATION_REVISION,
        operation: 'worktree-observe',
        payload: JSON.stringify({ requestId: crypto.randomUUID() }),
      }),
    );
    await until(() => bodyCancelled, 3_000, 'SSE body cancelled after writeHead throw');
    expect(bodyCancelled).toBe(true);
    req2.destroy();
    await owner.close();
  }, 10_000);

  test('watchWorktree and createSharedWorktreeWatches await in-flight scans and parallel service.close does not deadlock', async () => {
    const root = await tempRoot('worktree-scan-close-');
    await mkdir(path.join(root, '.git'), { recursive: true });

    // (a) watchWorktree.close() waits for an in-flight rescan triggered by requestScan.
    let rescanStarted = false;
    let releaseRescan: () => void = () => {};
    let lsFilesCalls = 0;
    let dirEventCaptured = false;
    let triggerDirEvent: (name: string, topologyChanged?: boolean) => void = () => {};
    let closedHandles = 0;
    const watchController = new AbortController();
    const watch = await watchWorktree({
      root,
      signal: watchController.signal,
      event: () => undefined,
      failed: () => undefined,
      watchDirectory: (_dir, onEvent) => {
        if (!dirEventCaptured) {
          dirEventCaptured = true;
          triggerDirEvent = onEvent;
        }
        return {
          close: () => {
            closedHandles += 1;
          },
        };
      },
      git: async (args) => {
        if (args[0] === 'ls-files') {
          lsFilesCalls += 1;
          if (lsFilesCalls === 2) {
            rescanStarted = true;
            await new Promise<void>((resolve) => {
              releaseRescan = resolve;
            });
          }
          return { code: 0, stdout: '' };
        }
        return { code: 1, stdout: '' };
      },
    });
    triggerDirEvent('new-dir', true);
    await until(() => rescanStarted, 3_000, 'background rescan entered git ls-files');
    let watchClosed = false;
    const closingWatch = watch.close().then(() => {
      watchClosed = true;
    });
    // sleeps: verify watch.close() stays pending until the in-flight rescan settles.
    await Bun.sleep(40);
    expect(watchClosed).toBe(false);
    expect(closedHandles).toBeGreaterThan(0);
    releaseRescan();
    await closingWatch;
    expect(watchClosed).toBe(true);

    // (b) createSharedWorktreeWatches.close() aborts an in-flight initial scan, awaits retirement,
    // and refuses both pending and subsequent acquire calls.
    let initialScanEntered = false;
    let releaseInitialScan: () => void = () => {};
    const watches = createSharedWorktreeWatches({
      lingerMs: 60_000,
      git: () => async () => ({ code: 0, stdout: '' }),
      watch: async ({ signal }) => {
        initialScanEntered = true;
        await new Promise<void>((resolve) => {
          releaseInitialScan = resolve;
          signal.addEventListener('abort', () => undefined, { once: true });
        });
        signal.throwIfAborted();
        return { close: async () => undefined };
      },
    });
    const pendingAcquire = watches.acquire({
      root,
      event: () => undefined,
      failed: () => undefined,
    });
    await until(() => initialScanEntered, 3_000, 'initial shared watch scan started');
    let watchesClosed = false;
    const closingWatches = watches.close().then(() => {
      watchesClosed = true;
    });
    // sleeps: verify watches.close() waits for retiring initial scan before resolving.
    await Bun.sleep(40);
    expect(watchesClosed).toBe(false);
    releaseInitialScan();
    await closingWatches;
    expect(watchesClosed).toBe(true);
    expect(watches.open()).toBe(0);
    await expect(pendingAcquire).rejects.toThrow();
    await expect(
      watches.acquire({
        root,
        event: () => undefined,
        failed: () => undefined,
      }),
    ).rejects.toThrow(/closing/u);

    // (c) Parallel worktree.close() + declaredHttp.close() prevents deadlock when initial scan is blocked.
    const svcRoot = await tempRoot('worktree-parallel-close-');
    let svcScanStarted = false;
    let svcScanAborted = false;
    const blockingWorktree = createWorktreeObservationService({
      declaredRoots: async () => [root],
      git: (_target, signal) => async (args) => {
        if (args[0] === 'ls-files') {
          svcScanStarted = true;
          await new Promise<void>((resolve) => {
            signal?.addEventListener(
              'abort',
              () => {
                svcScanAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          throw new Error('aborted');
        }
        return { code: 0, stdout: '' };
      },
      watchLingerMs: 60_000,
    });
    const service = await startResidentNodeReadService({
      socketPath: path.join(svcRoot, 'read.sock'),
      httpSocketPath: path.join(svcRoot, 'http.sock'),
      handlers: makeUnusedHandlers(),
      worktree: blockingWorktree,
    });
    cleanups.push(service.close);

    const sseReq = httpRequest({
      socketPath: service.httpSocketPath,
      path: NODE_OBSERVATION_INGRESS_PATH,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });
    sseReq.on('error', () => {});
    sseReq.end(
      JSON.stringify({
        v: 1,
        id: crypto.randomUUID(),
        caller: 'fixture-reader',
        service: NODE_OBSERVATION_SERVICE,
        revision: NODE_OBSERVATION_REVISION,
        operation: 'worktree-observe',
        payload: JSON.stringify({
          requestId: crypto.randomUUID(),
          root,
          witnesses: [],
        }),
      }),
    );
    await until(() => svcScanStarted, 3_000, 'worktree-observe entered initial scan');
    const startedAt = performance.now();
    await service.close();
    sseReq.destroy();
    expect(svcScanAborted).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(1_500);
  }, 15_000);

  test('eventIndexer.close awaits in-flight sync when destructured and installedNodeReadHandlers forwards lifetime signal', async () => {
    const root = await tempRoot('indexer-close-');
    const stateRoot = path.join(root, 'apps');
    await mkdir(stateRoot, { recursive: true });

    // (a) Destructured eventIndexer.close() awaits in-flight syncNow() without binding `this`.
    let syncEntered = false;
    let releaseSync: () => void = () => {};
    const journal = createNodeEventJournal({ stateRoot });
    const { syncNow, close } = createNodeEventIndexer({
      journal,
      stateRoot,
      runSource: {},
      gateIndexDir: path.join(root, 'gate'),
      publicationRoot: path.join(root, 'pub'),
      readObservations: async () => {
        syncEntered = true;
        await new Promise<void>((resolve) => {
          releaseSync = resolve;
        });
        return {
          schema: 'node-release-observation-page/v1',
          status: 'ok',
          nextCursor: null,
          records: [],
          byteLength: 0,
        };
      },
    });
    const inFlightSync = syncNow();
    await until(() => syncEntered, 3_000, 'eventIndexer entered readObservations');
    let indexerClosed = false;
    const closingIndexer = close().then(() => {
      indexerClosed = true;
    });
    // sleeps: verify destructured close() stays pending until in-flight sync settles.
    await Bun.sleep(40);
    expect(indexerClosed).toBe(false);
    releaseSync();
    await Promise.all([inFlightSync, closingIndexer]);
    expect(indexerClosed).toBe(true);

    // (b) installedNodeReadHandlers forwards `{ signal: lifetime }` to snapshot/failures and exposes close().
    const profileFile = path.join(root, 'apps-profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'production',
        stateRoot,
      }),
    );
    const lifetime = new AbortController();
    const installed = await installedNodeReadHandlers({
      profileFile,
      lifetime: lifetime.signal,
      devStandSystemdUnitDir: null,
    });
    try {
      lifetime.abort(new DOMException('shutdown', 'AbortError'));
      await expect(installed.handlers.snapshot()).rejects.toThrow('shutdown');
      await expect(
        installed.handlers.failures({
          target: 'proj/dep/production:app',
          after: null,
          limit: 10,
        }),
      ).rejects.toThrow('shutdown');
    } finally {
      await installed.close();
    }
  }, 15_000);

  test('auxiliary shutdown guards skip aborted queued walks and cancel observer settle sleep immediately', async () => {
    // (a) DevStandsReadCache skips queued walks once lifetime signal aborts.
    const root = await tempRoot('cache-abort-');
    const dirA = path.join(root, 'stand-a');
    const dirB = path.join(root, 'stand-b');
    await mkdir(path.join(dirA, 'node_modules'), { recursive: true });
    await mkdir(path.join(dirB, 'node_modules'), { recursive: true });
    const controller = new AbortController();
    const measured: string[] = [];
    let releaseFirst: () => void = () => {};
    const cache = createDevStandsReadCache({
      signal: controller.signal,
      inlineBudgetMs: 10,
      measureReclaimable: async (projectRoot) => {
        measured.push(projectRoot);
        if (projectRoot === dirA) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return { existingCount: 1, reclaimableBytes: 128 };
      },
    });
    const stand = (id: string, projectRoot: string) => ({
      id,
      projectId: id,
      projectRoot,
      permanent: false,
      recoverablePaths: ['node_modules'],
      roles: [],
    });
    await cache.measureReclaimable({
      stand: stand('a', dirA),
      generation: 'g1',
    });
    await cache.measureReclaimable({
      stand: stand('b', dirB),
      generation: 'g1',
    });
    controller.abort();
    releaseFirst();
    // sleeps: allow the queued walk microtask to run and observe signal.aborted.
    await Bun.sleep(30);
    expect(measured).toEqual([dirA]);

    // (b) observeWorktree cancels a long settleMs sleep immediately on close().
    let emitWatchEvent: (relative: string) => void = () => {};
    const observation = observeWorktree({
      root,
      git: async (args) =>
        args[0] === 'status' ? { code: 0, stdout: '' } : { code: 1, stdout: '' },
      settleMs: 5_000,
      watchFactory: (_watchedRoot, onEvent) => {
        emitWatchEvent = onEvent;
        return { close: () => undefined };
      },
    });
    const iterator = observation.frames[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    const nextPending = iterator.next();
    emitWatchEvent('src/file.ts');
    // sleeps: let observer enter the 5s settle sleep before closing.
    await Bun.sleep(20);
    const startedAt = performance.now();
    observation.close();
    const second = await nextPending;
    expect(second.done).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(500);
  }, 10_000);
});
