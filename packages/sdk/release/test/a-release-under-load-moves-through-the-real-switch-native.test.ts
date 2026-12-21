import { beforeAll, expect } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import type { ReleaseProcessAction } from '../src/process/process-binding.ts';
import { placementsFromPassport } from '../src/release/passport-read.ts';
import { createProductionRuntimeManifest } from '../src/runtime/manifest-build.ts';
import { trafficSwitchClient } from '../src/traffic-switch/client.ts';
import {
  HandoffSystemdDriver,
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
  seedStandbyUnits,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';
import {
  installedProbeNode,
  trafficSwitchAssets,
} from './fixtures/traffic-switch-node.ts';

/*
 * A zero-downtime release moves its routes through the node's switch, the switch built from
 * `traffic-switch/` and installed as a probe unit of the host's systemd, while clients send POST
 * requests through it without pause: none of them fails, and none reaches a role twice. The roles
 * are HTTP listeners of this process on high ephemeral ports, which the release's supervisor
 * starts and stops as it would start and stop their units; nothing else on the node is touched.
 *
 * The negative control runs in the same release: clients that send the same requests straight to
 * the role's own port, past the switch, meet the moment the previous release stops before the
 * final one listens, and fail. A load that could not see an interruption there would prove
 * nothing through the switch.
 */

const roots = temporaryRoots({ lifetime: 'file' });
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);
const asset = trafficSwitchAssets(roots);
const CLIENTS = 16;
/** How long a role is down between the previous release stopping and the final one listening. */
const RESTART_GAP_MS = 400;
const HOST = 'api.example.invalid';

beforeAll(async () => {
  await asset('first');
}, 300_000);

/** Four distinct ports free when asked: all held at once, then let go. */
function freePorts(): [number, number, number, number] {
  const held = Array.from({ length: 4 }, () =>
    Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } }),
  );
  for (const one of held) one.stop(true);
  const [a = 0, b = 0, c = 0, d = 0] = held.map((one) => one.port);
  return [a, b, c, d];
}

/** The roles' listeners by unit, each answering `POST /` with `A`, counting ids, and `GET /ready`. */
class Listeners {
  readonly seen = new Map<string, number>();
  private readonly servers = new Map<string, ReturnType<typeof Bun.serve>>();

  open(unit: string, port: number): void {
    if (this.servers.has(unit)) throw new Error(`${unit} already listens`);
    this.servers.set(
      unit,
      Bun.serve({
        hostname: '127.0.0.1',
        port,
        idleTimeout: 0,
        fetch: (request) => {
          const id = request.headers.get('x-id');
          if (id !== null) this.seen.set(id, (this.seen.get(id) ?? 0) + 1);
          return new Response('A');
        },
      }),
    );
  }

  close(unit: string): void {
    this.servers.get(unit)?.stop(true);
    this.servers.delete(unit);
  }

  closeAll(): void {
    for (const unit of [...this.servers.keys()]) this.close(unit);
  }
}

/** The fake systemd whose units, when started, listen on their ports, and stop listening when stopped. */
class ListeningDriver extends HandoffSystemdDriver {
  standbyContext: { releaseRoot: string; stateRoot: string } | null = null;
  constructor(
    readonly listeners: Listeners,
    readonly canonical: { API_PORT: string; WEB_PORT: string },
    readonly standby: { API_PORT: string; WEB_PORT: string },
  ) {
    super();
  }

  private portOf(unit: string): number | null {
    const [name, kind] = unit.replace(/\.service$/, '').split('-');
    const ports = kind === 'standby' ? this.standby : this.canonical;
    if (name === 'api') return Number(ports.API_PORT);
    if (name === 'web') return Number(ports.WEB_PORT);
    return null;
  }

  override async start(unit: string): Promise<void> {
    const name = ['api', 'web'].find((one) => unit === `${one}-standby.service`);
    if (name && this.standbyContext) {
      this.calls.push(`start:${unit}`);
      seedStandbyUnits({
        driver: this,
        ...this.standbyContext,
        standbyPorts: this.standby,
        targets: [name === 'api' ? ['api', 'API_PORT', 8101] : ['web', 'WEB_PORT', 8102]],
        startedAt: 500_000,
      });
    } else {
      await super.start(unit);
      // sleeps: the restart gap a role without a switch leaves its clients in; the direct load must meet it.
      if (this.portOf(unit) !== null) await Bun.sleep(RESTART_GAP_MS);
    }
    const port = this.portOf(unit);
    if (port !== null) this.listeners.open(unit, port);
  }

