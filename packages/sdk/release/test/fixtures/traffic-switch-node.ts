import { randomBytes } from 'node:crypto';
import {
  chmod,
  copyFile,
  readdir,
  readFile,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildTrafficSwitchBinary,
  requireHostTrafficSwitchArchitecture,
  TRAFFIC_SWITCH_SOURCE,
} from '../../../../../scripts/traffic-switch.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../../test/fixtures/probe-units.ts';
import { requireProcess, runProcess } from '../../../../../test/fixtures/run-process.ts';
import type { TemporaryRoot } from '../../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../../test/fixtures/until.ts';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent, statOrNull } from '../../../src/fs-presence.ts';
import {
  applyTrafficSwitchNode,
  type TrafficSwitchApplyOutcome,
  type TrafficSwitchArchitecture,
  type TrafficSwitchAsset,
  trafficSwitchAssetName,
} from '../../src/traffic-switch/node-install.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../../src/traffic-switch/node-layout.ts';
import { writeNodeSettings } from './node-settings.ts';
import { publishOnce } from './publish-once.ts';

let switchSourceDigestPromise: Promise<string> | null = null;

async function collectSwitchSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectSwitchSourceFiles(full)));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.go') || entry.name === 'go.mod' || entry.name === 'go.sum')
    ) {
      files.push(full);
    }
  }
  return files;
}

function trafficSwitchSourceDigest(): Promise<string> {
  switchSourceDigestPromise ??= (async () => {
    const files = (await collectSwitchSourceFiles(TRAFFIC_SWITCH_SOURCE)).sort();
    const parts: string[] = [];
    for (const file of files) {
      parts.push(path.relative(TRAFFIC_SWITCH_SOURCE, file));
      parts.push(sha256Hex(await readFile(file)));
    }
    const toolchainSpec = path.resolve(
      TRAFFIC_SWITCH_SOURCE,
      '../scripts/go-toolchain.ts',
    );
    parts.push('go-toolchain.ts', sha256Hex(await readFile(toolchainSpec)));
    return sha256Hex(parts.join('\0')).slice(0, 16);
  })();
  return switchSourceDigestPromise;
}

/**
 * What the native tests of the node's traffic switch share: the switch built from the source the
 * way a release builds it, a probe node layout under the host's own systemd, a target that counts
 * every request by its id, and a load of POST requests that measures each one.
 *
 * The load is POST: a client may resend a GET that met a closed kept-alive connection on its own
 * (Bun's fetch does), which hides the failure these tests are for; a POST is not resent. Each
 * request carries its own id, so the target tells a lost request from a duplicate.
 */

/**
 * The switch as a release ships it, built once per version and architecture in a test file (and
 * shared by content digest across the processes of an isolated gate run); with `crashAfter`, the
 * test variant that exits that long after it starts (`0s`: before it is ready) and passes its own
 * check.
 */
export function trafficSwitchAssets(
  roots: TemporaryRoot,
): (
  version: string,
  options?: { arch?: TrafficSwitchArchitecture; crashAfter?: string },
) => Promise<TrafficSwitchAsset> {
  const builds = new Map<string, Promise<TrafficSwitchAsset>>();
  return (
    version,
    { arch = requireHostTrafficSwitchArchitecture(), crashAfter } = {},
  ) => {
    const key = `${version}-${arch}-${crashAfter ?? 'release'}`;
    let built = builds.get(key);
    if (built === undefined) {
      built = (async () => {
        const root = await roots('traffic-switch-asset-');
        await chmod(root, 0o755);
        const name = trafficSwitchAssetName(version, arch);
        const output = path.join(root, name);
        if (Bun.env.DEVKIT_TEST_SCRATCH_OWNED === '1') {
          const sourceDigest = await trafficSwitchSourceDigest();
          const cacheKey = sha256Hex([sourceDigest, key].join('\0')).slice(0, 16);
          const cacheDir = path.join(
            os.tmpdir(),
            `devkit-switch-assets-${process.getuid?.() ?? 'shared'}`,
            cacheKey,
          );
          await publishOnce(
            cacheDir,
            async (scratch) => {
              const stagedBinary = path.join(scratch, name);
              await buildTrafficSwitchBinary({
                version,
                arch,
                output: stagedBinary,
                ...(crashAfter === undefined
                  ? {}
                  : { tags: ['devkit_test_crash'], variables: { crashAfter } }),
              });
              await chmod(stagedBinary, 0o755);
              await writeFile(
                path.join(scratch, 'sha256.txt'),
                sha256Hex(await readFile(stagedBinary)),
              );
              await chmod(scratch, 0o755);
            },
            360_000,
          );
          await copyFile(path.join(cacheDir, name), output);
          await chmod(output, 0o755);
          const sha256 = (
            await readFile(path.join(cacheDir, 'sha256.txt'), 'utf8')
          ).trim();
          return { path: output, sha256, version };
        }
        await buildTrafficSwitchBinary({
          version,
          arch,
          output,
          ...(crashAfter === undefined
            ? {}
            : { tags: ['devkit_test_crash'], variables: { crashAfter } }),
        });
        return { path: output, sha256: sha256Hex(await readFile(output)), version };
      })();
      builds.set(key, built);
    }
    return built;
  };
}

