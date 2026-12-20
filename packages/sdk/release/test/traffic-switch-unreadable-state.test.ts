import { beforeAll, expect } from 'bun:test';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  TrafficSwitchRefusal,
  trafficSwitchClient,
} from '../src/traffic-switch/client.ts';
import { inspectTrafficSwitchNode } from '../src/traffic-switch/node-inspect.ts';
import {
  countingTarget,
  installedProbeNode,
  trafficSwitchAssets,
} from './fixtures/traffic-switch-node.ts';

/*
 * The switch's state file is a cache of what DevKit routes; DevKit holds the truth. A state the
 * switch cannot trust (a truncated file, another format, a newer schema than this binary reads)
 * does not close the node's port: the switch starts, answers every request 503
 * switch-state-unreadable with Retry-After, names the file and where it moved it, and takes the
 * whole state again in one replace, after which traffic flows. Each case runs under the host's own
 * systemd: the service is stopped with its sockets held, the file is spoiled, and the next request
 * starts the service on it. The mark that the state is untrustworthy outlives a restart and a
 * reload of the service, and only the replace ends it.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const asset = trafficSwitchAssets(roots);

beforeAll(async () => {
  await asset('first');
}, 300_000);

const CASES: Array<{ name: string; spoil: (valid: string) => string }> = [
  {
    name: 'a truncated file',
    spoil: (valid) => valid.slice(0, Math.floor(valid.length / 2)),
  },
  {
    name: 'a file of another format',
    spoil: (valid) => valid.replace('traffic-switch-state/v1', 'release-journal/v1'),
  },
  {
    name: 'a newer schema than this binary reads',
    spoil: (valid) => valid.replace('traffic-switch-state/v1', 'traffic-switch-state/v2'),
  },
];

async function answers(url: string, count: number): Promise<Record<string, number>> {
  const seen: Record<string, number> = {};
  for (let index = 0; index < count; index++) {
    let key: string;
    try {
      /*
       * Close each connection so a pooled keep-alive socket from before `systemctl stop/restart`
       * never races its FIN against the next non-idempotent POST that wakes the socket-held unit.
       */
      const response = await fetch(url, {
        method: 'POST',
        body: 'order',
        headers: { connection: 'close' },
      });
      const body = await response.text();
      key = `${response.status} ${response.headers.get('x-switch-reason') ?? body} retry-after=${response.headers.get('retry-after')}`;
    } catch (error) {
      key = String(error);
    }
    seen[key] = (seen[key] ?? 0) + 1;
  }
  return seen;
}

nativeTest(
  'an unreadable state keeps the port open with 503 switch-state-unreadable until the whole state is replaced',
  async () => {
    const started = performance.now();
    const node = await installedProbeNode(roots, await asset('first'));
    const { layout, port, unit } = node;
    const target = countingTarget();
    const url = `http://127.0.0.1:${port}/`;
    const route = { name: 'shop', target: `127.0.0.1:${target.port}` };
    try {
      const client = trafficSwitchClient({ socketPath: layout.controlSocket });
      await client.deploy('shop', { target: route.target, health: { timeoutMs: 5000 } });
      const valid = await readFile(node.stateFile, 'utf8');
      expect(await answers(url, 3)).toEqual({ '200 A retry-after=null': 3 });

      for (const { name, spoil } of CASES) {
        await requireProcess(['systemctl', 'stop', `${unit}.service`], '/');
        const spoiled = spoil(valid);
        await writeFile(node.stateFile, spoiled);
        /* The next request starts the service through the socket systemd kept. */
        expect({ name, answers: await answers(url, 20) }).toEqual({
          name,
          answers: { '503 switch-state-unreadable retry-after=1': 20 },
        });
        const status = await client.status();
        const problem = status.stateUnreadable;
        expect({ name, file: problem?.file, services: status.services }).toEqual({
          name,
          file: `/var/lib/${unit}/state.json`,
          services: [],
        });
        /* The spoiled file is kept beside the state for inspection, byte for byte. */
        const preserved = path.join(
          path.dirname(node.stateFile),
          path.basename(problem?.preservedAs ?? 'none'),
        );
        expect(await readFile(preserved, 'utf8')).toBe(spoiled);
        expect(
          (await inspectTrafficSwitchNode({ layout, devkitVersion: 'first' })).findings,
        ).toEqual(['state-unreadable']);
        const refused = await client
          .deploy('shop', { target: route.target })
          .then(() => 'deployed')
          .catch((error) =>
            error instanceof TrafficSwitchRefusal ? error.code : String(error),
          );
        expect(refused).toBe('switch-state-unreadable');
        /* The mark is state: a restart and a reload keep the 503, the problem and the finding. */
        for (const verb of ['restart', 'reload']) {
          await requireProcess(['systemctl', verb, `${unit}.service`], '/');
          expect({ name, verb, answers: await answers(url, 5) }).toEqual({
            name,
            verb,
            answers: { '503 switch-state-unreadable retry-after=1': 5 },
          });
          expect({
            name,
            verb,
            problem: (await client.status()).stateUnreadable,
          }).toEqual({
            name,
            verb,
            problem,
          });
          expect(
            (await inspectTrafficSwitchNode({ layout, devkitVersion: 'first' })).findings,
          ).toEqual(['state-unreadable']);
        }

        const replaced = await client.replaceState({ services: [route] });
        expect(replaced.services).toEqual(['shop']);
        expect(await answers(url, 5)).toEqual({ '200 A retry-after=null': 5 });
        expect((await client.status()).stateUnreadable).toBeNull();
        expect(JSON.parse(await readFile(node.stateFile, 'utf8'))).toMatchObject({
          schema: 'traffic-switch-state/v1',
          services: [{ name: 'shop', target: route.target }],
        });
      }
      const kept = (await readdir(path.dirname(node.stateFile))).filter((file) =>
        file.startsWith('state.json.unreadable-'),
      );
      expect(kept.length).toBe(CASES.length);
      console.log(
        `traffic switch unreadable state: ${CASES.length} cases answered 503 and recovered by replace, ${Math.round(performance.now() - started)} ms`,
      );
    } finally {
      target.stop();
      await node.remove();
    }
  },
  300_000,
);
