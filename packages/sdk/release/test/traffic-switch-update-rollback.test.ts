import { beforeAll, expect } from 'bun:test';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';
import { inspectTrafficSwitchNode } from '../src/traffic-switch/node-inspect.ts';
import {
  applyTrafficSwitchNode,
  type TrafficSwitchAsset,
} from '../src/traffic-switch/node-install.ts';
import { TRAFFIC_SWITCH_POLICY_SCHEMA } from '../src/traffic-switch/node-layout.ts';
import {
  hostTrafficSwitchServiceProbe,
  TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS,
  type TrafficSwitchServiceProbe,
} from '../src/traffic-switch/node-service-state.ts';
import { TrafficSwitchInstallRefusal } from '../src/traffic-switch/node-systemctl.ts';
import {
  countingTarget,
  installedProbeNode,
  mainPid,
  postLoad,
  trafficSwitchAssets,
} from './fixtures/traffic-switch-node.ts';

/*
 * An update never leaves the node with a switch that does not serve. A binary that cannot run is
 * refused by its own check before it is given the port, whether the update would reload or restart.
 * A binary that runs its check but dies when the service starts it, and one that falls once it said
 * it was ready, are rolled back: the previous binary and the previous units go back, the previous
 * switch answers, and the update is refused with the reason. Each case runs under the host's
 * systemd, through the installer, with the switch in front of a target under load. One that falls
 * after the update held is not rolled back; the node's doctor names it crash-looping, counting only
 * the falls since the update, and after an explicit restart only those since it.
 *
 * Every fall after the switch answered is made by the test at a fact, never by a timer in the
 * binary: a binary that exits a second after it starts falls inside the window only while it starts
 * in under a second, and one that exits six seconds after it starts falls past a five-second window
 * only while the installer reaches its window within a second. Under load neither holds. The fall
 * inside the window is made when the installer took its first look of the window; the falls past it
 * are made once the update returned, one at a time, each after systemd started the switch again.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const asset = trafficSwitchAssets(roots);
/** The clients of the load, and the falls of a switch under it: dies at start, and twice in the window. */
const CLIENTS = 16;
const FALLS = 3;

beforeAll(async () => {
  await Promise.all([
    asset('first'),
    asset('dies-at-start', { crashAfter: '0s' }),
    asset('second'),
  ]);
}, 300_000);

async function notAnExecutable(): Promise<TrafficSwitchAsset> {
  const file = path.join(await roots('traffic-switch-false-'), 'devkit-switch-false');
  await copyFile('/bin/false', file);
  return { path: file, sha256: sha256Hex(await readFile(file)), version: 'false' };
}

async function proveRollbackUnderLoad(): Promise<void> {
  const started = performance.now();
  const node = await installedProbeNode(roots, await asset('first'), {
    shutdownTimeoutMs: 2_000,
  });
  const { layout, port, unit } = node;
  const target = countingTarget();
  let load: ReturnType<typeof postLoad> | null = null;
  /* Another drain renders other units, so the update takes the restart path; 2 s is installed. */
  const declare = async (shutdownTimeoutMs: number) => {
    await writeFile(
      layout.policyFile,
      JSON.stringify({
        schema: TRAFFIC_SWITCH_POLICY_SCHEMA,
        listen: `127.0.0.1:${port}`,
        shutdownTimeoutMs,
      }),
    );
  };
  const snapshot = async () => ({
    binary: sha256Hex(await readFile(layout.binary)),
    service: await readFile(layout.serviceUnitFile, 'utf8'),
    version: (await trafficSwitchClient({ socketPath: layout.controlSocket }).status())
      .version,
  });
  /**
   * `fallInTheWindow`: the main process the installer's first look of its observation window
   * found is killed before that look returns, so the switch falls after it answered, inside the
   * window, whatever the time each step took.
   */
  const update = async (next: TrafficSwitchAsset, fallInTheWindow = false) => {
    const began = performance.now();
    const host = hostTrafficSwitchServiceProbe();
    let looks = 0;
    const probe: TrafficSwitchServiceProbe = async (service) => {
      const seen = await host(service);
      looks += 1;
      if (fallInTheWindow && looks === 1) process.kill(seen.mainPid, 'SIGKILL');
      return seen;
    };
    const outcome = await applyTrafficSwitchNode({ layout, asset: next, probe }).then(
      (done) => `${done.action} ${done.version}`,
      (error: unknown) => {
        if (!(error instanceof TrafficSwitchInstallRefusal)) throw error;
        return error.message;
      },
    );
    return { outcome, ms: Math.round(performance.now() - began) };
  };
  const cases: string[] = [];
  try {
    await trafficSwitchClient({ socketPath: layout.controlSocket }).deploy('shop', {
      target: `127.0.0.1:${target.port}`,
      health: { timeoutMs: 5000 },
    });
    load = postLoad(`http://127.0.0.1:${port}/`, CLIENTS, 60_000);
    await load.progress(200);
    const installed = await snapshot();

    /* Cannot run: refused by its own check on both paths, and nothing changed. */
    for (const route of ['reload', 'restart']) {
      if (route === 'restart') await declare(3_000);
      const pid = await mainPid(unit);
      const { outcome, ms } = await update(await notAnExecutable());
      expect(outcome).toStartWith('traffic-switch-self-check-failed: ');
      expect({ ...(await snapshot()), pid: await mainPid(unit) }).toEqual({
        ...installed,
        pid,
      });
      await load.progress(100);
      cases.push(`/bin/false on ${route}: refused by its check in ${ms} ms`);
    }

    /* Dies when the service starts it: the restart fails and the previous units come back. */
    {
      const { outcome, ms } = await update(
        await asset('dies-at-start', { crashAfter: '0s' }),
      );
      expect(outcome).toStartWith('traffic-switch-restart-failed: ');
      expect(await snapshot()).toEqual(installed);
      await load.progress(100);
      cases.push(`dies at start on restart: rolled back in ${ms} ms`);
    }

    /* Falls once it answered, on either path: seen in the window and rolled back. */
    for (const route of ['restart', 'reload']) {
      if (route === 'reload') await declare(2_000);
      const { outcome, ms } = await update(await asset('second'), true);
      expect(outcome).toStartWith('traffic-switch-unstable: ');
      expect(outcome).toContain('after it answered');
      expect(await snapshot()).toEqual(installed);
      await load.progress(100);
      cases.push(`falls in the window on ${route}: rolled back in ${ms} ms`);
    }

    const seen = await load.stop();
    load = null;
    console.log(
      `traffic switch update rollback: ${cases.join('; ')}; load ${seen.ok} answered, ${seen.bad} failed ${JSON.stringify(seen.errors)}, slowest ${Math.round(seen.slowestMs)} ms, ${Math.round(performance.now() - started)} ms`,
    );
    expect(seen.ok).toBeGreaterThan(0);
    /* A switch that dies drops at most the request each client has in flight, once per fall. */
    expect(seen.bad).toBeLessThanOrEqual(CLIENTS * FALLS);
  } finally {
    await load?.stop();
    target.stop();
    await node.remove();
  }
}