async function freePort(): Promise<number> {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

interface ProbeNode {
  readonly unit: string;
  readonly port: number;
  readonly layout: TrafficSwitchNodeLayout;
  /** The state file as the host sees it, in the state directory systemd made for the dynamic user. */
  readonly stateFile: string;
  /** Stops and removes everything the probe made on the host. */
  remove(): Promise<void>;
}

/** No run of the tests lives this long, so an older probe binary belongs to one that was killed. */
const KILLED_RUN_AGE_MS = 60 * 60_000;

/** A killed run never reaches `remove`, and its units are swept while its binary, 8 MB each, stayed. */
async function removeBinariesOfKilledRuns(directory: string): Promise<void> {
  for (const name of (await orNullWhenAbsent(() => readdir(directory))) ?? []) {
    if (!/^devkit-probe-[0-9a-f]{8}(?:\.next)?$/.test(name)) continue;
    const file = path.join(directory, name);
    const found = await statOrNull(file);
    if (found !== null && Date.now() - found.mtimeMs > KILLED_RUN_AGE_MS)
      await rm(file, { force: true });
  }
}

/**
 * A node layout under a probe unit name. The binary goes where a node keeps it, because the
 * service's private /tmp hides the run's directory from its dynamic user and /run is mounted
 * noexec; the units go where systemd reads runtime units; the declaration stays in the run's
 * scratch.
 */
export async function probeNode(
  roots: TemporaryRoot,
  declaration: { shutdownTimeoutMs?: number } = {},
  chosenPort?: number,
): Promise<ProbeNode> {
  const root = await roots('traffic-switch-node-');
  /* Lower case: systemd names the dynamic user after the unit. */
  const unit = `devkit-probe-${randomBytes(4).toString('hex')}`;
  const port = chosenPort ?? (await freePort());
  const layout = {
    ...trafficSwitchNodeLayout({
      targetRoot: '/',
      unit,
      unitDirectory: '/run/systemd/system',
    }),
    settingsDirectory: root,
  };
  await writeNodeSettings(layout.settingsDirectory, {
    'traffic-switch': { listen: `127.0.0.1:${port}`, ...declaration },
  });
  const units = [`${unit}.service`, `${unit}.socket`, `${unit}-control.socket`];
  await adoptProbeUnits(units);
  await removeBinariesOfKilledRuns(path.dirname(layout.binary));
  return {
    unit,
    port,
    layout,
    stateFile: path.join('/var/lib/private', unit, 'state.json'),
    async remove() {
      await removeProbeUnits(units);
      /* The state directory systemd made for the dynamic user outlives the unit by design. */
      await rm(path.join('/var/lib/private', unit), { recursive: true, force: true });
      await rm(path.join('/var/lib', unit), { force: true });
      await rm(path.join('/run', unit), { recursive: true, force: true });
      await rm(layout.binary, { force: true });
      await rm(`${layout.binary}.next`, { force: true });
      // tolerates: a directory another switch still uses, or one already gone.
      await rmdir(path.dirname(layout.binary)).catch(() => undefined);
    },
  };
}

/** How many probe nodes a first install tries before a port taken under it is a red test. */
const PORT_ATTEMPTS = 5;

/**
 * A probe node with `asset` installed on it. The port is free when it is chosen and systemd binds
 * it only when the install starts the socket, and on a machine whose ephemeral range covers every
 * port another process can take it in between. A socket systemd could not bind fails with the
 * result `resources`; that install is taken away and made again on another probe node and port, so
 * a taken port is a new attempt here rather than a test run again.
 */
export async function installedProbeNode(
  roots: TemporaryRoot,
  asset: TrafficSwitchAsset,
  declaration: { shutdownTimeoutMs?: number } = {},
  /** The port of the first attempt, where a test proves what a taken one does; a free one otherwise. */
  firstPort?: number,
): Promise<ProbeNode & { readonly installed: TrafficSwitchApplyOutcome }> {
  for (let attempt = 1; ; attempt++) {
    const node = await probeNode(
      roots,
      declaration,
      attempt === 1 ? firstPort : undefined,
    );
    try {
      return {
        ...node,
        installed: await applyTrafficSwitchNode({ layout: node.layout, asset }),
      };
    } catch (error) {
      const socket = await runProcess(
        ['systemctl', 'show', '-p', 'Result', '--value', `${node.unit}.socket`],
        '/',
      );
      await node.remove();
      if (socket.stdout.trim() !== 'resources' || attempt === PORT_ATTEMPTS) throw error;
    }
  }
}

/** The service's main process as systemd names it. */
export async function mainPid(unit: string): Promise<number> {
  return Number(
    await requireProcess(
      ['systemctl', 'show', '-p', 'MainPID', '--value', `${unit}.service`],
      '/',
    ),
  );
}

/** A systemd property of the service, as `systemctl show` prints its value. */
export async function serviceProperty(unit: string, property: string): Promise<string> {
  return await requireProcess(
    ['systemctl', 'show', '-p', property, '--value', `${unit}.service`],
    '/',
  );
}

interface CountingTarget {
  readonly port: number;
  /** How many times each request id reached the target. */
  readonly seen: Map<string, number>;
  /** The close codes the target saw on its WebSockets. */
  readonly closeCodes: number[];
  stop(): void;
}

/**
 * A target that answers `POST /` with `A` and counts its `x-id`, streams an event every 100 ms on
 * `GET /sse` until the client leaves, and echoes a WebSocket on `/ws`.
 */
export function countingTarget(): CountingTarget {
  const seen = new Map<string, number>();
  const closeCodes: number[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch(request, bun) {
      if (request.method === 'GET') {
        const url = new URL(request.url);
        if (url.pathname === '/ws' && bun.upgrade(request, { data: undefined })) return;
        if (url.pathname === '/sse') {
          let timer: ReturnType<typeof setInterval> | undefined;
          let index = 0;
          return new Response(
            new ReadableStream({
              start(controller) {
                timer = setInterval(
                  () => controller.enqueue(`data: ${index++}\n\n`),
                  100,
                );
              },
              cancel() {
                clearInterval(timer);
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
      }
      const id = request.headers.get('x-id');
      if (id !== null) seen.set(id, (seen.get(id) ?? 0) + 1);
      return new Response('A');
    },
    websocket: {
      message(socket, message) {
        socket.send(message);
      },
      close(_socket, code) {
        closeCodes.push(code);
      },
    },
  });
  return {
    port: server.port ?? 0,
    seen,
    closeCodes,
    stop: () => server.stop(true),
  };
}

interface PostLoad {
  readonly ok: () => number;
  /** Waits until `count` more requests were answered 200. */
  progress(count: number, timeoutMs?: number): Promise<void>;
  /** Stops the clients and returns what they saw. */
  stop(): Promise<{
    ok: number;
    bad: number;
    errors: Record<string, number>;
    ids: string[];
    slowestMs: number;
    /** The duration of every request, in milliseconds, in the order they ended. */
    durations: number[];
    /** Requests that took longer than the bound, with when they started. */
    slow: Array<{ ms: number; startedAt: number }>;
  }>;
}

/** `clients` loops of POST to `url`, each request with its own id and its own duration. */
export function postLoad(url: string, clients: number, slowMs = 100): PostLoad {
  let running = true;
  let ok = 0;
  let bad = 0;
  let slowestMs = 0;
  let next = 0;
  const errors: Record<string, number> = {};
  const ids: string[] = [];
  const durations: number[] = [];
  const slow: Array<{ ms: number; startedAt: number }> = [];
  const loops = Array.from({ length: clients }, async () => {
    while (running) {
      const id = `${process.pid}-${next++}`;
      const startedAt = performance.now();
      let failure: string | null = null;
      try {
        const response = await fetch(url, {
          method: 'POST',
          body: 'order',
          headers: { 'x-id': id },
        });
        const body = await response.text();
        if (response.status !== 200 || body !== 'A')
          failure = `${response.status} ${response.headers.get('x-switch-reason')} ${body.length}`;
      } catch (error) {
        failure = String(error);
      }
      const ms = performance.now() - startedAt;
      durations.push(ms);
      slowestMs = Math.max(slowestMs, ms);
      if (ms > slowMs)
        slow.push({ ms: Math.round(ms), startedAt: Math.round(startedAt) });
      if (failure === null) {
        ok++;
        ids.push(id);
      } else {
        bad++;
        errors[failure] = (errors[failure] ?? 0) + 1;
      }
    }
  });
  return {
    ok: () => ok,
    async progress(count, timeoutMs = 30_000) {
      const before = ok;
      await until(() => ok >= before + count, timeoutMs, `${count} more answers`);
    },
    async stop() {
      running = false;
      await Promise.all(loops);
      return { ok, bad, errors, ids, slowestMs: Math.round(slowestMs), durations, slow };
    },
  };
}
