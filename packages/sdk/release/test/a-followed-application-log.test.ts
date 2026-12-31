import { describe, expect, test } from 'bun:test';
import { appendFile } from 'node:fs/promises';
import { serviceBindingLimitsFromDescriptor } from '@stitchwire/client';
import { createHandler } from 'stitchkit/server';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { HostAppsLogSlice } from '../src/host-apps/contract-events.ts';
import { followHostAppsLog } from '../src/host-apps/log-follow.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import { LOG_FOLLOW_STREAM_LIMITS } from '../src/log-follow/policy.ts';
import { createLogSubscriptions } from '../src/log-follow/subscriptions.ts';
import { HOST_APPS_LOG_FOLLOW } from '../src/node/observation/contract.ts';
import { nodeObservationDeclaration } from '../src/node/observation/declaration.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import { followHostAppsLogs } from '../src/node/observation/wire-client.ts';
import { residentNodeObservationService } from '../src/node/resident/node-observation-service.ts';
import { RUNTIME_OWNER_DESCRIPTOR } from '../src/runtime/owner/owner-descriptor.ts';
import { releasedApplication } from './fixtures/released-application.ts';
import {
  replayedServiceStream,
  serviceStreamBlock,
} from './fixtures/replayed-service-stream.ts';

const tempRoot = temporaryRoots();

/** A node with one released application that writes a file, and a count of the slices read of it. */
async function node() {
  const { catalogFile, logFile, release } = await releasedApplication(
    await tempRoot('devkit-followed-app-'),
  );
  const operator = createHostAppsOperator({ catalogFile });
  let reads = 0;
  const logSlice: typeof operator.logSlice = async (...asked) => {
    reads += 1;
    return await operator.logSlice(...asked);
  };
  return { logSlice, logFile, release, reads: () => reads };
}

async function slice(
  frames: AsyncIterator<HostAppsLogSlice>,
): Promise<HostAppsLogSlice & { status: 'ok' }> {
  const step = await frames.next();
  if (step.done || step.value.status !== 'ok')
    throw new Error(`expected a slice, got ${JSON.stringify(step.value)}`);
  return step.value;
}

describe('a followed application log', () => {
  test('is read when the application writes, and goes on from the last cursor', async () => {
    const { logSlice, logFile, reads } = await node();
    const left = new AbortController();
    const asked = { logSlice, target: 'alpha/web', lines: 100 };
    const frames = followHostAppsLog({ ...asked, signal: left.signal });
    expect((await slice(frames)).lines).toEqual(['one', 'two']);
    const next = slice(frames);
    await until(() => reads() === 2);
    // sleeps: a window in which nothing may be read; a poll of any second-long period falls in it.
    await Bun.sleep(1_300);
    expect(reads()).toBe(2);
    await appendFile(logFile, 'three\n');
    const { cursor, lines } = await next;
    expect(lines).toEqual(['three']);
    left.abort();
    await appendFile(logFile, 'while away\n');
    const again = followHostAppsLog({
      ...asked,
      cursor,
      signal: AbortSignal.timeout(60_000),
    });
    expect((await slice(again)).lines).toEqual(['while away']);
    await again.return(undefined);
  });

  test('a new release of a quiet application ends the reading with a gap', async () => {
    const { logSlice, release } = await node();
    const frames = followHostAppsLog({
      logSlice,
      target: 'alpha/web',
      lines: 100,
      signal: AbortSignal.timeout(60_000),
    });
    await slice(frames);
    const next = frames.next();
    await release('b'.repeat(40));
    expect((await next).value).toEqual({
      schema: 'host-apps-log-slice/v1',
      status: 'gap',
      reason: 'identity-changed',
    });
    expect((await frames.next()).done).toBe(true);
  });

  test('a target the node does not have is the only frame', async () => {
    const { logSlice } = await node();
    const frames: HostAppsLogSlice[] = [];
    for await (const said of followHostAppsLog({
      logSlice,
      target: 'nothing/here',
      lines: 100,
      signal: AbortSignal.timeout(60_000),
    }))
      frames.push(said);
    expect(frames.map((said) => said.status)).toEqual(['unavailable']);
  });
});

describe('the subscription as the node serves it', () => {
  const notAsked = (): never => {
    throw new Error('only the log is asked here');
  };

  test('a request with no caller behind it is refused, because it could not be counted', async () => {
    const { logSlice } = await node();
    const handler = createHandler({
      services: [
        residentNodeObservationService({
          processRequest: Object.assign(notAsked, { metrics: notAsked }),
          worktree: {
            observe: notAsked,
            open: () => ({}),
            watched: () => 0,
            close: async () => {},
          },
          logs: createLogSubscriptions(),
          logSlice,
        }),
      ],
    });
    const response = await handler(
      new Request('http://example.invalid/v1/node-observation/host-apps-log-follow', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: crypto.randomUUID(), target: 'alpha/web' }),
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('LOG_FOLLOW_UNAVAILABLE');
  });

  test('a consumer names the application and receives its slices', async () => {
    const expired = { schema: 'host-apps-log-slice/v1', status: 'expired' };
    const { transport, calls } = replayedServiceStream([
      serviceStreamBlock({ type: 'data', data: expired }),
      serviceStreamBlock({ type: 'end' }),
    ]);
    const received: unknown[] = [];
    const { frames } = followHostAppsLogs({
      client: transport,
      target: 'node-alpha',
      app: 'alpha/web',
    });
    for await (const said of frames) received.push(said);
    expect(received).toEqual([expired]);
    expect(calls).toMatchObject([
      { to: 'node-alpha', source: { operation: HOST_APPS_LOG_FOLLOW } },
    ]);
  });

  test('the declaration lets both services ask for the streams their descriptors name', () => {
    for (const descriptor of [NODE_OBSERVATION_DESCRIPTOR, RUNTIME_OWNER_DESCRIPTOR])
      expect(serviceBindingLimitsFromDescriptor(descriptor).streamLimits).toEqual({
        ...LOG_FOLLOW_STREAM_LIMITS,
      });
    expect(
      NODE_OBSERVATION_DESCRIPTOR.operations.find(({ id }) => id === HOST_APPS_LOG_FOLLOW)
        ?.response,
    ).toEqual({ kind: 'stream', lifetimeMs: LOG_FOLLOW_STREAM_LIMITS.lifetimeMs });
    expect(
      nodeObservationDeclaration({
        descriptorPath: '/srv/services/observation.descriptor.json',
        socketPath: '/run/node.sock',
        nodeId: 'node-alpha',
        callers: ['node-alpha'],
      }).binding.streamLimits,
    ).toEqual({ ...LOG_FOLLOW_STREAM_LIMITS });
  });
});
