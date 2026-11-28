import { describe, expect, test } from 'bun:test';
import { readbackBudgetMs } from '../src/adapters/systemd-observation.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';

/* Typed rather than asserted: the discriminant has to survive the literal. */
function stateProbe(timeoutMs: number): ManagedBootProbe {
  return { kind: 'application-state', timeoutMs };
}

const probe = stateProbe(5_000);

/**
 * A process that has not answered yet has not failed.
 *
 * `systemctl restart` returns as soon as the unit is active, and `Type=simple`
 * makes that the moment the fork succeeds — not the moment the process is
 * readable. The snapshot is built from the process's own environment, so in that
 * window there is nothing to read and the binding check saw an absent snapshot
 * as "not online".
 *
 * Measured on a live node, twice in a row for a build that was healthy both
 * times: the rollback began 15ms after `systemctl` returned, the application
 * logged its first line 85ms later and was serving 250ms after that. What
 * decided green from red was how fast the *previous* instance had stopped — the
 * same code, the same build, a different race.
 */
describe('the readback waits on what the project declared', () => {
  test('the budget is the declared boot probe timeout', () => {
    const processes = {
      api: { boot: { launcher: '/bin/bun', probe } },
    };

    expect(readbackBudgetMs(processes, ['api'])).toBe(5_000);
  });

  /* The longest declared budget among the processes actually restarted. */
  test('several restarted processes wait for the slowest declared budget', () => {
    const processes = {
      api: { boot: { launcher: '/bin/bun', probe } },
      worker: {
        boot: {
          launcher: '/bin/bun',
          probe: stateProbe(12_000),
        },
      },
    };

    expect(readbackBudgetMs(processes, ['api', 'worker'])).toBe(12_000);
  });

  /* A process nobody restarted contributes nothing: it should already be readable. */
  test('a process that was not restarted does not lend its budget', () => {
    const processes = {
      api: { boot: { launcher: '/bin/bun', probe } },
      worker: {
        boot: {
          launcher: '/bin/bun',
          probe: stateProbe(30_000),
        },
      },
    };

    expect(readbackBudgetMs(processes, ['api'])).toBe(5_000);
  });

  /**
   * No declared probe, no budget. Inventing one would be a guess about somebody
   * else's application, made in the one place where guessing costs a rollback.
   */
  test('a process with no declared probe gets no waiting budget', () => {
    expect(readbackBudgetMs({ api: {} }, ['api'])).toBe(0);
    expect(readbackBudgetMs({}, [])).toBe(0);
  });
});
