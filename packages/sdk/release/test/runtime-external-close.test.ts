import { expect, test } from 'bun:test';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import { createRuntimeExternalCloseOwner } from '../src/runtime/target/external-close.ts';

function fixture() {
  const definition = RuntimeDefinitionSchema.parse({
    schema: 'runtime-definition/v1',
    id: 'fixture',
    revision: 1,
    label: 'Fixture',
    actions: [
      {
        id: 'service',
        target: {
          kind: 'systemd',
          domain: 'system',
          osUid: null,
          unit: 'fixture.service',
        },
        role: 'primary',
        ownership: 'borrowed',
        desired: 'stopped',
        readiness: { kind: 'adapter', state: 'active', timeoutMs: 1000 },
      },
    ],
    edges: [],
    maxParallel: 1,
  });
  const action = definition.actions[0];
  if (!action) throw new Error('fixture action missing');
  let time = 0;
  let observationDelay = 0;
  let stops = 0;
  let startedAt: string | null = '2026-09-30T01:00:00.000Z';
  let startToken = 'birth';
  const owner = createRuntimeExternalCloseOwner({
    now: () => new Date(time),
    ttlMs: 100,
    observe: async () => {
      time += observationDelay;
      return {
        targetId: 'fixture',
        action,
        identity: {
          nodeId: 'node-fixture',
          bootId: 'boot',
          targetIdentity: 'fixture',
          startToken,
          managerInvocation: 'invocation',
          startedAt,
        },
      };
    },
    driver: {
      async observe() {
        return { status: 'stopped', identity: null };
      },
      async start() {
        return { status: 'failed', identity: null, reason: 'not used' };
      },
      async stop() {
        stops += 1;
        return { status: 'stopped', reason: null };
      },
    },
  });
  const review = async () => {
    const result = await owner.review('fixture', 'observation');
    if (result.status !== 'reviewed') throw new Error('expected review');
    return result.intent.intentId;
  };
  return {
    owner,
    review,
    stops: () => stops,
    startTime: (value: string | null) => {
      startedAt = value;
    },
    birth: (value: string) => {
      startToken = value;
    },
    advance: (ms: number) => {
      time += ms;
    },
    delay: (ms: number) => {
      observationDelay = ms;
    },
  };
}

test('expiry is inclusive, revokes target resolution and never stops', async () => {
  const node = fixture();
  const intent = await node.review();
  node.advance(100);
  expect((await node.owner.close(intent, false)).status).toBe('stale-intent');
  expect(node.owner.target(intent)).toBeNull();
  expect((await node.owner.close(intent, false)).status).toBe('not-found');
  expect(node.stops()).toBe(0);
});

test('start-time availability does not revoke an exact birth-fenced close', async () => {
  const node = fixture();
  const intent = await node.review();
  node.startTime(null);
  expect((await node.owner.close(intent, false)).status).toBe('closed');
  expect(node.stops()).toBe(1);
});

test('a new birth still revokes close even when its start time is unchanged', async () => {
  const node = fixture();
  const intent = await node.review();
  node.birth('new-birth');
  expect((await node.owner.close(intent, false)).status).toBe('identity-changed');
  expect(node.stops()).toBe(0);
});

test('an intent expiring while the real observation is read cannot stop', async () => {
  const node = fixture();
  const intent = await node.review();
  node.delay(100);
  expect((await node.owner.close(intent, false)).status).toBe('stale-intent');
  expect(node.stops()).toBe(0);
});

test('retention is bounded for both live intents and consumed tombstones', async () => {
  for (const consumed of [false, true]) {
    const node = fixture();
    const oldest = await node.review();
    if (consumed) expect((await node.owner.close(oldest, false)).status).toBe('closed');
    for (let i = 0; i < 1024; i += 1) await node.review();
    expect(node.owner.target(oldest)).toBeNull();
    expect((await node.owner.close(oldest, false)).status).toBe('not-found');
    expect(node.stops()).toBe(consumed ? 1 : 0);
    const current = await node.review();
    expect(node.owner.target(current)).toBe('fixture');
    node.advance(100);
    expect(node.owner.target(current)).toBeNull();
  }
});
