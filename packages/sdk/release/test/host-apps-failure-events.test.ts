import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runHostAppsCli } from '../src/apps/cli.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { runHostAppsEventCaptureCli } from '../src/host-apps/event-capture-cli.ts';
import { captureHostAppFailureEventFromEnvironment } from '../src/host-apps/failure-environment.ts';
import {
  createHostAppFailureEvents,
  syncHostAppFailureEventBindings,
} from '../src/host-apps/failure-events.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';

const tempRoot = temporaryRoots();

function manifest(releaseSha: string): ProductionRuntimeManifest {
  return ProductionRuntimeManifestSchema.parse({
    schema: 'runtime-manifest/v1',
    identity: {
      schemaVersion: 1,
      projectId: 'catalog-app',
      deploymentId: 'primary',
      environment: 'production',
    },
    releaseSha,
    rollbackIdentity: null,
    policy: {
      mode: 'production',
      dev: false,
      watch: false,
      hmr: false,
      build: false,
      typecheck: false,
    },
    targets: [
      {
        id: 'web',
        kind: 'systemd',
        unit: 'catalog-app-web.service',
        lifecycle: 'continuous',
        criticality: 'critical',
        probes: ['health'],
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        operator: {
          app: 'catalog-app',
          process: 'web',
          log: { kind: 'journal' },
          boot: {
            unitFragmentSha256: 'f'.repeat(64),
            executable: 'dist/server.js',
            cwd: '.',
            environmentFile: 'runtime/systemd/web.environment',
            probe: {
              kind: 'http',
              url: ['http:', '//127.0.0.1:3000/health'].join(''),
              timeoutMs: 1_000,
            },
          },
        },
      },
    ],
  });
}

async function writeManifestArtifact(input: {
  root: string;
  value: ProductionRuntimeManifest;
}): Promise<string> {
  const runtimeRoot = path.join(input.root, 'runtime');
  const artifact = path.join(
    runtimeRoot,
    'releases',
    input.value.releaseSha,
    '.release/runtime-manifest.json',
  );
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify(input.value));
  return runtimeRoot;
}

async function publish(input: {
  root: string;
  catalogFile: string;
  value: ProductionRuntimeManifest;
}) {
  const runtimeRoot = await writeManifestArtifact(input);
  const registry = path.join(runtimeRoot, 'state/runtime/manifests/active.json');
  await mkdir(path.dirname(registry), { recursive: true });
  await writeFile(
    registry,
    JSON.stringify({
      schema: 'active-runtime-manifest-set/v1',
      manifests: [
        {
          identity: input.value.identity,
          releaseSha: input.value.releaseSha,
          manifestSha256: createHash('sha256')
            .update(canonicalJson(input.value))
            .digest('hex'),
          activatedAt: '2026-08-23T12:00:00.000Z',
        },
      ],
      transitions: [],
    }),
  );
  await registerHostAppsDeployment({
    catalogFile: input.catalogFile,
    runtimeRoot,
    manifest: input.value,
    registeredAt: '2026-08-23T12:00:00.000Z',
  });
}

