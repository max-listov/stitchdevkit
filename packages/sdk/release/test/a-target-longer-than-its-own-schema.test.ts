import { describe, expect, test } from 'bun:test';
import {
  createObservedTargetRegistry,
  listObservedTargets,
  OBSERVED_DETAIL_MAX,
  OBSERVED_TARGET_PAGE_MAX,
  type ObservedTargetSighting,
  observedTargetDetail,
  type RuntimeObservingAdapter,
} from '../src/runtime/target/observed-targets.ts';

/*
 * One target that cannot describe itself used to take the node with it.
 *
 * Reported from a production node: about one round in three answered `observed-targets` with a
 * single 400 — `detail: Too big` — and two hundred and thirteen live targets vanished
 * behind it. The node's own schema refused the node's own answer, the ZodError left the
 * handler, and a consumer read the whole node as unreachable while the link was fine.
 *
 * These tests hold both halves: a detail past the bound is published, collapsed, rather
 * than thrown; and a sighting that fails for any other reason falls out BY NAME while
 * the rest of the listing survives.
 */

function unit(name: string, detail?: string): ObservedTargetSighting {
  return {
    identity: name,
    status: 'stopped',
    ...(detail === undefined ? {} : { detail }),
    target: { kind: 'systemd', domain: 'system', osUid: null, unit: name },
  };
}

function adapter(input: {
  targets: readonly ObservedTargetSighting[];
  observe?: RuntimeObservingAdapter['observe'];
}): RuntimeObservingAdapter {
  return {
    listObserved: async () => ({ status: 'listed', targets: input.targets }),
    ...(input.observe ? { observe: input.observe } : {}),
  };
}

const page = async (adapters: Record<string, RuntimeObservingAdapter>) =>
  listObservedTargets({
    adapters,
    registry: createObservedTargetRegistry(),
    nodeId: 'node',
    bootId: async () => 'boot',
    signal: AbortSignal.timeout(5_000),
  });

const listedDriver = async (adapters: Record<string, RuntimeObservingAdapter>) => {
  const answer = await page(adapters);
  const driver = answer.drivers[0];
  if (driver?.status !== 'listed') throw new Error('the driver listed');
  return driver;
};

describe('a target longer than its own schema does not take the node with it', () => {
  test('a detail past the bound is listed collapsed, and the node keeps answering', async () => {
    const driver = await listedDriver({
      systemd: adapter({
        targets: [unit('verbose.service', 'x'.repeat(OBSERVED_DETAIL_MAX + 400))],
      }),
    });
    /* The target is present — that is the whole point — and its detail fits. */
    expect(driver.targets).toHaveLength(1);
    expect(driver.targets[0]?.detail).toHaveLength(OBSERVED_DETAIL_MAX);
    expect(driver.targets[0]?.detail?.endsWith('…')).toBe(true);
    /* Nothing was refused: a long description is not a failure any more. */
    expect(driver.refused).toBeUndefined();
  });

  test('a detail at the bound is untouched, so the collapse cannot fire early', async () => {
    const exact = 'y'.repeat(OBSERVED_DETAIL_MAX);
    const driver = await listedDriver({
      systemd: adapter({ targets: [unit('exact.service', exact)] }),
    });
    expect(driver.targets[0]?.detail).toBe(exact);
  });

  test('whitespace is collapsed and an empty detail becomes nothing, not an empty string', async () => {
    /* The schema takes `null` or a string; `''` would pass `max` and say nothing. */
    expect(observedTargetDetail('   ')).toBeUndefined();
    expect(observedTargetDetail('two   words\n')).toBe('two words');
    const driver = await listedDriver({
      systemd: adapter({ targets: [unit('blank.service', '  \n ')] }),
    });
    expect(driver.targets[0]?.detail).toBeNull();
  });

  test('a hundred rounds of varying detail lengths produce no refusal at all', async () => {
    for (let round = 0; round < 100; round += 1) {
      /* The reported symptom was intermittent: the length changed between rounds. */
      const length = (round * 37) % (OBSERVED_DETAIL_MAX * 2);
      const driver = await listedDriver({
        systemd: adapter({ targets: [unit('varying.service', 'z'.repeat(length))] }),
      });
      expect(driver.targets).toHaveLength(1);
      expect(driver.refused).toBeUndefined();
    }
  });

  test('negative control: one sighting that throws is named, and the rest are listed', async () => {
    const driver = await listedDriver({
      systemd: adapter({
        targets: [
          { ...unit('first.service'), status: 'running' },
          { ...unit('poisoned.service'), status: 'running' },
          { ...unit('third.service'), status: 'running' },
        ],
        observe: async ({ target }) => {
          if ('unit' in target && target.unit === 'poisoned.service')
            throw new Error('the manager refused inspect\nand said more below');
          return { status: 'stopped', identity: null };
        },
      }),
    });
    /* The two healthy targets are still here; before this they were not. */
    expect(driver.targets.map((target) => target.identity)).toEqual([
      'first.service',
      'third.service',
    ]);
    expect(driver.refused).toEqual([
      { identity: 'poisoned.service', reason: 'the manager refused inspect' },
    ]);
  });

  test('a sighting the schema refuses is named as unnamed rather than quoted', async () => {
    /* An empty identity is itself a reason to refuse, so the refusal cannot quote
     * it: quoting would throw inside the refusal and take the node a second time. */
    const driver = await listedDriver({
      systemd: adapter({ targets: [unit(''), unit('sound.service')] }),
    });
    expect(driver.targets.map((target) => target.identity)).toEqual(['sound.service']);
    expect(driver.refused?.[0]?.identity).toBe('a sighting the driver did not name');
    expect(driver.refused?.[0]?.reason.length).toBeGreaterThan(0);
  });

  test('a driver that sees more targets than fit on a page names the ones past it', async () => {
    const targets = Array.from({ length: OBSERVED_TARGET_PAGE_MAX + 2 }, (_, index) =>
      unit(`unit-${index}.service`),
    );
    const driver = await listedDriver({ systemd: adapter({ targets }) });
    /* A node with more services than the page holds was the same node-wide 400:
     * the array bound is on the page schema, so everybody lost the listing. */
    expect(driver.targets).toHaveLength(OBSERVED_TARGET_PAGE_MAX);
    expect(driver.refused).toHaveLength(2);
    expect(driver.refused?.[0]?.identity).toBe(
      `unit-${OBSERVED_TARGET_PAGE_MAX}.service`,
    );
    expect(driver.refused?.[0]?.reason).toContain('past the page');
  });

  test('a refusal in one driver leaves the other drivers whole', async () => {
    const answer = await page({
      container: adapter({
        targets: [{ ...unit('broken'), status: 'running' }],
        observe: async () => {
          throw new Error('the engine is down');
        },
      }),
      systemd: adapter({ targets: [unit('fine.service')] }),
    });
    const [container, systemd] = answer.drivers;
    if (container?.status !== 'listed' || systemd?.status !== 'listed')
      throw new Error('both drivers listed');
    expect(container.targets).toHaveLength(0);
    expect(container.refused).toHaveLength(1);
    expect(systemd.targets).toHaveLength(1);
    expect(systemd.refused).toBeUndefined();
  });
});
