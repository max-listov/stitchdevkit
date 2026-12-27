import { describe, expect, test } from 'bun:test';
import type { ModuleFailure, PageWalk } from '../src/desktop-dev/vite-graph.ts';
import {
  afterPageRestart,
  failureKey,
  INITIAL_PAGE_WATCH,
  initialViteWatch,
  judgeProbe,
  judgeWalk,
  VITE_WATCH_LIMITS,
  type ViteRestartVerdict,
  type ViteWatchPorts,
  watchVite,
} from '../src/desktop-dev/vite-watch.ts';

const HEALTHY: PageWalk = { complete: true, modules: 400, failures: [] };
const OUTDATED: ModuleFailure = {
  path: '/node_modules/.vite/deps/pkg.js',
  kind: 'outdated',
  answer: '504 Outdated Optimize Dep',
};
const STALE_RES: ModuleFailure = {
  path: '/src/panel.tsx',
  kind: 'stale-resolution',
  answer: '200 text/html; panel.ts exists',
};
const STALE_MOD: ModuleFailure = {
  path: '/src/panel.tsx',
  kind: 'stale-module',
  answer: '200 stale module: missing export(s) newHelper',
};
const CODE_ERR: ModuleFailure = {
  path: '/src/broken.tsx',
  kind: 'code',
  answer: '500 Internal Server Error',
};

interface SimulationScenario {
  readonly answer?: (
    generation: number,
    sinceStartMs: number,
  ) => { readonly answered: boolean; readonly tookMs: number };
  readonly walk?: (generation: number, sinceStartMs: number) => PageWalk;
  readonly walkDurationMs?: number;
  readonly gate?: (now: number) => string | null;
  readonly cpu?: (generation: number, sinceStartMs: number) => number | null;
  readonly fairShare?: number;
  readonly asksForCore?: (sinceStartMs: number) => boolean;
  readonly horizonMs: number;
}

function simulate(scenario: SimulationScenario) {
  let now = 0;
  let generation = 0;
  let generationStartedAt = 0;
  const restarts: Array<ViteRestartVerdict & { readonly at: number }> = [];
  const logs: string[] = [];
  const sealEvents: string[] = [];
  const abort = new AbortController();

  const answerFn = scenario.answer ?? (() => ({ answered: true, tookMs: 10 }));
  const walkFn = scenario.walk ?? (() => HEALTHY);
  const gateFn = scenario.gate ?? (() => null);
  const cpuFn = scenario.cpu ?? (() => 0);

  const ports: ViteWatchPorts = {
    now: () => now,
    async sleep(ms) {
      now += ms;
      if (now >= scenario.horizonMs) abort.abort();
    },
    async probe(timeoutMs) {
      const reply = answerFn(generation, now - generationStartedAt);
      now += Math.min(reply.tookMs, timeoutMs);
      if (now >= scenario.horizonMs) abort.abort();
      return reply.answered && reply.tookMs <= timeoutMs;
    },
    cpuShare: () => cpuFn(generation, now - generationStartedAt),
    ...(scenario.fairShare === undefined
      ? {}
      : { fairShare: () => scenario.fairShare ?? 1 }),
    asksForCore: () => scenario.asksForCore?.(now - generationStartedAt) ?? false,
    async walk() {
      now += scenario.walkDurationMs ?? 1_500;
      return walkFn(generation, now - generationStartedAt);
    },
    gate: () => {
      const refusal = gateFn(now);
      if (refusal === null) sealEvents.push('sealed');
      return refusal;
    },
    releaseGate: () => {
      sealEvents.push(`lifted:${now}`);
    },
    async restart(verdict) {
      restarts.push({ ...verdict, at: now });
      sealEvents.push(`restart:${now}`);
      now += 5_000;
      generation += 1;
      generationStartedAt = now;
    },
    log: (message) => logs.push(message),
  };

  return {
    restarts,
    logs,
    sealEvents,
    run: () => watchVite(ports, VITE_WATCH_LIMITS, abort.signal),
  };
}

