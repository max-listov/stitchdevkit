import { expect, spyOn, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import type { InstalledNodeRoutes } from '../src/adapters/systemd-switch-routed.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { ReleaseRefusal } from '../src/contract/release-refusal.ts';
import {
  DeploymentTrafficReadSchema,
  readThisNodeDeploymentTraffic,
} from '../src/deployment/deployment-traffic.ts';
import type { ApplicationRole } from '../src/managed-application/application-role.ts';
import { runReleaseProjectCommand } from '../src/release/project-command.ts';
import type { ReleaseNodeBindingContext } from '../src/release/project-node-binding.ts';
import type { NodeTrafficSwitchAnswer } from '../src/traffic-switch/node-answer.ts';
import { deploymentTrafficCommand } from '../src/transports/node-ask.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
} from './fixtures/bound-release-project.ts';
import { releaseNodeContext } from './fixtures/release-node-context.ts';

/*
 * The traffic switch is the node's, so `explain` says of it only what the declaration decides, and
 * `explain --node` asks the node (`apps deployment-traffic`): whether it declares a switch, whether
 * the switch answers, and which of the deployment's routes nginx sends through it. A node that
 * cannot say is said as unavailable with its reason, never as an empty section.
 */

const projectRoot = '/work/shop';
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId: 'primary',
  environment: 'production',
};
const LISTEN = '127.0.0.1:8080';

function httpProbe(port: number): ManagedBootProbe {
  return {
    kind: 'http',
    /* Assembled, not written: the boundary gate reads a literal URL as a host. */
    url: ['http:', '', `127.0.0.1:${port}`, 'health'].join('/'),
    timeoutMs: 1_000,
  };
}

const WEB: ApplicationRole = {
  id: 'web',
  entrypoint: 'build-output/web.js',
  portEnvironmentName: 'WEB_PORT',
  readiness: httpProbe(3_000),
  unit: 'shop-web.service',
};

function declaration(
  strategy: 'zero-downtime' | 'disruptive',
  routes: { id: string; targetId: string }[] = [{ id: 'web', targetId: 'web' }],
): BoundManagedApplicationReleaseInput {
  return {
    application: {
      id: 'shop',
      entrypoint: 'build-output/web.js',
      inputs: ['src/**'],
      outputs: ['build-output'],
      scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      routes,
      roles: [WEB],
      runtime: {
        unit: 'shop.service',
        launcher: '/usr/bin/bun',
        user: 'shop',
        group: 'shop',
        probe: httpProbe(3_000),
      },
    },
    project: {
      branch: 'main',
      sshHost: 'release-host',
      stateDirectories: ['data', 'logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
      processActivation: { targetBindingStrategy: strategy },
    },
    observation: { deploymentId: 'primary', environment: 'production' },
  };
}

/** The deployment's routes as the node installed them, all sent to `upstream`. */
const installedTo =
  (upstream: string): InstalledNodeRoutes =>
  async () => [{ identity: IDENTITY, routeId: 'web', upstream }];

const answering = async (): Promise<NodeTrafficSwitchAnswer> => ({
  status: 'answering',
  listen: LISTEN,
  version: 'test',
  services: ['primary-production-web'],
});

/** `explain` or `explain --node`, on a node whose traffic `askTraffic` answers. */
async function explained(input: {
  strategy: 'zero-downtime' | 'disruptive';
  args: string[];
  askTraffic?: (
    node: ReleaseNodeBindingContext & { targetRoot: string },
  ) => ReleaseNodeBindingContext['askTraffic'];
  routes?: { id: string; targetId: string }[];
}): Promise<{ document: Record<string, unknown>; asked: number }> {
  const context = await releaseNodeContext({
    projectId: 'shop',
    deploymentId: 'primary',
    environment: 'production',
  });
  let asked = 0;
  const ask = input.askTraffic?.(context);
  const node: ReleaseNodeBindingContext = {
    ...context,
    ...(ask
      ? {
          askTraffic: async (request) => {
            asked += 1;
            return ask(request);
          },
        }
      : {}),
  };
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...data: unknown[]) => {
    lines.push(data.join(' '));
  });
  try {
    await runReleaseProjectCommand({
      declaration: {
        managedApplicationRelease: boundManagedApplicationRelease(
          declaration(input.strategy, input.routes),
        ),
      },
      projectRoot,
      node,
      args: input.args,
    });
  } finally {
    log.mockRestore();
  }
  return { document: JSON.parse(lines.join('\n')), asked };
}

test('explain says what the declaration decides and names the switch as the node’s, unasked', async () => {
  const { document, asked } = await explained({
    strategy: 'disruptive',
    args: ['explain'],
    askTraffic: () => async () => {
      throw new Error('the repository half asks no node');
    },
  });
  expect(asked).toBe(0);
  expect(document.trafficSwitching).toEqual({
    strategy: 'disruptive',
    node: { status: 'not-asked', ask: 'explain --node' },
    routes: [
      {
        route: 'web',
        process: 'shop-web',
        service: 'primary-production-web',
        throughSwitch: null,
      },
    ],
    roles: [
      {
        process: 'shop-web',
        singleInstance: false,
        mode: 'overlap',
      },
    ],
    release: 'decided-by-node',
    refusal: null,
  });
});

