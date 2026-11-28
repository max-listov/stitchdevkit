import { describe, expect, test } from 'bun:test';
import {
  createObservedTargetRegistry,
  listObservedTargets,
  type ObservedTargetListing,
  type ObservedTargetSighting,
  type RuntimeObservingAdapter,
} from '../src/runtime/target/observed-targets.ts';

/*
 * The half of the mechanism that did not exist. `external-close-review` has
 * always ACCEPTED an observationId and no published operation ever produced one,
 * so a target nobody declared had no address while the same node offered to read
 * its logs. These tests hold the two halves to each other.
 */

function unit(name: string, running: boolean): ObservedTargetSighting {
  return {
    identity: name,
    status: running ? 'running' : 'stopped',
    target: { kind: 'systemd', domain: 'system', osUid: null, unit: name },
  };
}

function listingAdapter(input: {
  listing: ObservedTargetListing;
  observe?: RuntimeObservingAdapter['observe'];
}): RuntimeObservingAdapter {
  return {
    listObserved: async () => input.listing,
    ...(input.observe ? { observe: input.observe } : {}),
  };
}

const runningIdentity = (targetIdentity: string) => ({
  nodeId: 'node',
  bootId: 'boot',
  targetIdentity,
  startToken: '42:invocation',
  managerInvocation: 'invocation',
});

describe('a node says what it sees, not only what it was told', () => {
  test('cancellation during a fulfilled async attribution cannot publish the last target', async () => {
    const controller = new AbortController();
    let recorded = 0;
    const registry = createObservedTargetRegistry();
    const record = registry.record.bind(registry);
    registry.record = (entry) => {
      recorded += 1;
      return record(entry);
    };
    await expect(
      listObservedTargets({
        adapters: {
          systemd: listingAdapter({
            listing: { status: 'listed', targets: [unit('example.service', false)] },
          }),
        },
        registry,
        nodeId: 'node',
        bootId: async () => 'boot',
        signal: controller.signal,
        attribute: async () => {
          controller.abort(new Error('cancelled-attribution'));
          return { status: 'unknown', product: null, provenance: [] };
        },
      }),
    ).rejects.toThrow('cancelled-attribution');
    expect(recorded).toBe(0);
  });

  test('cancellation while reading final boot identity cannot publish a page', async () => {
    const controller = new AbortController();
    await expect(
      listObservedTargets({
        adapters: {},
        registry: createObservedTargetRegistry(),
        nodeId: 'node',
        signal: controller.signal,
        bootId: async () => {
          controller.abort(new Error('cancelled-boot'));
          return 'boot';
        },
      }),
    ).rejects.toThrow('cancelled-boot');
  });
  test('a driver that cannot enumerate is named, and never answers an empty list', async () => {
    const page = await listObservedTargets({
      adapters: {
        /* Two shapes side by side: one driver that enumerates, one that does not. */
        systemd: listingAdapter({ listing: { status: 'listed', targets: [] } }),
        'macos-app': {},
      },
      registry: createObservedTargetRegistry(),
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });
    const macos = page.drivers.find((driver) => driver.kind === 'macos-app');
    /*
     * The distinction this whole page exists for: «this driver has not learnt to
     * enumerate» and «nothing is running here» are different facts, and a panel
     * drawing the second from the first shows an empty node that is full.
     */
    expect(macos).toEqual({
      status: 'unsupported',
      kind: 'macos-app',
      reason: 'the macos-app driver does not enumerate what it sees',
    });
  });

  test('a manager that answered badly is unavailable with its reason, not unsupported', async () => {
    const page = await listObservedTargets({
      adapters: {
        systemd: listingAdapter({
          listing: { status: 'unavailable', reason: 'systemctl could not list units' },
        }),
      },
      registry: createObservedTargetRegistry(),
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });
    expect(page.drivers[0]).toEqual({
      status: 'unavailable',
      kind: 'systemd',
      reason: 'systemctl could not list units',
    });
  });

  test('the id a listing hands out is the id a close review takes', async () => {
    const registry = createObservedTargetRegistry();
    const page = await listObservedTargets({
      adapters: {
        systemd: listingAdapter({
          listing: { status: 'listed', targets: [unit('live.service', true)] },
          observe: async ({ target }) => ({
            status: 'running',
            identity: runningIdentity(
              `systemd:system:-:${'unit' in target ? target.unit : '?'}`,
            ),
          }),
        }),
      },
      registry,
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });
    const listed = page.drivers[0];
    if (listed?.status !== 'listed') throw new Error('the driver listed');
    const observed = listed.targets[0];
    if (!observed) throw new Error('the target is listed');
    const resolved = await registry.read(observed.observationId);
    expect(resolved?.identity.targetIdentity).toBe('systemd:system:-:live.service');
    /* Borrowed, always: this node did not start it, and a close must not read
     * as ownership of something it merely found. */
    expect(resolved?.action.ownership).toBe('borrowed');
  });

  test('a target that is not running keeps its address and loses its close', async () => {
    const registry = createObservedTargetRegistry();
    const page = await listObservedTargets({
      adapters: {
        systemd: listingAdapter({
          listing: { status: 'listed', targets: [unit('idle.service', false)] },
        }),
      },
      registry,
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });
    const listed = page.drivers[0];
    if (listed?.status !== 'listed') throw new Error('the driver listed');
    const observed = listed.targets[0];
    if (!observed) throw new Error('the target is listed');
    /* An identity is evidence of one run; a stopped target has none, so the
     * close path refuses — while the log of that same target is still readable. */
    expect(await registry.read(observed.observationId)).toBeNull();
    expect(registry.resolve(observed.observationId)?.targetId).toBe('idle.service');
  });

  test('what the manager answers outranks what the table said', async () => {
    const page = await listObservedTargets({
      adapters: {
        systemd: listingAdapter({
          /* The table was read a moment earlier; the manager was asked now. */
          listing: { status: 'listed', targets: [unit('racing.service', true)] },
          observe: async () => ({ status: 'stopped', identity: null }),
        }),
      },
      registry: createObservedTargetRegistry(),
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });
    const listed = page.drivers[0];
    if (listed?.status !== 'listed') throw new Error('the driver listed');
    expect(listed.targets[0]?.status).toBe('stopped');
  });

  test('an observation expires, because an id that outlives its run renames the target', async () => {
    let at = new Date('2026-09-22T07:00:00Z');
    const registry = createObservedTargetRegistry({ ttlMs: 60_000, now: () => at });
    const page = await listObservedTargets({
      adapters: {
        systemd: listingAdapter({
          listing: { status: 'listed', targets: [unit('live.service', true)] },
          observe: async () => ({
            status: 'running',
            identity: runningIdentity('systemd:system:-:live.service'),
          }),
        }),
      },
      registry,
      nodeId: 'node',
      bootId: async () => 'boot',
      signal: AbortSignal.timeout(5_000),
    });
    const listed = page.drivers[0];
    if (listed?.status !== 'listed') throw new Error('the driver listed');
    const observationId = listed.targets[0]?.observationId ?? '';
    expect(await registry.read(observationId)).not.toBeNull();
    at = new Date('2026-09-22T07:02:00Z');
    expect(await registry.read(observationId)).toBeNull();
  });
});