describe('silence counted strictly from firstUnansweredAt and cpuShare propagated', () => {
  test('long walkPage duration does NOT inflate silence into a false restart', () => {
    // Vite answered at t=0, then walkPage took 87 s. First unanswered probe starts at t=87_000.
    let state = judgeProbe(initialViteWatch(0), true, 0, 50, VITE_WATCH_LIMITS).state;
    // Three unanswered 30 s probes after the 87 s walk finish at t=177_000 (90 s of actual silence, NOT 177 s!).
    let result = judgeProbe(state, false, 87_000, 117_000, VITE_WATCH_LIMITS);
    state = result.state;
    expect(result.verdict).toEqual({ kind: 'waiting', silentMs: 30_000 });
    result = judgeProbe(state, false, 117_000, 147_000, VITE_WATCH_LIMITS);
    state = result.state;
    expect(result.verdict).toEqual({ kind: 'waiting', silentMs: 60_000 });
    result = judgeProbe(state, false, 147_000, 177_000, VITE_WATCH_LIMITS);
    state = result.state;
    expect(result.verdict).toEqual({ kind: 'waiting', silentMs: 90_000 });

    // Negative control: fourth unanswered probe reaches 120_000 ms of real silence -> triggers restart!
    result = judgeProbe(state, false, 177_000, 207_000, VITE_WATCH_LIMITS);
    expect(result.verdict).toEqual({
      kind: 'restart',
      silentMs: 120_000,
      unansweredProbes: 4,
      limitMs: 120_000,
    });
  });

  test('slow walk (87 s) followed by transient 90 s silence triggers ZERO restarts in full simulation', async () => {
    const { restarts, run } = simulate({
      walkDurationMs: 87_000,
      answer: (gen, since) =>
        gen === 0 && since >= 87_000 && since < 177_000
          ? { answered: false, tookMs: Number.POSITIVE_INFINITY }
          : { answered: true, tookMs: 10 },
      horizonMs: 600_000,
    });
    await run();
    expect(restarts).toHaveLength(0);
  });

  test('genuine silence restarts once, carries cpuShare on verdict, and busy CPU defers until ceiling', async () => {
    const idleRun = simulate({
      answer: (gen, since) =>
        gen === 0 && since >= 30_000
          ? { answered: false, tookMs: Number.POSITIVE_INFINITY }
          : { answered: true, tookMs: 10 },
      cpu: () => 0.03,
      horizonMs: 1_200_000,
    });
    await idleRun.run();
    expect(idleRun.restarts).toHaveLength(1);
    const first = idleRun.restarts[0];
    expect(first?.cause).toBe('silent');
    if (first?.cause === 'silent') {
      expect(first.cpuShare).toBe(0.03);
      expect(first.silentMs).toBeGreaterThanOrEqual(VITE_WATCH_LIMITS.silenceLimitMs);
    }

    // Busy process (>= busyShare) is spared during temporary silence and restarted only at maxSilenceLimitMs.
    const busyRun = simulate({
      answer: (gen, since) =>
        gen === 0 && since >= 30_000
          ? { answered: false, tookMs: Number.POSITIVE_INFINITY }
          : { answered: true, tookMs: 10 },
      cpu: () => 0.65,
      horizonMs: 1_800_000,
    });
    await busyRun.run();
    expect(busyRun.restarts).toHaveLength(1);
    const ceilingVerdict = busyRun.restarts[0];
    expect(ceilingVerdict?.cause).toBe('silent');
    if (ceilingVerdict?.cause === 'silent') {
      expect(ceilingVerdict.silentMs).toBeGreaterThanOrEqual(
        VITE_WATCH_LIMITS.maxSilenceLimitMs,
      );
      expect(ceilingVerdict.cpuShare).toBe(0.65);
    }
  });
});

