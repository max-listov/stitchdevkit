import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { explainSwitchTraffic } from '../src/adapters/systemd-switch-explain.ts';
import { createSwitchTargetBindingHandoff } from '../src/adapters/systemd-switch-handoff.ts';
import type { InstalledNodeRoutes } from '../src/adapters/systemd-switch-routed.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  type NodeTrafficAnswer,
  readThisNodeDeploymentTraffic,
} from '../src/deployment/deployment-traffic.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';
import { explainedTrafficSwitching } from '../src/release/project-explain-traffic.ts';
import type { NodeTrafficSwitchAnswer } from '../src/traffic-switch/node-answer.ts';
import {
  HandoffSystemdDriver,
  makeHandoffProject,
} from './fixtures/systemd-handoff-fixture.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

/*
 * `explain --node` says what the next release will do with the routes' traffic on its node, from
 * the facts the release itself reads: the roles behind a route and their readiness, which the
 * declaration says, and the node's answer (`apps deployment-traffic`): its switch, and whether the
 * routes it installed send each route through it.
 */

const roots = temporaryRoots();
const ZERO_DOWNTIME: { targetBindingStrategy: 'zero-downtime' } = {
  targetBindingStrategy: 'zero-downtime',
};
const ROUTES = [
  { id: 'api', targetId: 'api' },
  { id: 'web', targetId: 'web' },
];
const HTTP: { kind: 'http'; url: string; timeoutMs: number } = {
  kind: 'http',
  url: 'http://127.0.0.1:4000/ready',
  timeoutMs: 2_000,
};
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'zero-downtime-systemd',
  deploymentId: 'primary',
  environment: 'production',
};
const answering = (services: string[]) => async (): Promise<NodeTrafficSwitchAnswer> => ({
  status: 'answering',
  listen: '127.0.0.1:8080',
  version: 'test',
  services,
});

/** The routes the node installed for the fixture's deployment, all sent to `upstream`. */
const installedTo =
  (upstream: string): InstalledNodeRoutes =>
  async () =>
    ROUTES.map((route) => ({ identity: IDENTITY, routeId: route.id, upstream }));
const THROUGH_SWITCH = installedTo('http://127.0.0.1:8080');
const STRAIGHT = installedTo('http://127.0.0.1:4000');

async function explained(input: {
  strategy: 'zero-downtime' | 'disruptive';
  /** Where the node's installed routes send the traffic; through the switch unless named. */
  installed?: InstalledNodeRoutes;
  /** The services the node's switch holds; it holds the routed roles unless named. */
  held?: string[];
  /** A node of the run's own that declares no switch, instead of one that answers. */
  undeclared?: boolean;
  probe?: typeof HTTP | { kind: 'application-state'; timeoutMs: number };
}) {
  const root = await roots('explain-traffic-');
  const handoff = createSwitchTargetBindingHandoff({
    client: switchInMemory({}).client,
  }).handoff;
  const project = makeHandoffProject(root, new HandoffSystemdDriver(), handoff, {
    probe: input.probe ?? HTTP,
    routes: ROUTES,
  });
  const declared = {
    ...project,
    processActivation: { targetBindingStrategy: input.strategy },
  };
  /* The node's own reader, under the run's root: its switch, and the routes it installed. */
  const read = await readThisNodeDeploymentTraffic({
    identity: IDENTITY,
    targetRoot: root,
    ...(input.undeclared
      ? {}
      : {
          observe: answering(
            input.held ?? [
              'zero-downtime-systemd-primary-production-api',
              'zero-downtime-systemd-primary-production-web',
            ],
          ),
        }),
    installed: input.installed ?? THROUGH_SWITCH,
  });
  const traffic = await explainedTrafficSwitching({
    project: declared,
    ask: async () => read,
  });
  /* The document `explain` prints carries it beside the project. */
  expect(
    JSON.parse(explainReleaseProject(declared, undefined, undefined, traffic)),
  ).toMatchObject({
    id: 'zero-downtime-systemd',
    trafficSwitching: JSON.parse(JSON.stringify(traffic)),
  });
  return traffic;
}

const routes = (throughSwitch: boolean | null) => [
  {
    route: 'api',
    process: 'api',
    service: 'zero-downtime-systemd-primary-production-api',
    throughSwitch,
  },
  {
    route: 'web',
    process: 'web',
    service: 'zero-downtime-systemd-primary-production-web',
    throughSwitch,
  },
];

