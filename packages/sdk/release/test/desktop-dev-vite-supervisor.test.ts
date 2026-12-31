import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { createDevEventJournal, readDevFacts } from '../src/desktop-dev/events.ts';
import {
  createTreeCpuShareMeter,
  DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS,
  descendantsOfAll,
  frozenTree,
  httpAnswers,
  httpProbeDevServer,
  parseProcessTreeCpu,
} from '../src/desktop-dev/vite-probe.ts';
import { startViteSupervisor } from '../src/desktop-dev/vite-supervisor.ts';
import { parseCpuTimeMs } from '../src/system/ps-time.ts';

const tempRoot = temporaryRoots();

async function freeUnusedPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe('3-state httpProbeDevServer over real loopback TCP', () => {
  test('distinguishes answered (including slow response), silent (timeout), and refused (closed port)', async () => {
    expect(DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS).toBe(10_000);

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/slow') {
          // sleeps: simulates a loaded dev server answering slower than a tight threshold.
          await Bun.sleep(80);
          return new Response('ok', { status: 200 });
        }
        if (pathname === '/hang') {
          // sleeps: intentionally outlives the caller's short probe timeout to trigger silent state.
          await Bun.sleep(5_000);
          return new Response('too late', { status: 200 });
        }
        return new Response('fast', { status: 204 });
      },
    });

    try {
      const base = `http://127.0.0.1:${server.port}`;

      // Positive control: slow response within timeout -> answered with status & elapsedMs.
      const slow = await httpProbeDevServer(`${base}/slow`, 2_000);
      expect(slow.status).toBe('answered');
      if (slow.status === 'answered') {
        expect(slow.httpStatus).toBe(200);
        expect(slow.elapsedMs).toBeGreaterThanOrEqual(50);
      }

      // Positive control: hung response past timeout -> silent.
      const silent = await httpProbeDevServer(`${base}/hang`, 120);
      expect(silent.status).toBe('silent');

      // Aborting caller signal stops a long-timeout probe promptly as silent.
      const abort = new AbortController();
      const pendingProbe = httpProbeDevServer(`${base}/hang`, 30_000, {
        signal: abort.signal,
      });
      abort.abort();
      const aborted = await pendingProbe;
      expect(aborted.status).toBe('silent');
      expect(aborted.elapsedMs).toBeLessThan(2_000);

      // Positive control: closed loopback port -> refused.
      const closedPort = await freeUnusedPort();
      const refused = await httpProbeDevServer(`http://127.0.0.1:${closedPort}/`, 2_000);
      expect(refused.status).toBe('refused');

      // Boolean convenience wrapper agrees with answered vs non-answered.
      expect(await httpAnswers(`${base}/fast`, 2_000)).toBe(true);
      expect(await httpAnswers(`http://127.0.0.1:${closedPort}/`, 2_000)).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});

