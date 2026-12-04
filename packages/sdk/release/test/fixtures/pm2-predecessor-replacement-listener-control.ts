import { expect } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../../test/fixtures/until.ts';
import { causeText } from './pm2-predecessor-replacement-controls.ts';
import {
  activeRoot,
  failedActivation,
  pm2,
  replacementFixture,
} from './pm2-predecessor-replacement-state.ts';

/**
 * How long the after-stop probe waits for the test to take the released port, the engine's
 * deadline for that probe above it, and the ceiling for reaching the after-stop probe itself
 * while stopping predecessor waves under heavy node load.
 */
const OCCUPY_WAIT_MS = 30_000;
const OCCUPY_PROBE_TIMEOUT_MS = 45_000;
const REACH_AFTER_STOP_TIMEOUT_MS = 120_000;

/** Flatten nested cause lines onto one bounded line so the outer failure never drops the activation cause. */
function causeSummary(value: unknown): string {
  const lines = causeText(value)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const joined = [...new Set(lines)].join(' | ');
  return joined.length > 400 ? `${joined.slice(0, 397)}...` : joined;
}

/** When the after-stop probe was reached, the port taken and the wait given up (ms since the epoch). */
async function afterStopMarkers(stateRoot: string): Promise<string> {
  const times = await Promise.all(
    ['after-stop-reached', 'after-stop-occupied', 'after-stop-gave-up'].map(
      async (name) => {
        const file = Bun.file(path.join(stateRoot, name));
        if (!(await file.exists())) return `${name}=absent`;
        return `${name}=${(await file.text()) || 'present'}`;
      },
    ),
  );
  return `after-stop markers: ${times.join(', ')}, now=${Date.now()}`;
}

export async function survivingListener(extraControls?: Record<string, unknown>) {
  const f = await replacementFixture({ probeTimeoutMs: OCCUPY_PROBE_TIMEOUT_MS });
  let holder: ReturnType<typeof Bun.serve> | undefined;
  const controller = new AbortController();
  const port = Number(await readFile(path.join(f.stateRoot, 'backend-port'), 'utf8'));
  try {
    const request = await f.capture();
    /*
     * The released port is taken inside the after-stop probe, which runs between the two port
     * checks of the replacement: the probe waits until the listener is there, so the second check
     * sees it however slow the node is.
     */
    await f.controls({ occupyAfterStop: { waitMs: OCCUPY_WAIT_MS }, ...extraControls });
    const reached = path.join(f.stateRoot, 'after-stop-reached');
    /*
     * The probe counts its wait from when it is reached, and so does this side: the path to the
     * probe (stopping dependent waves, capture, before-stop, stop, the first port check) can take
     * longer than the probe's own timeout on a loaded node. Abort the wait the instant activation
     * settles so an earlier refusal is surfaced immediately with its own cause instead of hanging
     * until timeout and masking the activation error.
     */
    const activation = failedActivation(f.options(f.fixed, [request])).finally(() => {
      controller.abort();
    });
    const occupancy = until(
      () => controller.signal.aborted || Bun.file(reached).exists(),
      REACH_AFTER_STOP_TIMEOUT_MS,
      'The replacement never reached its after-stop probe',
    ).then(async () => {
      if (controller.signal.aborted && !(await Bun.file(reached).exists())) return;
      await until(
        async () => {
          if (controller.signal.aborted) return true;
          try {
            holder = Bun.serve({
              hostname: '127.0.0.1',
              port,
              fetch: () => new Response('foreign listener'),
            });
            await writeFile(
              path.join(f.stateRoot, 'after-stop-occupied'),
              String(Date.now()),
            );
            return true;
          } catch (cause) {
            if (cause instanceof Error && 'code' in cause && cause.code === 'EADDRINUSE')
              return false;
            throw cause;
          }
        },
        OCCUPY_WAIT_MS,
        'Foreign listener did not occupy the released predecessor port',
      );
    });
    // Awaiting the controlled occupancy prevents an unhandled rejection while activation runs.
    const outcome = await Promise.allSettled([activation, occupancy]);
    const failures = outcome.flatMap((settled) =>
      settled.status === 'rejected' ? [settled.reason] : [],
    );
    if (outcome[0].status === 'fulfilled') {
      const activationCause = causeText(outcome[0].value.failure);
      if (failures.length > 0) {
        throw new AggregateError(
          [
            new Error(`Activation failed with: ${activationCause}`, {
              cause: outcome[0].value.failure,
            }),
            ...failures,
          ],
          'the activation or the occupation of its port failed',
        );
      }
      if (!activationCause.includes('pm2-predecessor-replacement-port-still-listening')) {
        throw new Error(
          `Activation failed before occupied-port refusal: ${activationCause}`,
          { cause: outcome[0].value.failure },
        );
      }
    } else if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'the activation or the occupation of its port failed',
      );
    }
    if (outcome[0].status !== 'fulfilled')
      throw new Error('unreachable: activation settled');
    expect(holder).toBeDefined();
    expect(causeText(outcome[0].value.failure)).toContain(
      'pm2-predecessor-replacement-port-still-listening',
    );
    expect(outcome[0].value.failure.result.progress?.candidateStart).toBe(
      'not-attempted',
    );
    expect(await activeRoot(f.old)).toBe(f.old.releaseRoot);
    console.log('NATIVE_PM2_SURVIVING_LISTENER_REFUSED');
  } catch (cause) {
    const summary = causeSummary(cause);
    throw new Error(
      `Occupied predecessor port control failed; ${await afterStopMarkers(f.stateRoot)}${summary ? `; ${summary}` : ''}`,
      {
        cause,
      },
    );
  } finally {
    controller.abort();
    holder?.stop(true);
    await pm2(['delete', 'all'], f.old.releaseRoot);
  }
}