  override async stop(unit: string): Promise<void> {
    await super.stop(unit);
    this.listeners.close(unit);
  }
}

/** `CLIENTS` loops of POST to `url` with `host`, each request with its own id, until stopped. */
function load(url: string, host: string, prefix: string) {
  let running = true;
  let next = 0;
  const ids: string[] = [];
  const errors: Record<string, number> = {};
  let bad = 0;
  const loops = Array.from({ length: CLIENTS }, async () => {
    while (running) {
      const id = `${prefix}-${next++}`;
      try {
        const response = await fetch(url, {
          method: 'POST',
          body: 'order',
          headers: { host, 'x-id': id },
        });
        const body = await response.text();
        if (response.status === 200 && body === 'A') ids.push(id);
        else {
          bad++;
          const key = `${response.status} ${response.headers.get('x-switch-reason')}`;
          errors[key] = (errors[key] ?? 0) + 1;
        }
      } catch (error) {
        bad++;
        const key = error instanceof Error ? error.name : String(error);
        errors[key] = (errors[key] ?? 0) + 1;
      }
    }
  });
  return {
    ok: () => ids.length,
    async stop() {
      running = false;
      await Promise.all(loops);
      return { ids, bad, errors };
    },
  };
}

nativeTest(
  'a zero-downtime release through the real switch loses no request under load, and the same load past the switch does',
  async () => {
    const node = await installedProbeNode(roots, await asset('first'));
    const listeners = new Listeners();
    try {
      const [api, web, apiStandby, webStandby] = freePorts();
      const canonical = { API_PORT: String(api), WEB_PORT: String(web) };
      const standby = { API_PORT: String(apiStandby), WEB_PORT: String(webStandby) };
      const runtimeRoot = await roots('switch-release-load-');
      const stateRoot = path.join(runtimeRoot, 'state');
      const driver = new ListeningDriver(listeners, canonical, standby);
      /*
       * The routes the node installed once the disruptive release below put them behind the switch:
       * their upstream is the switch's address, which is what a zero-downtime release asks.
       */
      const through = createSwitchTargetBindingHandoff({
        layout: node.layout,
        installedRoutes: async () => {
          const identity = resolveReleaseObservationIdentity(project);
          if (!identity) throw new Error('the fixture project names its deployment');
          return ['api', 'web'].map((routeId) => ({
            identity,
            routeId,
            upstream: `http://127.0.0.1:${node.port}`,
          }));
        },
      });
      const project = makeHandoffProject(runtimeRoot, driver, through.handoff, {
        probe: { kind: 'http', url: `http://127.0.0.1:${api}/ready`, timeoutMs: 2_000 },
        routes: [
          { id: 'api', targetId: 'api' },
          { id: 'web', targetId: 'web' },
        ],
      });
      const prev = await seedHandoffReleaseTree(
        runtimeRoot,
        PREVIOUS_SHA,
        project,
        canonical,
      );
      const next = await seedHandoffReleaseTree(
        runtimeRoot,
        TARGET_SHA,
        project,
        canonical,
      );
      const manifest = createProductionRuntimeManifest({
        project,
        repositoryId: 'owner/app',
        placements: placementsFromPassport(
          {
            domain: {
              sites: [
                { domain: HOST, environment: 'production', target: 'api', port: api },
                {
                  domain: 'web.example.invalid',
                  environment: 'production',
                  target: 'web',
                  port: web,
                },
              ],
            },
          },
          '.passport.json',
        ),
        issuedPorts: canonical,
        releaseSha: TARGET_SHA,
        previousSha: PREVIOUS_SHA,
      });
      await mkdir(path.join(next.releaseRoot, '.release'), { recursive: true });
      await writeFile(
        path.join(next.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH),
        JSON.stringify(manifest),
      );
      driver.standbyContext = { releaseRoot: next.releaseRoot, stateRoot };
      seedActiveCanonicalUnits({
        driver,
        sha: PREVIOUS_SHA,
        releaseRoot: prev.releaseRoot,
        stateRoot,
        ports: canonical,
        unitShaByProcess: prev.unitShaByProcess,
      });
      /* The previous release serves on the deployment ports. */
      listeners.open('api.service', api);
      listeners.open('web.service', web);
      const context: ReleaseProcessContext = {
        project,
        sha: TARGET_SHA,
        releaseRoot: next.releaseRoot,
        currentLink: path.join(runtimeRoot, 'current'),
        stateRoot,
        issuedPorts: canonical,
        issuedStandbyPorts: standby,
      };
      /* The disruptive release before puts the routes behind the switch, on their own ports. */
      const routeUpstreams = project.processSupervisor.routeUpstreams;
      if (!routeUpstreams)
        throw new Error('the systemd supervisor offers no route upstreams');
      expect(await routeUpstreams(context)).toEqual({
        listen: `127.0.0.1:${node.port}`,
        routes: ['api', 'web'],
      });

      const before = await project.processSupervisor.inspect(context);
      const actions: Record<string, ReleaseProcessAction> = {
        api: 'reconcile',
        worker: 'skip',
        web: 'reconcile',
      };
      const throughSwitch = load(`http://127.0.0.1:${node.port}/`, HOST, 'switch');
      const pastSwitch = load(`http://127.0.0.1:${api}/`, HOST, 'direct');
      await until(
        () => throughSwitch.ok() >= 200 && pastSwitch.ok() >= 200,
        30_000,
        'both loads answered before the release',
      );
      const activation = (async () => {
        const activated = await project.processSupervisor.activate(context, {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'zero-downtime',
          selectedProcesses: ['api', 'web'],
          bindings: makeHandoffBindings({
            sha: TARGET_SHA,
            releaseRoot: next.releaseRoot,
            unitShaByProcess: next.unitShaByProcess,
            skipWorker: {
              sha: PREVIOUS_SHA,
              releaseRoot: prev.releaseRoot,
              unitSha: prev.unitShaByProcess.worker ?? '',
            },
          }),
          before,
          actions,
          async switchCurrent() {},
          async restoreCurrent() {},
        });
        const settled = throughSwitch.ok();
        await until(
          () => throughSwitch.ok() >= settled + 200,
          30_000,
          'answers after the release',
        );
        return activated;
      })();
      /* The loads stop whatever the release did, so a failure is read with what they saw. */
      const [released] = await Promise.allSettled([activation]);
      const switched = await throughSwitch.stop();
      const direct = await pastSwitch.stop();
      if (released.status === 'rejected') throw released.reason;
      const result = released.value;

      console.log(
        `→ through the switch: ${switched.ids.length} answered, ${switched.bad} failed; past it: ${direct.ids.length} answered, ${direct.bad} failed ${JSON.stringify(direct.errors)}`,
      );
      expect(result.servingGeneration).toBe('target');
      expect({ failed: switched.bad, errors: switched.errors }).toEqual({
        failed: 0,
        errors: {},
      });
      /* Every answered request reached a role exactly once: nothing resent, nothing lost. */
      const twice = switched.ids.filter((id) => (listeners.seen.get(id) ?? 0) !== 1);
      expect(twice).toEqual([]);
      /* The negative control: the role's own port was down while the release restarted it. */
      expect(direct.bad).toBeGreaterThan(0);

      const services = await trafficSwitchClient({
        socketPath: node.layout.controlSocket,
      }).status();
      expect(
        services.services
          .map((one) => [one.name, one.target.address])
          .sort(([left], [right]) => String(left).localeCompare(String(right))),
      ).toEqual([
        ['zero-downtime-systemd-primary-production-api', `127.0.0.1:${api}`],
        ['zero-downtime-systemd-primary-production-web', `127.0.0.1:${web}`],
      ]);
      expect(
        result.timeline?.trafficSwitches.map(({ generation, services }) => [
          generation,
          services?.map((one) => one.target),
        ]),
      ).toEqual([
        ['candidate', [`127.0.0.1:${apiStandby}`, `127.0.0.1:${webStandby}`]],
        ['final', [`127.0.0.1:${api}`, `127.0.0.1:${web}`]],
      ]);
    } finally {
      listeners.closeAll();
      await node.remove();
    }
  },
  300_000,
);