/*
 * Falls after the update held: the update stands, and the falls that follow are the doctor's
 * finding once systemd restarted it three times since the update. The binary before it fell
 * twice first, and those falls are not the new binary's.
 */
async function proveCrashLoopAccounting(): Promise<void> {
  const node = await installedProbeNode(roots, await asset('first'), {
    shutdownTimeoutMs: 2_000,
  });
  const { layout, unit } = node;
  const service = `${unit}.service`;
  const serviceProbe = hostTrafficSwitchServiceProbe();
  try {
    /** One fall: the main process killed, then systemd's restart of it, answering as `version`. */
    const fall = async (count: number, version: string) => {
      const { mainPid: pid } = await serviceProbe(service);
      process.kill(pid, 'SIGKILL');
      await untilRead(
        () => serviceProbe(service),
        (now) => now.mainPid !== 0 && now.mainPid !== pid && now.restarts === count,
        30_000,
        `systemd restarting the switch after fall ${count}`,
      );
      await untilRead(
        () => trafficSwitchClient({ socketPath: layout.controlSocket }).status(),
        (status) => status.version === version,
        30_000,
        `the switch answering as ${version} after fall ${count}`,
      );
    };
    for (let count = 1; count <= 2; count++) await fall(count, 'first');
    const updated = await applyTrafficSwitchNode({
      layout,
      asset: await asset('second'),
    });
    expect(`${updated.action} ${updated.version}`).toBe('updated second');
    const inspect = () => inspectTrafficSwitchNode({ layout, devkitVersion: 'test' });
    const right = await inspect();
    expect(right.restarts).toBe(0);
    expect(right.findings).not.toContain('crash-looping');
    /* Every look reads systemd's own count, and the finding comes at the third fall, not later. */
    const countedFalls = async () => {
      const seen: number[] = [];
      for (let count = 1; count <= TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS; count++) {
        await fall(count, 'second');
        const report = await inspect();
        expect(report.restarts).toBe(count);
        expect(report.findings.includes('crash-looping')).toBe(
          count === TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS,
        );
        seen.push(report.restarts ?? -1);
      }
      return seen;
    };
    const sinceUpdate = await countedFalls();
    await requireRestart(unit);
    const reset = await inspect();
    expect(reset.restarts).toBe(0);
    expect(reset.findings).not.toContain('crash-looping');
    const sinceRestart = await countedFalls();
    console.log(
      `traffic switch update rollback: a fall past the window was updated with 2 earlier falls of the previous binary, then crash-looping at ${JSON.stringify(sinceUpdate)} restarts since the update and at ${JSON.stringify(sinceRestart)} since an explicit restart`,
    );
  } finally {
    await node.remove();
  }
}

nativeTest(
  'a binary that cannot run, or dies at start or after it is ready, never leaves the node without its switch',
  async () => {
    await Promise.all([proveRollbackUnderLoad(), proveCrashLoopAccounting()]);
  },
  420_000,
);

/** `systemctl restart` of the service, as an operator types it. */
async function requireRestart(unit: string): Promise<void> {
  const { exitCode, stderr } = await runProcess(
    ['systemctl', 'restart', `${unit}.service`],
    '/',
  );
  if (exitCode !== 0) throw new Error(`systemctl restart ${unit}.service: ${stderr}`);
}