describe('durable host app terminal failure events', () => {
  test('retains OOM and recovery across automatic restart with resumable opaque cursor', async () => {
    const root = await tempRoot('devkit-app-failures-');
    const stateRoot = path.join(root, 'state');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const active = manifest('a'.repeat(40));
    await mkdir(stateRoot, { recursive: true });
    await publish({ root, catalogFile, value: active });
    let tick = 0;
    const events = createHostAppFailureEvents({
      catalogFile,
      stateRoot,
      now: () => new Date(1_777_000_000_000 + tick++ * 1_000),
    });
    const selector = 'catalog-app/primary/production/web';
    const failed = await events.capture({
      phase: 'stop',
      target: selector,
      environment: {
        invocationId: '1'.repeat(32),
        releaseSha: active.releaseSha,
        serviceResult: 'oom-kill',
        exitCode: 'killed',
        exitStatus: '9',
      },
    });
    expect(failed.status).toBe('captured');
    const duplicate = await events.capture({
      phase: 'stop',
      target: selector,
      environment: {
        invocationId: '1'.repeat(32),
        releaseSha: active.releaseSha,
        serviceResult: 'oom-kill',
        exitCode: 'killed',
        exitStatus: '9',
      },
    });
    expect(duplicate).toEqual(failed);
    await events.capture({
      phase: 'start',
      target: selector,
      environment: {
        invocationId: '2'.repeat(32),
        releaseSha: active.releaseSha,
      },
    });
    expect(
      await events.capture({
        phase: 'stop',
        target: selector,
        environment: {
          invocationId: '2'.repeat(32),
          releaseSha: active.releaseSha,
          serviceResult: 'success',
        },
      }),
    ).toEqual({ status: 'ignored', reason: 'clean-stop' });

    const first = await events.readSlice(selector, 100);
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('expected event slice');
    expect(first.events.map((event) => event.kind)).toEqual([
      'oom-kill',
      'new-invocation',
    ]);
    expect(first.events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(first.cursor).toMatch(/^haf1_/);
    expect(JSON.stringify(first)).not.toContain('catalog-app-web.service');

    let cliOutput = '';
    let localFailureReads = 0;
    const baseOperator = createHostAppsOperator({ catalogFile, failureEvents: events });
    expect(
      await runHostAppsCli({
        args: ['failures', selector, '--limit', '1', '--json'],
        operator: {
          ...baseOperator,
          async failureEventSlice(target: string, limit = 100, cursor?: string) {
            localFailureReads += 1;
            return baseOperator.failureEventSlice(target, limit, cursor);
          },
        },
        residentRead: async (request) =>
          ResidentNodeReadResponseSchema.parse({
            schema: 'resident-node-read-response/v1',
            requestId: request.requestId,
            status: 'ok',
            operation: 'host-app-failure-read',
            result: await events.readSlice(selector, 1),
          }),
        write: (value) => {
          cliOutput += value;
        },
      }),
    ).toBe(0);
    const cliSlice = JSON.parse(cliOutput);
    expect(cliSlice.schema).toBe('host-app-failure-event-slice/v1');
    expect(cliSlice.events).toHaveLength(1);
    expect(localFailureReads).toBe(0);

    const resumed = await events.readSlice(selector, 100, first.cursor);
    expect(resumed.status).toBe('ok');
    if (resumed.status === 'ok') expect(resumed.events).toEqual([]);
    const repeated = await events.readSlice(selector, 100, first.cursor);
    expect(repeated.status).toBe('ok');
    if (repeated.status === 'ok') expect(repeated.events).toEqual([]);
    expect((await events.readSlice(selector, 100, 'haf1_invalid')).status).toBe(
      'unavailable',
    );
  });

  test('types release lineage changes, retention loss and corrupt evidence', async () => {
    const root = await tempRoot('devkit-app-retention-');
    const stateRoot = path.join(root, 'state');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const firstManifest = manifest('b'.repeat(40));
    await mkdir(stateRoot, { recursive: true });
    await publish({ root, catalogFile, value: firstManifest });
    const events = createHostAppFailureEvents({
      catalogFile,
      stateRoot,
      maximumJournalBytes: 700,
      now: () => new Date('2026-08-23T12:00:00.000Z'),
    });
    const selector = 'catalog-app/primary/production/web';
    await events.capture({
      phase: 'start',
      target: selector,
      environment: {
        invocationId: '1'.repeat(32),
        releaseSha: firstManifest.releaseSha,
      },
    });
    const initial = await events.readSlice(selector);
    if (initial.status !== 'ok') throw new Error('expected initial cursor');
    for (let index = 2; index < 12; index += 1) {
      await events.capture({
        phase: 'start',
        target: selector,
        environment: {
          invocationId: index.toString(16).padStart(32, '0'),
          releaseSha: firstManifest.releaseSha,
        },
      });
    }
    expect(await events.readSlice(selector, 100, initial.cursor)).toEqual({
      schema: 'host-app-failure-event-slice/v1',
      status: 'gap',
      reason: 'retention-gap',
    });

    const current = await events.readSlice(selector);
    if (current.status !== 'ok') throw new Error('expected current cursor');
    const nextManifest = manifest('c'.repeat(40));
    await writeManifestArtifact({ root, value: nextManifest });
    const activationEvent = await events.capture({
      phase: 'start',
      target: selector,
      environment: {
        invocationId: 'c'.repeat(32),
        releaseSha: nextManifest.releaseSha,
      },
    });
    expect(activationEvent.status).toBe('captured');
    await publish({ root, catalogFile, value: nextManifest });
    expect(await events.readSlice(selector, 100, current.cursor)).toEqual({
      schema: 'host-app-failure-event-slice/v1',
      status: 'gap',
      reason: 'release-lineage-changed',
    });
    const activated = await events.readSlice(selector);
    if (activated.status !== 'ok') throw new Error('expected activated release events');
    expect(activated.events.map((event) => event.invocationId)).toContain('c'.repeat(32));

    await writeFile(path.join(stateRoot, 'failure-events/current.jsonl'), '{not-json}\n');
    expect((await events.readSlice(selector)).status).toBe('gap');
  });

  test('expires durable cursors and types non-OOM and unverifiable terminal outcomes', async () => {
    const root = await tempRoot('devkit-app-expiry-');
    const stateRoot = path.join(root, 'state');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const active = manifest('e'.repeat(40));
    await mkdir(stateRoot, { recursive: true });
    await publish({ root, catalogFile, value: active });
    let nowMs = Date.parse('2026-08-23T12:00:00.000Z');
    const events = createHostAppFailureEvents({
      catalogFile,
      stateRoot,
      now: () => new Date(nowMs),
    });
    const target = 'catalog-app/primary/production/web';
    await events.capture({
      phase: 'stop',
      target,
      environment: {
        invocationId: 'a'.repeat(32),
        releaseSha: active.releaseSha,
        serviceResult: 'signal',
        exitCode: 'killed',
        exitStatus: '15',
      },
    });
    await events.capture({
      phase: 'stop',
      target,
      environment: {
        invocationId: 'b'.repeat(32),
        releaseSha: active.releaseSha,
      },
    });
    const slice = await events.readSlice(target);
    if (slice.status !== 'ok') throw new Error('expected typed terminal events');
    expect(slice.events.map((event) => event.kind)).toEqual([
      'terminal-failure',
      'unverifiable',
    ]);
    nowMs += 31 * 24 * 60 * 60 * 1_000;
    expect(await events.readSlice(target, 100, slice.cursor)).toEqual({
      schema: 'host-app-failure-event-slice/v1',
      status: 'expired',
    });
  });

  /*
   * Measured on a live production node: the boot unit that runs this reconcile was
   * generated with one writable path, so the drop-in write it exists to make came
   * back `EROFS: read-only file system, mkdir '/etc/systemd/system/<unit>.d'`, the
   * whole reconcile died, and the caller got `INTERNAL_SERVER_ERROR` with a bundled
   * stack. The sandbox is fixed where it is generated; this covers the other half,
   * because someone else's sandbox will do it again and the message has to say so.
   */
  test('a drop-in path this node cannot create is a named refusal, not a stack trace', async () => {
    const root = await tempRoot('devkit-app-bindings-blocked-');
    const stateRoot = path.join(root, 'state');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    await mkdir(stateRoot, { recursive: true });
    await publish({ root, catalogFile, value: manifest('e'.repeat(40)) });
    /* A file where the drop-in directory has to go: the write cannot succeed. */
    await mkdir(path.join(root, 'etc/systemd/system'), { recursive: true });
    await writeFile(path.join(root, 'etc/systemd/system/catalog-app-web.service.d'), '');

    const refusal = await syncHostAppFailureEventBindings({
      catalogFile,
      targetRoot: root,
      reload: async () => {},
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(Error);
    const message = refusal instanceof Error ? refusal.message : '';
    expect(message).toContain('host-apps-event-binding-path-not-writable');
    expect(message).toContain('catalog-app-web.service.d');
    /* And it says where to look: a unit that forbids the write is the usual cause. */
    expect(message).toContain('writable');
  });

  test('installs exact catalog-owned lifecycle bindings and refuses adversarial capture input', async () => {
    const root = await tempRoot('devkit-app-bindings-');
    const stateRoot = path.join(root, 'state');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const active = manifest('d'.repeat(40));
    await mkdir(stateRoot, { recursive: true });
    await publish({ root, catalogFile, value: active });
    let reloads = 0;
    await syncHostAppFailureEventBindings({
      catalogFile,
      targetRoot: root,
      reload: async () => {
        reloads += 1;
      },
    });
    const binding = await readFile(
      path.join(
        root,
        'etc/systemd/system/catalog-app-web.service.d/90-stitchdevkit-app-events.conf',
      ),
      'utf8',
    );
    expect(binding).toContain(
      'ExecStopPost=-+/usr/local/lib/stitchdevkit/apps/current/event-capture stop catalog-app/primary/production/web',
    );
    expect(binding).toContain(
      'ExecStartPost=-+/usr/local/lib/stitchdevkit/apps/current/event-capture start catalog-app/primary/production/web',
    );
    expect(reloads).toBe(1);
    await syncHostAppFailureEventBindings({
      catalogFile,
      targetRoot: root,
      reload: async () => {
        reloads += 1;
      },
    });
    expect(reloads).toBe(1);

    await expect(
      captureHostAppFailureEventFromEnvironment({
        args: ['stop', 'catalog-app/primary/production/web', '/tmp/log'],
        env: {
          INVOCATION_ID: '1'.repeat(32),
          DEVKIT_RELEASE_SHA: active.releaseSha,
        },
        uid: 0,
      }),
    ).rejects.toThrow('Invalid host app event capture invocation');
    await expect(
      captureHostAppFailureEventFromEnvironment({
        args: ['stop', 'catalog-app-web.service'],
        env: {
          INVOCATION_ID: '1'.repeat(32),
          DEVKIT_RELEASE_SHA: active.releaseSha,
        },
        uid: 0,
      }),
    ).rejects.toThrow('Invalid host app event capture target');

    let output = '';
    expect(
      await runHostAppsEventCaptureCli({
        args: ['start', 'catalog-app/primary/production/web'],
        env: {
          INVOCATION_ID: 'f'.repeat(32),
          DEVKIT_RELEASE_SHA: active.releaseSha,
        },
        uid: 0,
        events: createHostAppFailureEvents({ catalogFile, stateRoot }),
        write: (value) => {
          output += value;
        },
      }),
    ).toBe(0);
    expect(JSON.parse(output).status).toBe('captured');

    output = '';
    expect(
      await runHostAppsEventCaptureCli({
        args: ['start', 'catalog-app-web.service'],
        env: {},
        uid: 0,
        write: (value) => {
          output += value;
        },
      }),
    ).toBe(1);
    expect(JSON.parse(output)).toEqual({
      status: 'unavailable',
      reason: 'capture-refused',
    });
  });
});

describe('what a quiet failure-event poll costs the node', () => {
  const selector = 'catalog-app/primary/production/web';
  const DAY_MS = 24 * 60 * 60 * 1_000;

  async function fixture(setup: {
    nowMs: () => number;
    cursorPruneIntervalMs?: number;
    maximumCursorFiles?: number;
  }) {
    const root = await tempRoot('devkit-app-cursors-');
    const stateRoot = path.join(root, 'state');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    const active = manifest('c'.repeat(40));
    await mkdir(stateRoot, { recursive: true });
    await publish({ root, catalogFile, value: active });
    const events = createHostAppFailureEvents({
      catalogFile,
      stateRoot,
      now: () => new Date(setup.nowMs()),
      ...(setup.cursorPruneIntervalMs === undefined
        ? {}
        : { cursorPruneIntervalMs: setup.cursorPruneIntervalMs }),
      ...(setup.maximumCursorFiles === undefined
        ? {}
        : { maximumCursorFiles: setup.maximumCursorFiles }),
    });
    const directory = path.join(stateRoot, 'failure-event-cursors');
    const capture = (invocation: string) =>
      events.capture({
        phase: 'stop',
        target: selector,
        environment: {
          invocationId: invocation.repeat(32),
          releaseSha: active.releaseSha,
          serviceResult: 'oom-kill',
          exitCode: 'killed',
          exitStatus: '9',
        },
      });
    const names = async () =>
      (await readdir(directory).catch(() => []))
        .filter((name) => name.startsWith('haf1_'))
        .sort();
    return { events, directory, capture, names };
  }

  test('a poll that learned nothing keeps its cursor and writes nothing', async () => {
    let nowMs = 1_777_000_000_000;
    const { events, capture, names } = await fixture({ nowMs: () => nowMs });
    expect((await capture('1')).status).toBe('captured');
    const first = await events.readSlice(selector);
    if (first.status !== 'ok') throw new Error('expected a delivered slice');
    expect(first.events).toHaveLength(1);
    expect(await names()).toHaveLength(1);

    for (let poll = 0; poll < 5; poll += 1) {
      nowMs += 1_000;
      const quiet = await events.readSlice(selector, 100, first.cursor);
      if (quiet.status !== 'ok') throw new Error('expected a quiet slice');
      expect(quiet.events).toEqual([]);
      expect(quiet.cursor).toBe(first.cursor);
    }
    expect(await names()).toHaveLength(1);

    expect((await capture('2')).status).toBe('captured');
    const delivered = await events.readSlice(selector, 100, first.cursor);
    if (delivered.status !== 'ok') throw new Error('expected the next event');
    expect(delivered.events).toHaveLength(1);
    expect(delivered.cursor).not.toBe(first.cursor);
    expect(await names()).toHaveLength(2);
  });

  test('a cursor past half its life rotates on a quiet poll', async () => {
    let nowMs = 1_777_000_000_000;
    const { events, capture } = await fixture({ nowMs: () => nowMs });
    expect((await capture('3')).status).toBe('captured');
    const first = await events.readSlice(selector);
    if (first.status !== 'ok') throw new Error('expected a delivered slice');

    nowMs += 14 * DAY_MS;
    const early = await events.readSlice(selector, 100, first.cursor);
    if (early.status !== 'ok') throw new Error('expected a quiet slice');
    expect(early.cursor).toBe(first.cursor);

    nowMs += 3 * DAY_MS;
    const rotated = await events.readSlice(selector, 100, first.cursor);
    if (rotated.status !== 'ok') throw new Error('expected a quiet slice');
    expect(rotated.events).toEqual([]);
    expect(rotated.cursor).not.toBe(first.cursor);
  });

  test('a dead cursor is deleted by the age of its entry, not by what it holds', async () => {
    let nowMs = 1_777_000_000_000;
    const { events, directory, capture, names } = await fixture({
      nowMs: () => nowMs,
      cursorPruneIntervalMs: 0,
    });
    expect((await capture('4')).status).toBe('captured');
    const first = await events.readSlice(selector);
    if (first.status !== 'ok') throw new Error('expected a delivered slice');

    const junk = (suffix: string) =>
      path.join(directory, `haf1_${suffix.repeat(43)}.json`);
    await writeFile(junk('A'), 'this was never valid JSON');
    await writeFile(junk('B'), 'this was never valid JSON either');
    const ancient = new Date(nowMs - 38 * DAY_MS);
    await utimes(junk('A'), ancient, ancient);

    nowMs += 1_000;
    expect((await capture('5')).status).toBe('captured');
    const second = await events.readSlice(selector, 100, first.cursor);
    if (second.status !== 'ok') throw new Error('expected the next event');

    const remaining = await names();
    expect(remaining).toContain(path.basename(junk('B')));
    expect(remaining).not.toContain(path.basename(junk('A')));
    expect(remaining).toContain(`${second.cursor}.json`);
  });

  test('over the cap the oldest cursors go first', async () => {
    let nowMs = 1_777_000_000_000;
    const { events, directory, capture, names } = await fixture({
      nowMs: () => nowMs,
      cursorPruneIntervalMs: 60 * 60 * 1_000,
      maximumCursorFiles: 2,
    });
    const minted: string[] = [];
    for (const invocation of ['6', '7', '8']) {
      expect((await capture(invocation)).status).toBe('captured');
      nowMs += 1_000;
      const slice = await events.readSlice(selector);
      if (slice.status !== 'ok') throw new Error('expected a delivered slice');
      minted.push(slice.cursor);
    }
    for (const [index, cursor] of minted.entries()) {
      const age = new Date(nowMs - (minted.length - index) * DAY_MS);
      await utimes(path.join(directory, `${cursor}.json`), age, age);
    }

    expect((await capture('9')).status).toBe('captured');
    nowMs += 60 * 60 * 1_000;
    const last = await events.readSlice(selector);
    if (last.status !== 'ok') throw new Error('expected a delivered slice');

    expect((await names()).sort()).toEqual(
      [`${minted[2]}.json`, `${last.cursor}.json`].sort(),
    );
  });

  test('a node that only answers quiet polls still deletes dead cursors', async () => {
    let nowMs = 1_777_000_000_000;
    const { events, directory, capture, names } = await fixture({
      nowMs: () => nowMs,
      cursorPruneIntervalMs: 60 * 1_000,
    });
    expect((await capture('d')).status).toBe('captured');
    const first = await events.readSlice(selector);
    if (first.status !== 'ok') throw new Error('expected a delivered slice');

    const dead = path.join(directory, `haf1_${'D'.repeat(43)}.json`);
    await writeFile(dead, 'a cursor nobody can restore');
    const ancient = new Date(nowMs - 38 * DAY_MS);
    await utimes(dead, ancient, ancient);

    nowMs += 61 * 1_000;
    const quiet = await events.readSlice(selector, 100, first.cursor);
    if (quiet.status !== 'ok') throw new Error('expected a quiet slice');
    expect(quiet.cursor).toBe(first.cursor);
    expect(await names()).toEqual([`${first.cursor}.json`]);
  });

  test('deleting runs on a schedule and not on every read', async () => {
    let nowMs = 1_777_000_000_000;
    const { events, directory, capture, names } = await fixture({
      nowMs: () => nowMs,
      cursorPruneIntervalMs: 60 * 60 * 1_000,
    });
    expect((await capture('a')).status).toBe('captured');
    const first = await events.readSlice(selector);
    if (first.status !== 'ok') throw new Error('expected a delivered slice');

    const dead = path.join(directory, `haf1_${'C'.repeat(43)}.json`);
    await writeFile(dead, 'a cursor nobody can restore');
    const ancient = new Date(nowMs - 38 * DAY_MS);
    await utimes(dead, ancient, ancient);

    nowMs += 60 * 1_000;
    expect((await capture('b')).status).toBe('captured');
    if ((await events.readSlice(selector, 100, first.cursor)).status !== 'ok') {
      throw new Error('expected the next event');
    }
    expect(await names()).toContain(path.basename(dead));

    nowMs += 60 * 60 * 1_000;
    expect((await capture('c')).status).toBe('captured');
    if ((await events.readSlice(selector)).status !== 'ok') {
      throw new Error('expected a delivered slice');
    }
    expect(await names()).not.toContain(path.basename(dead));
  });
});
