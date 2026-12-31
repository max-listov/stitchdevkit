import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import type { ObservationJournalRecord } from '../src/node/observation/observation-event-input.ts';
import {
  appendObservationEvent,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseLifecycleBinding } from '../src/node/release/lifecycle-notifier.ts';
import { projectLifecycleEventFromAttempt } from '../src/release/lifecycle-events.ts';
import {
  deliverReleaseLifecycleNotification,
  isReleaseLifecycleNotifier,
  projectReleaseLifecycleNotification,
  type ReleaseLifecycleNotification,
  ReleaseLifecycleNotificationSchema,
} from '../src/release/lifecycle-notification.ts';
import { ReleaseLifecycleTopicSchema } from '../src/release/lifecycle-topic.ts';
import { runReleaseEngineCli } from '../src/runner/runner.ts';
import { bindReleaseOptionsToNodeProfile } from '../src/runner/runner-node-context.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

/**
 * A transition that reaches a subscriber at the moment it happens.
 *
 * Everything else about a node's observation arrives on its own; the lifecycle
 * of a release — the fastest-moving thing the fleet does on purpose — was the
 * one surface a reader had to ask for, by cursor, on whatever period it chose.
 *
 * What is published here is a notification and never the record: the journal is
 * written first and stays the truth, the notification carries the cursor, and a
 * subscriber that missed one catches up from there. That is why every failure
 * mode below ends with the release unaffected.
 */
const TOPIC = 'node.release.lifecycle';

const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
});
const tempRoot = temporaryRoots();

const OBSERVATION = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'ceiling',
  deploymentId: 'primary',
  environment: 'production',
});

function attempt(input: { status: 'running' | 'verified'; transitionAt: string }) {
  return ReleaseAttemptSchema.parse({
    schemaVersion: 2,
    attemptId: randomUUID(),
    invocationId: randomUUID(),
    observation: OBSERVATION,
    command: 'deploy',
    sha: 'a'.repeat(40),
    previousSha: null,
    currentSha: null,
    status: input.status,
    stage: 'build',
    startedAt: '2026-08-26T02:52:53.111Z',
    finishedAt: input.status === 'running' ? null : input.transitionAt,
    transitionAt: input.transitionAt,
    transitionOrdinal: 3,
    failureCount: 0,
    failureKind: null,
    recovery: 'not-needed',
    candidateDigest: null,
    candidateReused: false,
    database: {
      mode: 'skipped-no-impact',
      stageEntered: false,
      pendingDetected: false,
      pendingFingerprint: null,
      migrationsApplied: false,
      seedExecuted: false,
      mutationPossible: false,
    },
    plan: null,
    gateEvidence: null,
    processActivation: null,
    stages: [],
    cleanup: null,
    freshVerification: null,
    releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
    slowestCommands: [],
    gateCaches: [],
    buildCaches: [],
  });
}

async function journalRecord(input: {
  status: 'running' | 'verified';
  transitionAt: string;
}): Promise<ObservationJournalRecord> {
  const root = await tempRoot('devkit-notify-');
  const event = projectLifecycleEventFromAttempt(attempt(input));
  if (!event) throw new Error('Lifecycle event was not projected');
  return await appendObservationEvent(root, event);
}

/** How long a `slow` transport takes to answer one publication. */
const SLOW_PUBLISH_MS = 200;

async function fakeStitchwire(input: {
  root: string;
  mode: 'deliver' | 'fail' | 'hang' | 'slow';
  onRequest?: () => void;
}): Promise<{ socketPath: string; deliveries: string }> {
  const socketPath = path.join(input.root, `stitchwire-${input.mode}.sock`);
  const deliveries = path.join(input.root, `deliveries-${input.mode}.ndjson`);
  const request = z.strictObject({
    topic: z.string(),
    bootId: z.uuid(),
    seq: z.number().int().nonnegative(),
    observedAt: z.iso.datetime().nullable(),
    cursor: z.string().nullable(),
    data: z.string(),
  });
  const server = Bun.serve({
    unix: socketPath,
    fetch: async (incoming) => {
      if (new URL(incoming.url).pathname !== '/wire/events/publish') {
        return new Response('not found', { status: 404 });
      }
      input.onRequest?.();
      if (input.mode === 'hang') await new Promise(() => undefined);
      // sleeps: the slow publisher the test needs: the response arrives later than the caller waits.
      if (input.mode === 'slow') await Bun.sleep(SLOW_PUBLISH_MS);
      const publication = request.parse(await incoming.json());
      if (input.mode === 'deliver' || input.mode === 'slow') {
        await appendFile(deliveries, `${JSON.stringify(publication)}\n`);
      }
      return Response.json(
        input.mode === 'fail'
          ? {
              ok: false,
              failure: 'transport',
              refusal: 'none',
              retryAfterMs: null,
              transportCause: 'no-connected-lane',
              detail: 'transport unavailable',
            }
          : {
              ok: true,
              failure: 'none',
              refusal: 'none',
              retryAfterMs: null,
              transportCause: null,
              detail: '',
            },
      );
    },
  });
  servers.push(server);
  return { socketPath, deliveries };
}