describe('a Vite that waits for a core is told from one that hangs', () => {
  const NEVER = { answered: false, tookMs: Number.POSITIVE_INFINITY };
  /* 16 cores and a load average of 105, as on the machine where a warming Vite was killed. */
  const LOADED = 16 / 105;
  const restartsOf = async (scenario: Omit<SimulationScenario, 'answer'>) => {
    const sim = simulate({ ...scenario, answer: () => NEVER });
    await sim.run();
    return sim;
  };

  test('a few per cent of a core on a loaded machine is work, and it is left to finish', async () => {
    const sim = await restartsOf({
      cpu: () => 0.05,
      fairShare: LOADED,
      horizonMs: 3_600_000,
    });
    expect(sim.restarts).toEqual([]);
    expect(sim.logs).toContain(
      'silent for 120 s and working, 5.0 % of a core since the last question on a machine that has 15.2 % of a core per process: no restart yet, ceiling 3937 s',
    );
  });

  test('one that gets no processor time is restarted at the usual limit, loaded machine or not', async () => {
    for (const fairShare of [1, LOADED]) {
      const { restarts } = await restartsOf({
        cpu: () => 0,
        fairShare,
        horizonMs: 200_000,
      });
      expect(restarts.map(({ at }) => at)).toEqual([120_000]);
    }
  });

  test('below that share it is spared while it stands in the run queue, and not while it sleeps', async () => {
    const thin = { cpu: () => 0.004, fairShare: LOADED, horizonMs: 1_200_000 };
    /* Seen ready at every other look: a warming Vite also waits for its files. */
    const ready = (since: number) => Math.floor(since / 30_000) % 2 === 0;
    expect((await restartsOf({ ...thin, asksForCore: ready })).restarts).toEqual([]);
    expect((await restartsOf(thin)).restarts[0]?.at).toBe(120_000);
    /* `ps` of Linux counts whole seconds, so what little it got may read as nothing. */
    const unread = { ...thin, cpu: () => 0, asksForCore: ready };
    expect((await restartsOf(unread)).restarts).toEqual([]);
    /* On a free machine a process that asks for a core gets it, so its share speaks for itself. */
    const free = await restartsOf({
      cpu: () => 0.004,
      asksForCore: () => true,
      horizonMs: 200_000,
    });
    expect(free.restarts.map(({ at }) => at)).toEqual([120_000]);
  });

  test('one that spins on a whole core meets the usual ceiling under load too', async () => {
    const { restarts } = await restartsOf({
      cpu: () => 1,
      fairShare: LOADED,
      horizonMs: 700_000,
    });
    expect(restarts.map(({ at }) => at)).toEqual([600_000]);
  });

  test('an unknown share alone restarts nothing before the ceiling', async () => {
    const { restarts, logs } = await restartsOf({ cpu: () => null, horizonMs: 700_000 });
    expect(restarts.map(({ at }) => at)).toEqual([600_000]);
    expect(logs.some((line) => line.includes('its share of a core is not known'))).toBe(
      true,
    );
  });
});

describe('stale-module recovery & broken-page anti-loop keyed by kind:path', () => {
  test('failureKey separates different failure kinds on the same path while holding repeats of the same kind', () => {
    expect(failureKey([STALE_RES])).toBe('stale-resolution:/src/panel.tsx');
    expect(failureKey([STALE_MOD])).toBe('stale-module:/src/panel.tsx');
    expect(failureKey([STALE_RES])).not.toBe(failureKey([STALE_MOD]));

    // Restarting for stale-resolution on /src/panel.tsx holds another stale-resolution,
    // but a later stale-module on /src/panel.tsx is allowed to trigger recovery!
    let page = INITIAL_PAGE_WATCH;
    page = afterPageRestart(page, [STALE_RES]);
    const repeatRes1 = judgeWalk(
      page,
      { complete: true, modules: 10, failures: [STALE_RES] },
      100_000,
      VITE_WATCH_LIMITS,
    );
    const repeatRes2 = judgeWalk(
      repeatRes1.state,
      { complete: true, modules: 10, failures: [STALE_RES] },
      200_000,
      VITE_WATCH_LIMITS,
    );
    expect(repeatRes2.verdict.kind).toBe('held');

    // Switching to stale-module on the same path is NOT held.
    const mod1 = judgeWalk(
      repeatRes2.state,
      { complete: true, modules: 10, failures: [STALE_MOD] },
      300_000,
      VITE_WATCH_LIMITS,
    );
    const mod2 = judgeWalk(
      mod1.state,
      { complete: true, modules: 10, failures: [STALE_MOD] },
      400_000,
      VITE_WATCH_LIMITS,
    );
    expect(mod2.verdict.kind).toBe('restart');
  });

  test('stale-module triggers gated broken-page restart and code-only failures never restart', async () => {
    const gateClosedUntil = 300_000;
    const staleRun = simulate({
      walk: (gen, since) =>
        gen === 0 && since >= 60_000
          ? { complete: true, modules: 100, failures: [STALE_MOD, CODE_ERR] }
          : HEALTHY,
      gate: (now) => (now < gateClosedUntil ? 'DEV_RESTART_WORK_ACTIVE: task-1' : null),
      horizonMs: 900_000,
    });
    await staleRun.run();
    expect(staleRun.restarts).toHaveLength(1);
    const verdict = staleRun.restarts[0];
    expect(verdict?.cause).toBe('broken-page');
    expect(verdict?.at).toBeGreaterThanOrEqual(gateClosedUntil);
    if (verdict?.cause === 'broken-page') {
      expect(verdict.failures).toEqual([STALE_MOD]);
    }
    expect(staleRun.sealEvents[0]).toBe('sealed');
    expect(staleRun.sealEvents.some((entry) => entry.startsWith('lifted:'))).toBe(true);

    // Code-only error logs once and never restarts.
    const codeRun = simulate({
      walk: () => ({ complete: true, modules: 100, failures: [CODE_ERR] }),
      horizonMs: 600_000,
    });
    await codeRun.run();
    expect(codeRun.restarts).toHaveLength(0);
    expect(
      codeRun.logs.filter((line) => line.includes('fails on its code')),
    ).toHaveLength(1);

    // Unhealed outdated module restarts once and then holds.
    const heldRun = simulate({
      walk: () => ({ complete: true, modules: 100, failures: [OUTDATED] }),
      horizonMs: 900_000,
    });
    await heldRun.run();
    expect(heldRun.restarts).toHaveLength(1);
    expect(heldRun.logs.some((line) => line.includes('no repeat restart'))).toBe(true);
  });

  test('aborting while waiting in ports.gate skips restart and releases the gate seal cleanly', async () => {
    const abort = new AbortController();
    let now = 0;
    let restartCalls = 0;
    let releaseCalls = 0;
    let sleepAfterGate = false;
    let gateEntered = false;
    const ports: ViteWatchPorts = {
      now: () => now,
      async sleep(ms) {
        if (gateEntered) sleepAfterGate = true;
        now += ms;
      },
      async probe() {
        now += 45_000;
        return false;
      },
      cpuShare: () => 0,
      walk: async () => HEALTHY,
      async gate() {
        gateEntered = true;
        abort.abort();
        return null;
      },
      releaseGate() {
        releaseCalls += 1;
      },
      async restart() {
        restartCalls += 1;
      },
      log: () => undefined,
    };

    await watchVite(ports, VITE_WATCH_LIMITS, abort.signal);
    expect(gateEntered).toBe(true);
    expect(restartCalls).toBe(0);
    expect(releaseCalls).toBe(1);
    expect(sleepAfterGate).toBe(false);
  });
});