test('routes nginx sends through the switch move through it; a role nothing routes is the refusal a release that changes it meets', async () => {
  const traffic = await explained({ strategy: 'zero-downtime' });
  expect(traffic).toMatchObject({
    strategy: 'zero-downtime',
    node: { status: 'answering', listen: '127.0.0.1:8080' },
    routes: routes(true),
    release: 'refused',
    refusal: { code: 'traffic-switch-role-without-route' },
  });
  expect(traffic?.refusal?.detail).toContain('worker');
  /* A disruptive release asks nothing of the unrouted role and restarts the roles behind the switch. */
  expect(await explained({ strategy: 'disruptive' })).toMatchObject({
    release: 'restarts-behind-switch',
    refusal: null,
    routes: routes(true),
  });
});

test('routes nginx still sends to the processes are put behind the switch by a release that restarts, a zero-downtime one included', async () => {
  expect(await explained({ strategy: 'disruptive', installed: STRAIGHT })).toMatchObject({
    release: 'puts-routes-behind-switch',
    refusal: null,
    routes: routes(false),
  });
  /* The switch holding the services does not make it so: nginx is what the traffic goes through. */
  expect(
    await explained({
      strategy: 'disruptive',
      held: [
        'zero-downtime-systemd-primary-production-api',
        'zero-downtime-systemd-primary-production-web',
      ],
      installed: STRAIGHT,
    }),
  ).toMatchObject({ release: 'puts-routes-behind-switch', routes: routes(false) });
  const zeroDowntime = await explained({
    strategy: 'zero-downtime',
    installed: STRAIGHT,
  });
  expect(zeroDowntime?.release).toBe('refused');
  /* The role-without-route refusal comes first; without the unrouted role the switch's own shows. */
  expect(zeroDowntime?.refusal?.code).toBe('traffic-switch-role-without-route');
  const project = makeHandoffProject(
    await roots('explain-traffic-'),
    new HandoffSystemdDriver(),
    undefined,
    { probe: HTTP, routes: ROUTES },
  );
  const declared = {
    ...project,
    processActivation: ZERO_DOWNTIME,
  };
  const boot = {
    unit: 'api.service',
    boot: { launcher: '/usr/bin/env', args: [], user: 'app', group: 'app', probe: HTTP },
  };
  const runtime = { processes: { api: boot, web: { ...boot, unit: 'web.service' } } };
  const nodeRoot = await roots('explain-traffic-node-');
  const nodeAnswer = async (
    services: string[],
    installed: InstalledNodeRoutes,
  ): Promise<NodeTrafficAnswer> => ({
    status: 'answered',
    read: await readThisNodeDeploymentTraffic({
      identity: IDENTITY,
      targetRoot: nodeRoot,
      observe: answering(services),
      installed,
    }),
  });
  expect(
    explainSwitchTraffic({
      project: declared,
      runtime,
      node: await nodeAnswer(
        [
          'zero-downtime-systemd-primary-production-api',
          'zero-downtime-systemd-primary-production-web',
        ],
        STRAIGHT,
      ),
    }),
  ).toMatchObject({
    /* A zero-downtime release cannot move what nginx does not send through the switch: it restarts once, which puts the routes there. */
    release: 'puts-routes-behind-switch',
    refusal: null,
    detail: expect.stringContaining(
      'so a zero-downtime release restarts its processes once instead of moving them (disruptive), which puts api, web behind it; the next release moves without interruption',
    ),
    routes: routes(false),
  });
  expect(
    explainSwitchTraffic({
      project: declared,
      runtime,
      node: await nodeAnswer([], THROUGH_SWITCH),
    }),
  ).toMatchObject({
    release: 'moves-through-switch',
    refusal: null,
    routes: routes(true),
  });
});

test('a node that declares no switch restarts a disruptive release and refuses a zero-downtime one by name', async () => {
  expect(await explained({ strategy: 'disruptive', undeclared: true })).toMatchObject({
    node: { status: 'unavailable', reason: 'switch-undeclared' },
    release: 'restarts-direct',
    refusal: null,
    routes: routes(null),
  });
  const refused = await explained({ strategy: 'zero-downtime', undeclared: true });
  expect(refused).toMatchObject({
    node: { status: 'unavailable', reason: 'switch-undeclared' },
    release: 'refused',
    refusal: { code: 'traffic-switch-not-installed' },
  });
  expect(refused?.refusal?.detail).toContain('devkit update');
});

test('a routed role without HTTP readiness is the refusal, whatever the strategy', async () => {
  const strategies: Array<'disruptive' | 'zero-downtime'> = [
    'disruptive',
    'zero-downtime',
  ];
  for (const strategy of strategies)
    expect(
      await explained({
        strategy,
        probe: { kind: 'application-state', timeoutMs: 2_000 },
      }),
    ).toMatchObject({
      release: 'refused',
      refusal: { code: 'traffic-switch-readiness-missing' },
    });
});
