/*
 * What the switch adds to a request, told apart from what the node took from everything at once.
 *
 * A request through the switch is slow for one of two reasons: the switch held it, or the node did
 * not run anything for a while — the test's own process, the target that lives in it, the kernel's
 * loopback, the scheduler under a neighbour's load. Its duration alone cannot say which, and a
 * bound judged on it alone reddens on a node that stalls. So beside the clients through the switch
 * a reference loop sends the same request straight to the same target from the same process, all
 * the time, and a request through the switch is charged only with what the direct path did not
 * suffer in the same window: its duration less the longest time one direct request was held inside
 * that window. A node that stops everything holds both paths, and the switch is charged nothing; a
 * switch that holds its requests while the direct path flows is charged the hold.
 */

/** A request as a span of the test process's clock (`performance.now()`), in milliseconds. */
export interface RequestSpan {
  readonly startedAt: number;
  readonly ms: number;
}

/** A request through the switch, with what the node and the switch each took of it. */
export interface ChargedRequest extends RequestSpan {
  /** The longest time one direct request was held inside this request's window. */
  readonly nodeMs: number;
  /** What is left of the request's duration: the time only the path through the switch lost. */
  readonly switchMs: number;
}

export interface DirectReference {
  /** Stops the loop and returns what the direct path saw. */
  stop(): Promise<{
    ok: number;
    bad: number;
    errors: Record<string, number>;
    slowestMs: number;
    /** The direct requests that took at least `REFERENCE_FLOOR_MS`. */
    held: RequestSpan[];
  }>;
}

/**
 * A direct request shorter than this is not kept. It could excuse at most this much of a request
 * through the switch, so leaving it out only makes the charge stricter by that, and it keeps a run
 * of hundreds of thousands of fast requests from being held in memory.
 */
const REFERENCE_FLOOR_MS = 10;

/**
 * One closed loop of `POST` straight to `url`, the target the switch forwards to. Its requests
 * carry no `x-id`, so the target does not count them among the requests that went through the
 * switch. One request is always in flight, so a stall of the node lands in one of them.
 */
export function directReference(url: string): DirectReference {
  let running = true;
  let ok = 0;
  let bad = 0;
  let slowestMs = 0;
  const errors: Record<string, number> = {};
  const held: RequestSpan[] = [];
  const loop = (async () => {
    while (running) {
      const startedAt = performance.now();
      let failure: string | null = null;
      try {
        const response = await fetch(url, { method: 'POST', body: 'order' });
        const body = await response.text();
        if (response.status !== 200 || body !== 'A')
          failure = `${response.status} ${body.length}`;
      } catch (error) {
        failure = String(error);
      }
      const ms = performance.now() - startedAt;
      slowestMs = Math.max(slowestMs, ms);
      if (ms >= REFERENCE_FLOOR_MS) held.push({ startedAt, ms });
      if (failure === null) ok++;
      else {
        bad++;
        errors[failure] = (errors[failure] ?? 0) + 1;
      }
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      return { ok, bad, errors, slowestMs: Math.round(slowestMs), held };
    },
  };
}

/** How long `inner` was in flight inside the window of `outer`. */
function overlapMs(outer: RequestSpan, inner: RequestSpan): number {
  const from = Math.max(outer.startedAt, inner.startedAt);
  const to = Math.min(outer.startedAt + outer.ms, inner.startedAt + inner.ms);
  return Math.max(0, to - from);
}

/**
 * Each request through the switch charged with what the direct path did not suffer in its window:
 * its duration less the longest overlap of one held direct request with it. Two stalls at the same
 * moment, one of the node and one of the switch, cannot be told apart and are charged to the node;
 * a stall of the switch at any other moment is charged in full.
 */
export function chargedToTheSwitch(
  switched: readonly RequestSpan[],
  held: readonly RequestSpan[],
): ChargedRequest[] {
  return switched.map((request) => {
    const nodeMs = Math.round(
      held.reduce((longest, direct) => Math.max(longest, overlapMs(request, direct)), 0),
    );
    return { ...request, nodeMs, switchMs: request.ms - nodeMs };
  });
}