describe('a step of the watch that fails is retried, never the end of the supervision', () => {
  test('a CPU share that cannot be read is an unknown, and the watch goes on', async () => {
    let reads = 0;
    const sim = simulate({
      horizonMs: 300_000,
      cpu: () => {
        reads += 1;
        if (reads <= 3) throw new Error('CommandBoundError: command-timeout-exceeded');
        return 0;
      },
    });
    await sim.run();
    expect(sim.restarts).toEqual([]);
    expect(reads).toBeGreaterThan(10);
    expect(
      sim.logs.filter((line) => line.includes('watch step cpu-share failed')),
    ).toEqual([
      'watch step cpu-share failed (1 in a row): Error: CommandBoundError: command-timeout-exceeded; read as unknown',
      'watch step cpu-share failed (2 in a row): Error: CommandBoundError: command-timeout-exceeded; read as unknown',
    ]);
  });

  test('a step that always fails waits longer each time and says so once per doubling', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const logs: string[] = [];
    const failures: number[] = [];
    const abort = new AbortController();
    const horizonMs = 3 * 60 * 60 * 1_000;
    const ports: ViteWatchPorts = {
      now: () => now,
      async sleep(ms) {
        sleeps.push(ms);
        now += ms;
        if (now >= horizonMs) abort.abort();
      },
      probe: async () => true,
      cpuShare: () => 0,
      walk: async () => {
        throw new Error('ps -axo pid=,ppid= did not answer in 5000 ms');
      },
      gate: () => null,
      releaseGate: () => undefined,
      restart: async () => undefined,
      log: (message) => logs.push(message),
      stepFailed: (failure) => failures.push(failure.retryInMs),
    };
    await watchVite(ports, VITE_WATCH_LIMITS, abort.signal);
    expect(failures.slice(0, 7)).toEqual([
      15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000,
    ]);
    expect(sleeps.filter((ms) => ms > VITE_WATCH_LIMITS.probeIntervalMs)).toEqual(
      failures.filter((ms) => ms > VITE_WATCH_LIMITS.probeIntervalMs),
    );
    /* Three hours of a step failing every attempt: 40 attempts, a line on the 1st, 2nd, 4th, 8th, 16th and 32nd. */
    expect(failures).toHaveLength(40);
    expect(logs).toHaveLength(6);
    expect(logs[0]).toBe(
      'watch step watch failed (1 in a row): Error: ps -axo pid=,ppid= did not answer in 5000 ms; retry in 15 s',
    );
  });
});