describe('cumulative process-tree CPU share meter (macOS & Linux formats)', () => {
  test('parseCpuTimeMs handles macOS MM:SS.cc and Linux HH:MM:SS formats', () => {
    expect(parseCpuTimeMs('01:23.45')).toBe(83_450);
    expect(parseCpuTimeMs('00:01:23')).toBe(83_000);
    expect(parseCpuTimeMs('1-02:03:04')).toBe(((24 + 2) * 3600 + 3 * 60 + 4) * 1_000);
    expect(parseCpuTimeMs('invalid')).toBeNull();
  });

  test('parseProcessTreeCpu and createTreeCpuShareMeter aggregate spawned workers and clamp exited workers to 0', async () => {
    const ps1 = [
      '  100    1 00:00:01',
      '  101  100 00:00:02',
      '  102  101 00:00:03',
      '  999    1 01:00:00',
    ].join('\n');
    const map1 = parseProcessTreeCpu(ps1, 100);
    expect([...map1.entries()]).toEqual([
      [100, 1_000],
      [101, 2_000],
      [102, 3_000],
    ]);

    // Worker 102 exits, worker 103 spawns with 500ms CPU, leader 100 grows by 200ms over 1000ms wall time.
    const samples: Array<ReadonlyMap<number, number> | null> = [
      new Map([
        [100, 1_000],
        [101, 2_000],
        [102, 3_000],
      ]),
      new Map([
        [100, 1_200],
        [101, 2_000],
        [103, 500],
      ]),
      // Even if a PID reports slightly lower CPU than its high-water mark, delta clamps to 0.
      new Map([
        [100, 1_100],
        [101, 2_000],
      ]),
    ];
    let clock = 0;
    const meter = createTreeCpuShareMeter(
      async () => samples.shift() ?? null,
      () => clock,
    );
    expect(await meter.sample()).toBeNull(); // baseline reading
    clock += 1_000;
    expect(await meter.sample()).toBeCloseTo(0.7, 5); // (200 + 500) / 1000 = 0.7 (worker 102 exit is NOT negative!)
    clock += 1_000;
    expect(await meter.sample()).toBe(0); // clamped negative delta

    // Reset clears high-water map for a new generation.
    meter.reset();
    expect(await meter.sample()).toBeNull();
  });

  test('frozenTree iteratively freezes newly forked descendants until fixed point', async () => {
    const signals: Array<[readonly number[], string]> = [];
    let call = 0;
    const tree = await frozenTree(10, [], {
      descendantsOf: async () => {
        call += 1;
        return call === 1 ? [11, 12] : [11, 12, 13];
      },
      signal: (pids, signal) => {
        signals.push([pids, signal]);
      },
    });
    expect(tree).toEqual([10, 11, 12, 13]);
    expect(signals).toEqual([
      [[10], 'SIGSTOP'],
      [[11, 12], 'SIGSTOP'],
      [[13], 'SIGSTOP'],
    ]);
    expect(Array.isArray(await descendantsOfAll([process.pid]))).toBe(true);

    // If descendantsOf throws mid-freeze, every already-stopped PID receives SIGCONT before rethrowing.
    const thawSignals: Array<[readonly number[], string]> = [];
    let failCall = 0;
    await expect(
      frozenTree(20, [], {
        descendantsOf: async () => {
          failCall += 1;
          if (failCall === 1) return [21, 22];
          throw new Error('ps unavailable');
        },
        signal: (pids, signal) => {
          thawSignals.push([pids, signal]);
        },
      }),
    ).rejects.toThrow('ps unavailable');
    expect(thawSignals).toEqual([
      [[20], 'SIGSTOP'],
      [[21, 22], 'SIGSTOP'],
      [[20, 21, 22], 'SIGCONT'],
    ]);
  });
});

