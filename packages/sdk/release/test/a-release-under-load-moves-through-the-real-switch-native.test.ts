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
  runSwitchLoad,
  SWITCH_LOAD_HOST,
  SwitchListeners,
  SwitchListeningDriver,
} from './fixtures/switch-load-harness.ts';
import {
  makeHandoffBindings,
  makeHandoffProject,
  PREVIOUS_SHA,
  seedActiveCanonicalUnits,
  seedHandoffReleaseTree,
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

beforeAll(async () => {
  await asset('first');
}, 300_000);

nativeTest(
  'a zero-downtime release through the real switch loses no request under load, and the same load past the switch does',
  async () => {
    const node = await installedProbeNode(roots, await asset('first'));
    const listeners = new SwitchListeners();
    try {
      const [api, web, apiStandby, webStandby] = [
        listeners.issue(),
        listeners.issue(),
        listeners.issue(),
        listeners.issue(),
      ];
      const canonical = { API_PORT: String(api), WEB_PORT: String(web) };
      const standby = { API_PORT: String(apiStandby), WEB_PORT: String(webStandby) };
      const runtimeRoot = await roots('switch-release-load-');
      const stateRoot = path.join(runtimeRoot, 'state');
      const driver = new SwitchListeningDriver(listeners, canonical, standby);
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
                {
                  domain: SWITCH_LOAD_HOST,
                  environment: 'production',
                  target: 'api',
                  port: api,
                },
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
      const throughSwitch = runSwitchLoad(
        `http://127.0.0.1:${node.port}/`,
        SWITCH_LOAD_HOST,
        'switch',
      );
      const pastSwitch = runSwitchLoad(
        `http://127.0.0.1:${api}/`,
        SWITCH_LOAD_HOST,
        'direct',
      );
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