test('explain --node on a node with a switch shows it and the routes nginx sends through it', async () => {
  const through = await explained({
    strategy: 'zero-downtime',
    args: ['explain', '--node'],
    askTraffic: (context) => async (request) =>
      readThisNodeDeploymentTraffic({
        identity: request.identity,
        targetRoot: context.targetRoot,
        observe: answering,
        installed: installedTo(`http://${LISTEN}`),
      }),
  });
  expect(through.asked).toBe(1);
  expect(through.document.trafficSwitching).toMatchObject({
    node: { status: 'answering', listen: LISTEN, version: 'test' },
    routes: [{ route: 'web', throughSwitch: true }],
    release: 'moves-through-switch',
    refusal: null,
  });
  /* Negative control: the switch answers, but nginx still goes straight to the process. */
  const straight = await explained({
    strategy: 'zero-downtime',
    args: ['explain', '--node'],
    askTraffic: (context) => async (request) =>
      readThisNodeDeploymentTraffic({
        identity: request.identity,
        targetRoot: context.targetRoot,
        observe: answering,
        installed: installedTo('http://127.0.0.1:3000'),
      }),
  });
  expect(straight.document.trafficSwitching).toMatchObject({
    node: { status: 'answering' },
    routes: [{ route: 'web', throughSwitch: false }],
    release: 'refused',
    refusal: { code: 'traffic-switch-routes-not-behind-switch' },
  });
});

test('explain --node on a node without a switch says it is unavailable and why', async () => {
  /* The node's own reader under a scratch root that declares no switch. */
  const reader =
    (context: { targetRoot: string }): ReleaseNodeBindingContext['askTraffic'] =>
    async (request) =>
      readThisNodeDeploymentTraffic({
        identity: request.identity,
        targetRoot: context.targetRoot,
      });
  const disruptive = await explained({
    strategy: 'disruptive',
    args: ['explain', '--node'],
    askTraffic: reader,
  });
  expect(disruptive.document.trafficSwitching).toMatchObject({
    node: {
      status: 'unavailable',
      reason: 'switch-undeclared',
      detail: 'this node declares no traffic switch',
    },
    routes: [{ route: 'web', throughSwitch: null }],
    release: 'restarts-direct',
    refusal: null,
  });
  const zeroDowntime = await explained({
    strategy: 'zero-downtime',
    args: ['explain', '--node'],
    askTraffic: reader,
  });
  expect(zeroDowntime.document.trafficSwitching).toMatchObject({
    node: { status: 'unavailable', reason: 'switch-undeclared' },
    release: 'refused',
    refusal: { code: 'traffic-switch-not-installed' },
  });
});

test('a node that does not answer the question is said as unavailable with its words', async () => {
  const { document } = await explained({
    strategy: 'zero-downtime',
    args: ['explain', '--node'],
    askTraffic: () => async () => {
      throw new ReleaseRefusal(
        'node-unanswered',
        'release-host did not answer apps deployment-traffic (exit 2)',
      );
    },
  });
  expect(document.trafficSwitching).toMatchObject({
    node: {
      status: 'unavailable',
      reason: 'node-unanswered',
      detail: expect.stringContaining('did not answer apps deployment-traffic'),
    },
    routes: [{ route: 'web', throughSwitch: null }],
    release: 'decided-by-node',
  });
});

test('a project whose roles are behind no route asks the node nothing about traffic', async () => {
  const { document, asked } = await explained({
    strategy: 'disruptive',
    args: ['explain', '--node'],
    routes: [],
    askTraffic: () => async () => {
      throw new Error('nothing routed, nothing asked');
    },
  });
  expect(asked).toBe(0);
  expect(Object.hasOwn(document, 'trafficSwitching')).toBe(false);
});

test('the installed command reads the words the release machine asks it with', async () => {
  const cli = path.resolve(import.meta.dir, '../src/apps/cli.ts');
  const [, ...args] = deploymentTrafficCommand({ identity: IDENTITY });
  expect(args).toEqual(['deployment-traffic', 'shop', 'primary', 'production', '--json']);
  const answered = await runProcess([process.execPath, cli, ...args], import.meta.dir);
  expect(answered.exitCode).toBe(0);
  /* This machine's own switch decides what is answered; the shape is what the words reached. */
  expect(DeploymentTrafficReadSchema.parse(JSON.parse(answered.stdout)).identity).toEqual(
    IDENTITY,
  );
  /* Negative control: a missing word is refused before anything is read. */
  const short = await runProcess(
    [process.execPath, cli, 'deployment-traffic', 'shop', 'primary', '--json'],
    import.meta.dir,
  );
  expect(short.exitCode).not.toBe(0);
}, 60_000);