describe('startViteSupervisor end-to-end supervision in live process', () => {
  /*
   * On a desktop stand of a loaded machine `ps` took longer than its five seconds, the CPU read of
   * the watch threw, the supervision exited 1 and the whole stand restarted with every window. Here
   * every process table read is out of time: the watch reads the share as unknown and goes on, Vite
   * keeps serving, and a stop that cannot read the tree still ends Vite through its own pid.
   */
  test('Vite exiting by itself still ends the supervision with its own code', async () => {
    const root = await tempRoot('desktop-dev-vite-exit-');
    const serverScript = path.join(root, 'fake-vite.ts');
    await writeFile(serverScript, 'process.exit(3);\n');
    const logs: string[] = [];
    const supervisor = startViteSupervisor({
      command: [process.execPath, serverScript],
      cwd: root,
      env: { ...Bun.env },
      url: `http://127.0.0.1:${await freeUnusedPort()}/`,
      limits: {
        probeIntervalMs: 30,
        probeTimeoutMs: 200,
        silenceLimitMs: 10_000,
        minUnansweredProbes: 3,
        maxSilenceLimitMs: 30_000,
        walkIntervalMs: 60_000,
        brokenLimitMs: 80,
        busyShare: 0.1,
      },
      journal: createDevEventJournal(path.join(root, 'events')),
      captureDir: path.join(root, 'captures'),
      sampleSeconds: 1,
      gate: () => null,
      releaseGate: () => undefined,
      log: (message) => logs.push(message),
      captureStack: async () => 'synthetic-sample',
    });
    expect(await supervisor.done).toBe(3);
    expect(logs.some((line) => /exited code=3 .*the supervision exits/u.test(line))).toBe(
      true,
    );
  });

  test('a process table that never answers in time stops neither the watch nor the stop', async () => {
    const root = await tempRoot('desktop-dev-vite-ps-');
    const eventsDir = path.join(root, 'events');
    const port = await freeUnusedPort();
    const url = `http://127.0.0.1:${port}/`;
    const serverScript = path.join(root, 'fake-vite.ts');
    await writeFile(
      serverScript,
      [
        `const server = Bun.serve({ port: ${port}, hostname: '127.0.0.1', fetch: () => new Response('ok') });`,
        'process.on("SIGTERM", () => { server.stop(true); process.exit(0); });',
      ].join('\n'),
    );
    /* The real `ps` sometimes answers within any short bound, and a failure in a row then starts over. */
    const silentTools = path.join(root, 'bin');
    await mkdir(silentTools);
    await writeFileExactMode(path.join(silentTools, 'ps'), '#!/bin/sh\nexec sleep 60\n', {
      mode: 0o755,
    });
    const logs: string[] = [];
    const supervisor = startViteSupervisor({
      command: [process.execPath, serverScript],
      cwd: root,
      env: { ...Bun.env, PATH: `${silentTools}:${Bun.env.PATH}` },
      url,
      limits: {
        probeIntervalMs: 30,
        probeTimeoutMs: 500,
        silenceLimitMs: 10_000,
        minUnansweredProbes: 3,
        maxSilenceLimitMs: 30_000,
        walkIntervalMs: 60_000,
        brokenLimitMs: 80,
        busyShare: 0.1,
        processTableTimeoutMs: 50,
      },
      journal: createDevEventJournal(eventsDir),
      captureDir: path.join(root, 'captures'),
      sampleSeconds: 1,
      gate: () => null,
      releaseGate: () => undefined,
      log: (message) => logs.push(message),
      captureStack: async () => 'synthetic-sample',
      walkPorts: {
        get: async () => ({
          status: 200,
          statusText: 'OK',
          contentType: 'text/html',
          etag: null,
          body: '<p>no modules</p>',
        }),
        exists: () => true,
        statDisk: async () => ({ size: 1, mtimeMs: 1_000 }),
        readDisk: async () => '',
        now: () => 10_000,
      },
    });
    let settled: number | null = null;
    void supervisor.done.then((code) => {
      settled = code;
    });
    const vitePid = async () => {
      const started = logs.find((line) => line.startsWith('vite started pid='));
      return Number(started?.match(/pid=(\d+)/u)?.[1]);
    };
    try {
      await until(
        () =>
          logs.filter((line) => line.includes('watch step cpu-share failed')).length >= 3,
      );
      expect(settled).toBeNull();
      expect(await httpAnswers(url, 500)).toBe(true);
    } finally {
      await supervisor.stop();
    }
    expect(await supervisor.done).toBe(0);
    expect(
      logs.some((line) => line.includes('the vite process tree could not be read')),
    ).toBe(true);
    const pid = await vitePid();
    expect(isProcessRunning(pid)).toBe(false);
    expect(logs.some((line) => line.startsWith('watch failed'))).toBe(false);
    const eventFiles = await readdir(eventsDir);
    const { facts } = readDevFacts(
      (await readFile(path.join(eventsDir, eventFiles[0] ?? ''), 'utf8')).split('\n'),
    );
    expect(
      facts.filter((fact) => fact.code === 'DEV_VITE_WATCH_STEP_FAILED').length,
    ).toBeGreaterThanOrEqual(4);
  });

  test('restarts a broken-page server with stale-module, clears cache, records metrics, and stops cleanly', async () => {
    const root = await tempRoot('desktop-dev-vite-sup-');
    const eventsDir = path.join(root, 'events');
    const captureDir = path.join(root, 'captures');
    const markerFile = path.join(root, 'restarts.txt');
    const srcDir = path.join(root, 'src');
    await mkdir(srcDir, { recursive: true });
    await writeFile(path.join(srcDir, 'entry.ts'), 'export const fresh = 1;\n');

    const port = await freeUnusedPort();
    const url = `http://127.0.0.1:${port}/`;
    const serverScript = path.join(root, 'fake-vite.ts');
    await writeFile(
      serverScript,
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(markerFile)}, \`\${process.pid}\\n\`);`,
        `const server = Bun.serve({ port: ${port}, hostname: '127.0.0.1', fetch: () => new Response('ok') });`,
        'process.on("SIGTERM", () => { server.stop(true); process.exit(0); });',
      ].join('\n'),
    );

    const logs: string[] = [];
    const journal = createDevEventJournal(eventsDir);
    let walkCalls = 0;
    const supervisor = startViteSupervisor({
      command: [process.execPath, serverScript],
      cwd: root,
      env: { ...Bun.env },
      url,
      limits: {
        probeIntervalMs: 40,
        probeTimeoutMs: 500,
        silenceLimitMs: 10_000,
        minUnansweredProbes: 3,
        maxSilenceLimitMs: 30_000,
        walkIntervalMs: 40,
        brokenLimitMs: 80,
        busyShare: 0.1,
      },
      journal,
      captureDir,
      sampleSeconds: 1,
      gate: () => null,
      releaseGate: () => undefined,
      log: (message) => logs.push(message),
      captureStack: async () => 'synthetic-sample',
      walkPorts: {
        async get(target) {
          walkCalls += 1;
          const { pathname } = new URL(target);
          if (pathname === '/') {
            return {
              status: 200,
              statusText: 'OK',
              contentType: 'text/html',
              etag: null,
              body: '<script type="module" src="/src/entry.ts"></script>',
            };
          }
          // Serve stale body during generation 1, then healthy body after restart!
          const restartsText = await Bun.file(markerFile)
            .text()
            .catch(() => '');
          const generations = restartsText.trim().split('\n').filter(Boolean).length;
          return {
            status: 200,
            statusText: 'OK',
            contentType: 'text/javascript',
            etag: `"gen-${generations}"`,
            body:
              generations <= 1
                ? 'export const oldOnly = 1;\n'
                : 'export const fresh = 1;\n',
          };
        },
        exists: () => true,
        statDisk: async () => ({ size: 24, mtimeMs: 1_000 }),
        readDisk: async () => 'export const fresh = 1;\n',
        now: () => 10_000,
      },
    });

    try {
      await until(async () => {
        const text = await Bun.file(markerFile)
          .text()
          .catch(() => '');
        return text.trim().split('\n').filter(Boolean).length >= 2;
      });
      await until(() => walkCalls >= 4);
    } finally {
      await supervisor.stop();
    }

    expect(await supervisor.done).toBe(0);
    const eventFiles = await readdir(eventsDir);
    const rawEvents = await readFile(path.join(eventsDir, eventFiles[0] ?? ''), 'utf8');
    const { facts } = readDevFacts(rawEvents.split('\n'));
    const brokenFact = facts.find((fact) => fact.code === 'DEV_VITE_PAGE_BROKEN');
    expect(brokenFact).toBeDefined();
    expect(brokenFact?.metrics.staleModule).toBe(1);
    expect(logs.some((line) => line.includes('stale-module'))).toBe(true);
  });

  test('restarts a silent Vite and records cpuShare in log and DEV_VITE_SILENT.metrics', async () => {
    const root = await tempRoot('desktop-dev-vite-silent-');
    const eventsDir = path.join(root, 'events');
    const captureDir = path.join(root, 'captures');
    const startsFile = path.join(root, 'starts.txt');
    const envDumpFile = path.join(root, 'env.txt');
    const port = await freeUnusedPort();
    const url = `http://127.0.0.1:${port}/`;
    const silentScript = path.join(root, 'silent-vite.ts');
    // Process never binds the port (refused = unanswered), triggering silent restart.
    await writeFile(
      silentScript,
      [
        'import { appendFileSync, writeFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(startsFile)}, \`\${process.pid}\\n\`);`,
        `writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify({ inspect: process.env.BUN_INSPECT_CONNECT_TO ?? null }));`,
        'process.on("SIGTERM", () => process.exit(0));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const logs: string[] = [];
    const journal = createDevEventJournal(eventsDir);
    const supervisor = startViteSupervisor({
      command: [process.execPath, silentScript],
      cwd: root,
      env: { ...Bun.env, BUN_INSPECT_CONNECT_TO: 'unix:///tmp/stale-inspector.sock' },
      url,
      limits: {
        probeIntervalMs: 30,
        probeTimeoutMs: 100,
        silenceLimitMs: 90,
        minUnansweredProbes: 3,
        maxSilenceLimitMs: 300,
        walkIntervalMs: 5_000,
        brokenLimitMs: 5_000,
        busyShare: 10, // disable busy deferral so restart fires promptly
      },
      journal,
      captureDir,
      sampleSeconds: 1,
      gate: () => null,
      releaseGate: () => undefined,
      log: (message) => logs.push(message),
      captureStack: async () => 'sample captured-test.txt',
    });

    try {
      await until(async () => {
        const text = await Bun.file(startsFile)
          .text()
          .catch(() => '');
        return text.trim().split('\n').filter(Boolean).length >= 2;
      });
    } finally {
      await supervisor.stop();
    }

    expect(await supervisor.done).toBe(0);
    const eventFiles = await readdir(eventsDir);
    const rawEvents = await readFile(path.join(eventsDir, eventFiles[0] ?? ''), 'utf8');
    const { facts } = readDevFacts(rawEvents.split('\n'));
    const silentFact = facts.find((fact) => fact.code === 'DEV_VITE_SILENT');
    expect(silentFact).toBeDefined();
    expect(typeof silentFact?.metrics.cpuShare).toBe('number');
    expect(logs.some((line) => line.includes('treeCpu'))).toBe(true);
    expect(JSON.parse(await readFile(envDumpFile, 'utf8'))).toEqual({ inspect: null });
  });

  test('concurrent stop() calls both wait for async releaseGate() and journal record() before resolving', async () => {
    const root = await tempRoot('desktop-dev-vite-stop-race-');
    const eventsDir = path.join(root, 'events');
    const captureDir = path.join(root, 'captures');
    const startsFile = path.join(root, 'starts.txt');
    const port = await freeUnusedPort();
    const url = `http://127.0.0.1:${port}/`;
    const silentScript = path.join(root, 'silent-vite.ts');
    await writeFile(
      silentScript,
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(startsFile)}, \`\${process.pid}\\n\`);`,
        'process.on("SIGTERM", () => process.exit(0));',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );

    const releaseDeferred = Promise.withResolvers<void>();
    let releaseStarted = false;
    let releaseFinished = false;
    const journal = createDevEventJournal(eventsDir);
    const supervisor = startViteSupervisor({
      command: [process.execPath, silentScript],
      cwd: root,
      env: { ...Bun.env },
      url,
      limits: {
        probeIntervalMs: 30,
        probeTimeoutMs: 100,
        silenceLimitMs: 90,
        minUnansweredProbes: 3,
        maxSilenceLimitMs: 300,
        walkIntervalMs: 5_000,
        brokenLimitMs: 5_000,
        busyShare: 10,
      },
      journal,
      captureDir,
      sampleSeconds: 1,
      gate: () => null,
      releaseGate: async () => {
        releaseStarted = true;
        await releaseDeferred.promise;
        releaseFinished = true;
      },
      log: () => undefined,
      captureStack: async () => 'synthetic-sample',
    });

    await until(async () => {
      const text = await Bun.file(startsFile)
        .text()
        .catch(() => '');
      return text.trim().split('\n').filter(Boolean).length >= 2;
    });

    let stop1Done = false;
    let stop2Done = false;
    const stop1 = supervisor.stop().then(() => {
      stop1Done = true;
    });
    const stop2 = supervisor.stop().then(() => {
      stop2Done = true;
    });

    await until(() => releaseStarted);
    expect(stop1Done).toBe(false);
    expect(stop2Done).toBe(false);
    releaseDeferred.resolve();
    await Promise.all([stop1, stop2]);

    expect(releaseFinished).toBe(true);
    expect(stop1Done).toBe(true);
    expect(stop2Done).toBe(true);
    expect(await supervisor.done).toBe(0);
    const eventFiles = await readdir(eventsDir);
    const rawEvents = await readFile(path.join(eventsDir, eventFiles[0] ?? ''), 'utf8');
    const { facts } = readDevFacts(rawEvents.split('\n'));
    expect(facts.some((fact) => fact.code === 'DEV_VITE_SILENT')).toBe(true);
  });
});