async function writeNodeProfile(input: {
  nodeRoot: string;
  stateRoot: string;
  socketPath?: string;
  timeoutMs?: number;
}): Promise<void> {
  const profileFile = hostAppsPlatformPaths({ targetRoot: input.nodeRoot }).profileFile;
  await mkdir(path.dirname(profileFile), { recursive: true });
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'production',
      stateRoot: input.stateRoot,
      releaseLifecycleTopic: TOPIC,
      ...(input.socketPath
        ? {
            releaseLifecycleTransport: {
              kind: 'stitchwire-events/v1',
              socketPath: input.socketPath,
              timeoutMs: input.timeoutMs ?? 1_000,
            },
          }
        : {}),
    })}\n`,
  );
}

async function runFixtureCli(input: {
  fixture: Awaited<ReturnType<typeof createReleaseFixture>>;
  nodeRoot: string;
  invocationId: string;
}): Promise<void> {
  const previousNodeRoot = Bun.env[NODE_ROOT_ENVIRONMENT];
  Bun.env[NODE_ROOT_ENVIRONMENT] = input.nodeRoot;
  try {
    await runReleaseEngineCli(
      boundReleaseProject({
        ...input.fixture.project,
        observation: {
          enabled: true,
          deploymentId: 'primary',
          environment: 'production',
        },
      }),
      input.fixture.publisherRoot,
      [
        'bootstrap',
        '--sha',
        input.fixture.sha,
        '--process-mode',
        'filesystem',
        '--runner-sha256',
        '0'.repeat(64),
        '--transport-run-id',
        `transport-${input.invocationId}`,
        '--invocation-id',
        input.invocationId,
        '--plan',
        JSON.stringify(fixtureReleasePlan),
      ],
    );
  } finally {
    if (previousNodeRoot === undefined) delete Bun.env[NODE_ROOT_ENVIRONMENT];
    else Bun.env[NODE_ROOT_ENVIRONMENT] = previousNodeRoot;
  }
}

describe('a transition arrives without asking', () => {
  test('binds the installed profile state and exact profile path into deferred cleanup', async () => {
    const fixture = await createReleaseFixture();
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'production',
      stateRoot: '/var/lib/stitchdevkit/apps',
    });
    const parsed = ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: fixture.sha,
      project: fixture.project,
    });

    const bound = bindReleaseOptionsToNodeProfile(
      parsed,
      profile,
      '/etc/stitchdevkit/apps.json',
    );

    expect(bound.nodeStateRoot).toBe(profile.stateRoot);
    expect(bound.nodeProfileFile).toBe('/etc/stitchdevkit/apps.json');
    const explicit = bindReleaseOptionsToNodeProfile(
      ReleaseOptionsSchema.parse({
        ...parsed,
        nodeStateRoot: '/owned/state',
        nodeProfileFile: '/owned/profile.json',
      }),
      profile,
      '/etc/stitchdevkit/apps.json',
    );
    expect(explicit.nodeStateRoot).toBe('/owned/state');
    expect(explicit.nodeProfileFile).toBe('/owned/profile.json');
  });

  test('keeps a failed stage and cleanup log as two coherent identities', () => {
    const terminalAt = '2026-08-26T02:53:53.111Z';
    const base = attempt({ status: 'running', transitionAt: terminalAt });
    const failed = ReleaseAttemptSchema.parse({
      ...base,
      status: 'failed',
      stage: 'verify',
      finishedAt: terminalAt,
      transitionOrdinal: 8,
      failureCount: 1,
      failureKind: 'Error',
      failureDetail: 'readiness probe failed',
      logArtifacts: [
        {
          status: 'capture-failed',
          invocationId: base.invocationId,
          attemptId: base.attemptId,
          sha: base.sha,
          stage: 'verify',
          transitionOrdinal: 7,
          reason: 'storage-unavailable',
          observedAt: terminalAt,
        },
        {
          status: 'capture-failed',
          invocationId: base.invocationId,
          attemptId: base.attemptId,
          sha: base.sha,
          stage: 'cleanup',
          transitionOrdinal: 8,
          reason: 'storage-unavailable',
          observedAt: terminalAt,
        },
      ],
    });

    const event = projectLifecycleEventFromAttempt(failed);
    expect(event?.payload).toMatchObject({
      state: 'failed',
      productionStage: 'verify',
      transitionOrdinal: 7,
      logArtifact: { stage: 'verify', transitionOrdinal: 7 },
      cleanupLogArtifact: { stage: 'cleanup', transitionOrdinal: 8 },
    });
  });

  test('the subscriber is handed the transition and the cursor to catch up from', async () => {
    const record = await journalRecord({
      status: 'running',
      transitionAt: '2026-08-26T02:53:10.570Z',
    });
    const delivered: ReleaseLifecycleNotification[] = [];
    const outcome = await deliverReleaseLifecycleNotification({
      notify: async (notification) => {
        delivered.push(notification);
      },
      topic: TOPIC,
      record,
    });
    expect(outcome).toEqual({ delivery: 'delivered', detail: null });
    const [notification] = delivered;
    expect(notification?.schema).toBe('release-lifecycle-change/v1');
    expect(notification?.topic).toBe(TOPIC);
    expect(notification?.state).toBe('running');
    expect(notification?.stage).toBe('build');
    expect(notification?.transitionOrdinal).toBe(3);
    expect(notification?.occurredAt).toBe('2026-08-26T02:53:10.570Z');
    /* The cursor is what makes this a notification rather than a replacement. */
    expect(notification?.ownerCursor).toBe(record.cursor);
    expect(notification?.identity).toEqual(OBSERVATION);
  });

  test('every state the run can reach is carried, not only the terminal one', async () => {
    const states: string[] = [];
    const statuses: Array<'running' | 'verified'> = ['running', 'verified'];
    for (const status of statuses) {
      const record = await journalRecord({
        status,
        transitionAt: '2026-08-26T02:53:10.570Z',
      });
      await deliverReleaseLifecycleNotification({
        notify: async (notification) => {
          states.push(notification.state);
        },
        topic: TOPIC,
        record,
      });
    }
    expect(states).toEqual(['running', 'verified']);
  });

  test('a node that declares no topic publishes nothing', async () => {
    const record = await journalRecord({
      status: 'running',
      transitionAt: '2026-08-26T02:53:10.570Z',
    });
    let called = 0;
    const outcome = await deliverReleaseLifecycleNotification({
      notify: async () => {
        called += 1;
      },
      topic: undefined,
      record,
    });
    expect(outcome.delivery).toBe('not-configured');
    expect(called).toBe(0);
  });

  test('a node with a topic and no transport publishes nothing and says so', async () => {
    const record = await journalRecord({
      status: 'running',
      transitionAt: '2026-08-26T02:53:10.570Z',
    });
    expect(
      await deliverReleaseLifecycleNotification({
        notify: undefined,
        topic: TOPIC,
        record,
      }),
    ).toEqual({ delivery: 'not-configured', detail: null });
  });

  test('a transport that throws is a failure the caller can read, not one it must obey', async () => {
    const record = await journalRecord({
      status: 'running',
      transitionAt: '2026-08-26T02:53:10.570Z',
    });
    const outcome = await deliverReleaseLifecycleNotification({
      notify: async () => {
        throw new Error('bus is down');
      },
      topic: TOPIC,
      record,
    });
    expect(outcome.delivery).toBe('failed');
    expect(outcome.detail).toContain('bus is down');
  });

  test('a transport that hangs is bounded and never holds the run', async () => {
    const record = await journalRecord({
      status: 'running',
      transitionAt: '2026-08-26T02:53:10.570Z',
    });
    const started = Date.now();
    const outcome = await deliverReleaseLifecycleNotification({
      notify: () => new Promise<void>(() => {}),
      topic: TOPIC,
      record,
      timeoutMs: 30,
    });
    expect(outcome.delivery).toBe('failed');
    expect(outcome.detail).toContain('timed out');
    /*
     * The budget this protects is absolute: a hung bus must cost a transition
     * a bounded moment, not a release. Generous against the 30ms asked for,
     * because a loaded machine is not a defect in the bound.
     */
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test('a journal record that is not a lifecycle transition is not published', async () => {
    const root = await tempRoot('devkit-notify-');
    const record = await appendObservationEvent(root, {
      eventId: `other-${randomUUID()}`,
      eventType: 'release.verified/v4',
      occurredAt: '2026-08-26T02:53:10.570Z',
      observation: OBSERVATION,
      invocationId: randomUUID(),
      attemptId: null,
      sha: 'a'.repeat(40),
      payload: { anything: true },
    });
    expect(projectReleaseLifecycleNotification({ topic: TOPIC, record })).toBe(null);
    expect(
      await deliverReleaseLifecycleNotification({
        notify: async () => {},
        topic: TOPIC,
        record,
      }),
    ).toEqual({ delivery: 'not-applicable', detail: null });
  });

  test('a write that produced no journal record publishes nothing', async () => {
    expect(
      await deliverReleaseLifecycleNotification({
        notify: async () => {},
        topic: TOPIC,
        record: null,
      }),
    ).toEqual({ delivery: 'not-applicable', detail: null });
  });

  test('the topic is a name in the node namespace and is checked as one', () => {
    for (const topic of ['node.release.lifecycle', 'node/release', 'node-release_v1']) {
      expect(ReleaseLifecycleTopicSchema.safeParse(topic).success).toBe(true);
    }
    for (const topic of ['', 'Node.Release', 'node..release', ' node.release', 'node.']) {
      expect(ReleaseLifecycleTopicSchema.safeParse(topic).success).toBe(false);
    }
  });

  test('the node declares its topic in its own profile, and none by default', () => {
    const withTopic = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'example',
      environment: 'production',
      stateRoot: '/var/lib/example',
      releaseLifecycleTopic: TOPIC,
    });
    expect(withTopic.releaseLifecycleTopic).toBe(TOPIC);
    const historical = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'example',
      environment: 'production',
      stateRoot: '/var/lib/example',
    });
    expect(historical.releaseLifecycleTopic).toBeUndefined();
    expect(() =>
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'example',
        environment: 'production',
        stateRoot: '/var/lib/example',
        releaseLifecycleTopic: 'Not A Topic',
      }),
    ).toThrow();
    expect(() =>
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'example',
        environment: 'production',
        stateRoot: '/var/lib/example',
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: '/run/stitchwire/agent.sock',
        },
      }),
    ).toThrow('requires a declared topic');
  });

  test('only a function is accepted as the transport', () => {
    expect(isReleaseLifecycleNotifier(async () => {})).toBe(true);
    for (const value of [null, undefined, 'topic', 42, {}]) {
      expect(isReleaseLifecycleNotifier(value)).toBe(false);
    }
  });

  test('a real run hands every transition over as it happens', async () => {
    const fixture = await createReleaseFixture();
    const delivered: ReleaseLifecycleNotification[] = [];
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        project: boundReleaseProject({
          ...fixture.project,
          observation: {
            enabled: true,
            deploymentId: 'primary',
            environment: 'production',
          },
        }),
        invocationId: '10000000-0000-4000-8000-0000000000a1',
        lifecycleTopic: TOPIC,
        lifecycleNotifier: async (notification: ReleaseLifecycleNotification) => {
          delivered.push(notification);
        },
      }),
    );
    /*
     * Every transition, in order, and each one before the next stage began —
     * which is the whole difference from reading the journal on a period.
     */
    expect(delivered.length).toBeGreaterThan(1);
    expect(delivered.at(-1)?.state).toBe('verified');
    expect(delivered.every((one) => one.topic === TOPIC)).toBe(true);
    const ordinals = delivered.map((one) => one.transitionOrdinal);
    expect(ordinals).toEqual([...ordinals].sort((left, right) => left - right));
    const page = await readObservationJournal({ runtimeRoot: fixture.runtimeRoot });
    if (page.status !== 'ok') throw new Error('Journal unreadable');
    /* One notification per lifecycle record, and the cursors are the journal's. */
    const cursors = page.records
      .filter((record) => record.eventType === 'release.lifecycle/v1')
      .map((record) => record.cursor);
    expect(delivered.map((one) => one.ownerCursor)).toEqual(cursors);
  }, 120_000);

  test('a transport that is down costs the run nothing and the journal nothing', async () => {
    const fixture = await createReleaseFixture();
    let attempts = 0;
    await runRelease(
      ReleaseOptionsSchema.parse({
        ...fixture.options,
        project: boundReleaseProject({
          ...fixture.project,
          observation: {
            enabled: true,
            deploymentId: 'primary',
            environment: 'production',
          },
        }),
        invocationId: '10000000-0000-4000-8000-0000000000a2',
        lifecycleTopic: TOPIC,
        lifecycleNotifier: async () => {
          attempts += 1;
          throw new Error('bus is down');
        },
      }),
    );
    expect(attempts).toBeGreaterThan(1);
    const page = await readObservationJournal({ runtimeRoot: fixture.runtimeRoot });
    if (page.status !== 'ok') throw new Error('Journal unreadable');
    const states = page.records
      .filter((record) => record.eventType === 'release.lifecycle/v1')
      .map((record) => z.object({ state: z.string() }).parse(record.payload).state);
    /* The run finished and the journal is complete; only the courtesy was lost. */
    expect(states.at(-1)).toBe('verified');
    expect(states.length).toBeGreaterThan(1);
  }, 120_000);

  test('the ordinary node runner binds its declared topic to StitchWire events', async () => {
    const fixture = await createReleaseFixture();
    const nodeRoot = path.join(fixture.root, 'node');
    const transport = await fakeStitchwire({ root: fixture.root, mode: 'deliver' });
    await writeNodeProfile({
      nodeRoot,
      stateRoot: path.join(nodeRoot, 'var/lib/stitchdevkit/apps'),
      socketPath: transport.socketPath,
    });

    await runFixtureCli({
      fixture,
      nodeRoot,
      invocationId: '10000000-0000-4000-8000-0000000000b1',
    });

    const notifications = (await readFile(transport.deliveries, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => z.object({ data: z.string() }).parse(JSON.parse(line)).data)
      .map((data) => ReleaseLifecycleNotificationSchema.parse(JSON.parse(data)));
    expect(notifications.length).toBeGreaterThan(1);
    expect(notifications.at(-1)?.state).toBe('verified');
    const page = await readObservationJournal({ runtimeRoot: fixture.runtimeRoot });
    if (page.status !== 'ok') throw new Error('Journal unreadable');
    const lifecycleCursors = page.records
      .filter((record) => record.eventType === 'release.lifecycle/v1')
      .map((record) => record.cursor);
    expect(notifications.map((notification) => notification.ownerCursor)).toEqual(
      lifecycleCursors,
    );
    const persistedAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(
        await readFile(
          path.join(fixture.runtimeRoot, 'state/runtime/attempt.json'),
          'utf8',
        ),
      ),
    );
    expect(persistedAttempt.lifecycleNotification).toEqual({
      delivery: 'delivered',
      detail: null,
    });
  }, 120_000);

  test('a declared topic without a node binding stays honest in the ordinary runner', async () => {
    const fixture = await createReleaseFixture();
    const nodeRoot = path.join(fixture.root, 'node');
    await writeNodeProfile({
      nodeRoot,
      stateRoot: path.join(nodeRoot, 'var/lib/stitchdevkit/apps'),
    });

    await runFixtureCli({
      fixture,
      nodeRoot,
      invocationId: '10000000-0000-4000-8000-0000000000b2',
    });
    const persistedAttempt = ReleaseAttemptSchema.parse(
      JSON.parse(
        await readFile(
          path.join(fixture.runtimeRoot, 'state/runtime/attempt.json'),
          'utf8',
        ),
      ),
    );
    expect(persistedAttempt.lifecycleNotification).toEqual({
      delivery: 'not-configured',
      detail: null,
    });
  }, 120_000);

  test('the node adapter bounds failures, overlaps and a new publisher boot', async () => {
    const root = await tempRoot('devkit-node-notifier-');
    const record = await journalRecord({
      status: 'running',
      transitionAt: '2026-08-26T02:53:10.570Z',
    });
    const notification = projectReleaseLifecycleNotification({ topic: TOPIC, record });
    if (!notification) throw new Error('Lifecycle notification was not projected');

    const failing = await fakeStitchwire({ root, mode: 'fail' });
    const failingBinding = createNodeReleaseLifecycleBinding(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'production',
        stateRoot: root,
        releaseLifecycleTopic: TOPIC,
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: failing.socketPath,
        },
      }),
    );
    if (!failingBinding.notifier) throw new Error('Failing binding is missing');
    await expect(failingBinding.notifier(notification)).rejects.toThrow(
      'transport/none: transport unavailable',
    );
    await failingBinding.close();

    let hangingCalls = 0;
    const hanging = await fakeStitchwire({
      root,
      mode: 'hang',
      onRequest: () => {
        hangingCalls += 1;
      },
    });
    const hangingBinding = createNodeReleaseLifecycleBinding(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'production',
        stateRoot: root,
        releaseLifecycleTopic: TOPIC,
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: hanging.socketPath,
        },
      }),
    );
    if (!hangingBinding.notifier) throw new Error('Hanging binding is missing');
    await expect(hangingBinding.notifier(notification)).rejects.toThrow(
      'timeout (unknown)',
    );
    await hangingBinding.close();

    const capacityBinding = createNodeReleaseLifecycleBinding(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'production',
        stateRoot: root,
        releaseLifecycleTopic: TOPIC,
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: hanging.socketPath,
          maxConcurrentNotifications: 1,
        },
      }),
    );
    if (!capacityBinding.notifier) throw new Error('Capacity binding is missing');
    const active = capacityBinding.notifier(notification);
    await expect(capacityBinding.notifier(notification)).rejects.toThrow(
      'capacity reached',
    );
    // This case closes an active transport call; queued cancellation has its own test.
    await until(() => hangingCalls === 2);
    await capacityBinding.close();
    await expect(active).rejects.toThrow('closed');

    const delivering = await fakeStitchwire({ root, mode: 'deliver' });
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'production',
      stateRoot: root,
      releaseLifecycleTopic: TOPIC,
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        socketPath: delivering.socketPath,
      },
    });
    const firstBoot = createNodeReleaseLifecycleBinding(profile);
    const concurrentBoot = createNodeReleaseLifecycleBinding(profile);
    if (!firstBoot.notifier || !concurrentBoot.notifier) {
      throw new Error('Configured binding is missing');
    }
    await Promise.all([
      firstBoot.notifier(notification),
      concurrentBoot.notifier(notification),
    ]);
    await firstBoot.close();
    await concurrentBoot.close();
    const secondBoot = createNodeReleaseLifecycleBinding(profile);
    if (!secondBoot.notifier) throw new Error('Recreated binding is missing');
    await secondBoot.notifier(notification);
    await secondBoot.close();
    const delivered = (await readFile(delivering.deliveries, 'utf8'))
      .trim()
      .split('\n')
      .map((line) =>
        z
          .object({ bootId: z.uuid(), seq: z.number().int().nonnegative() })
          .parse(JSON.parse(line)),
      );
    expect(delivered).toHaveLength(3);
    /* Failed and unknown attempts advanced 0..2 and are never replayed. */
    expect(delivered.map((entry) => entry.seq)).toEqual([3, 4, 5]);
    expect(new Set(delivered.map((entry) => entry.bootId)).size).toBe(1);
  }, 120_000);

  test('the library notifier publishes a bounded batch without child processes', async () => {
    const root = await tempRoot('devkit-node-notifier-');
    const transport = await fakeStitchwire({ root, mode: 'deliver' });
    const binding = createNodeReleaseLifecycleBinding(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'production',
        stateRoot: root,
        releaseLifecycleTopic: TOPIC,
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: transport.socketPath,
          maxConcurrentNotifications: 8,
        },
      }),
    );
    if (!binding.notifier) throw new Error('Configured binding is missing');
    const notification = projectReleaseLifecycleNotification({
      topic: TOPIC,
      record: await journalRecord({
        status: 'running',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    });
    if (!notification) throw new Error('Lifecycle notification was not projected');

    const spawn = spyOn(Bun, 'spawn');
    const startedAt = performance.now();
    await Promise.all(Array.from({ length: 8 }, () => binding.notifier?.(notification)));
    const elapsedMs = performance.now() - startedAt;
    await binding.close();
    console.log(
      JSON.stringify({
        libraryNotifierBenchmark: {
          notifications: 8,
          childProcesses: spawn.mock.calls.length,
          elapsedMs,
        },
      }),
    );

    /*
     * The spy is the proof: a notifier that shelled out would show eight calls
     * here, and zero says it did not. The elapsed bound below is not a second
     * proof of the same thing — it only catches an implementation that
     * serialises something unbounded, so it is set where no working one can
     * reach it. At a thousand milliseconds it was a wall clock competing with
     * the suite it runs inside, and it reddened a release for the load of its
     * own neighbours while proving nothing the spy had not already proved.
     */
    expect(spawn).toHaveBeenCalledTimes(0);
    expect(elapsedMs).toBeLessThan(15_000);
    expect(
      (await readFile(transport.deliveries, 'utf8')).trim().split('\n'),
    ).toHaveLength(8);
    spawn.mockRestore();
  });

  /*
   * The batch the node admits must be the batch it delivers. Publications are
   * serialized under the publisher lock, so the last one in a full batch waits
   * for every other; while the wait budget was one transport timeout, a batch of
   * eight failed with `node-state-lock-timeout` as soon as each publication took
   * an eighth of that timeout — a capacity granted by one line and denied by
   * another. It first showed up as a test that was green alone and red under the
   * load of its neighbours, which is exactly the shape that gets re-run instead
   * of read. Here the transport is deliberately slower than the budget used to
   * allow, so the case is decided by arithmetic and not by the machine.
   */
  test('a full batch is delivered even when each publication is slower than a share of the timeout', async () => {
    const root = await tempRoot('devkit-node-notifier-slow-');
    const transport = await fakeStitchwire({ root, mode: 'slow' });
    const admitted = 8;
    const binding = createNodeReleaseLifecycleBinding(
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'production',
        stateRoot: root,
        releaseLifecycleTopic: TOPIC,
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: transport.socketPath,
          timeoutMs: 1_000,
          maxConcurrentNotifications: admitted,
        },
      }),
    );
    if (!binding.notifier) throw new Error('Configured binding is missing');
    const notification = projectReleaseLifecycleNotification({
      topic: TOPIC,
      record: await journalRecord({
        status: 'running',
        transitionAt: '2026-08-26T02:53:10.570Z',
      }),
    });
    if (!notification) throw new Error('Lifecycle notification was not projected');

    /* Serialized, the batch needs 1600ms; one transport timeout is 1000ms. */
    expect(SLOW_PUBLISH_MS * admitted).toBeGreaterThan(1_000);
    const settled = await Promise.allSettled(
      Array.from({ length: admitted }, () => binding.notifier?.(notification)),
    );
    await binding.close();
    expect(settled.filter((entry) => entry.status === 'rejected')).toEqual([]);
    expect(
      (await readFile(transport.deliveries, 'utf8')).trim().split('\n'),
    ).toHaveLength(admitted);
  });

  test('the attempt records whether the transition was published', () => {
    const record = ReleaseAttemptSchema.parse({
      ...attempt({ status: 'verified', transitionAt: '2026-08-26T02:53:10.570Z' }),
      lifecycleNotification: { delivery: 'failed', detail: 'bus is down' },
    });
    expect(record.lifecycleNotification).toEqual({
      delivery: 'failed',
      detail: 'bus is down',
    });
    /* An attempt written before the field reads as the honest default. */
    const historical = z
      .looseObject({})
      .parse(attempt({ status: 'verified', transitionAt: '2026-08-26T02:53:10.570Z' }));
    delete historical.lifecycleNotification;
    expect(ReleaseAttemptSchema.parse(historical).lifecycleNotification).toEqual({
      delivery: 'not-configured',
      detail: null,
    });
  });
});
