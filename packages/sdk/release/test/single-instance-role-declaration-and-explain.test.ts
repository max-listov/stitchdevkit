import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { explainSwitchTraffic } from '../src/adapters/systemd-switch-explain.ts';
import type { ManagedBootProbe } from '../src/contract/boot-probe.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { TRAFFIC_SWITCH_DEFAULT_PAUSE_MS } from '../src/contract/single-instance.ts';
import { readThisNodeDeploymentTraffic } from '../src/deployment/deployment-traffic.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { createStandbySystemdUnits } from '../src/supervisor/systemd-standby-units.ts';
import { TRAFFIC_SWITCH_MAX_PAUSE_MS } from '../src/traffic-switch/contract.ts';
import { switchServiceFindings } from '../src/traffic-switch/node-services.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import {
  HandoffSystemdDriver,
  makeHandoffProject,
  TARGET_SHA,
} from './fixtures/systemd-handoff-fixture.ts';
import { switchInMemory } from './fixtures/traffic-switch-in-memory.ts';

const tempRoot = temporaryRoots();
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'zero-downtime-systemd',
  deploymentId: 'primary',
  environment: 'production',
};

describe('single-instance role declaration, explain, and doctor pause findings', () => {
  test('accepts singleInstance on managed roles, presets, and shorthand, refuses scheduled roles and top-level multi-role, and skips standby units', () => {
    const apiPreset = bunApiRole({
      id: 'api',
      entrypoint: 'dist/api.js',
      singleInstance: { maxPauseMs: 15_000 },
    });
    const webPreset = nextAppRole({
      id: 'web',
      entrypoint: '.next/standalone/server.js',
      singleInstance: true,
    });
    expect(apiPreset.singleInstance).toEqual({ maxPauseMs: 15_000 });
    expect(webPreset.singleInstance).toBe(true);

    const managed = boundManagedApplicationRelease({
      application: {
        id: 'desk',
        entrypoint: 'dist/api.js',
        inputs: ['src/**'],
        outputs: ['dist'],
        scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
        resourceBudget: { memoryMb: 256, cpuPercent: 50 },
        routes: [{ id: 'api', targetId: 'api' }],
        roles: [
          {
            id: 'api',
            entrypoint: 'dist/api.js',
            unit: 'desk-api.service',
            portEnvironmentName: 'API_PORT',
            readiness: { kind: 'http', path: '/ready', timeoutMs: 2_000 },
            singleInstance: { maxPauseMs: 15_000 },
            exclusive: { resource: 'sqlite:desk' },
          },
          {
            id: 'web',
            entrypoint: 'dist/web.js',
            unit: 'desk-web.service',
            portEnvironmentName: 'WEB_PORT',
            readiness: { kind: 'http', path: '/ready', timeoutMs: 2_000 },
          },
        ],
        runtime: {
          unit: 'desk-api.service',
          launcher: '/usr/bin/bun',
          user: 'desk',
          group: 'desk',
          probe: { kind: 'http', path: '/ready', timeoutMs: 2_000 },
        },
      },
      project: {
        branch: 'main',
        sshHost: 'release-host',
        runtimeRoot: '/srv/desk',
        stateDirectories: ['logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
        processActivation: { targetBindingStrategy: 'zero-downtime' },
      },
      observation: { deploymentId: 'primary', environment: 'production' },
    });

    expect(
      managed.project.processes.find((p) => p.name === 'desk-api')?.singleInstance,
    ).toEqual({ maxPauseMs: 15_000 });
    expect(
      managed.project.processes.find((p) => p.name === 'desk-web')?.singleInstance,
    ).toBeUndefined();

    /* Single-instance role renders no standby unit, while overlap sibling still gets one. */
    const standbys = createStandbySystemdUnits({
      project: managed.project,
      releaseSha: TARGET_SHA,
      issuedPorts: { API_PORT: '4000', WEB_PORT: '3000' },
      standbyPorts: { API_PORT: '4900', WEB_PORT: '3900' },
    });
    expect(standbys.map((u) => u.processName)).toEqual(['desk-web']);

    const baseDecl: z.input<typeof ManagedApplicationReleaseDeclarationSchema> = {
      schema: 'managed-application-release/v1',
      id: 'desk',
      packageRoot: '.',
      entrypoint: 'dist/api.js',
      inputs: ['src/**'],
      databaseInputs: [],
      outputs: ['dist'],
      scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      stateRootEnvironment: [],
      shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
      routes: [],
      roles: [],
      runtime: {
        unit: 'desk.service',
        launcher: '/usr/bin/bun',
        args: [],
        user: 'desk',
        group: 'desk',
        nodeSockets: [],
        nodeDirectories: [],
        wireServices: [],
        probe: { kind: 'application-state', timeoutMs: 2_000 },
      },
    };
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse({
        ...baseDecl,
        singleInstance: true,
        roles: [{ id: 'api', entrypoint: 'dist/api.js' }],
      }),
    ).toThrow('declares singleInstance on each role');
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse({
        ...baseDecl,
        roles: [
          {
            id: 'nightly',
            entrypoint: 'dist/job.js',
            schedule: { schedule: { calendar: 'daily' }, timeoutMs: 60_000 },
            singleInstance: true,
          },
        ],
      }),
    ).toThrow('singleInstance');
  });

  test('explain outputs trafficSwitching.roles with singleInstance mode/maxPauseMs and refuses maxPauseMs above ceiling', async () => {
    const root = await tempRoot('single-instance-explain-');
    const probe: ManagedBootProbe = {
      kind: 'http',
      url: 'http://127.0.0.1:4000/ready',
      timeoutMs: 2_000,
    };
    const zeroDowntime: { targetBindingStrategy: 'zero-downtime' } = {
      targetBindingStrategy: 'zero-downtime',
    };
    const mixedProject = {
      ...makeHandoffProject(root, new HandoffSystemdDriver(), undefined, {
        probe,
        routes: [
          { id: 'api', targetId: 'api' },
          { id: 'web', targetId: 'web' },
        ],
        singleInstance: { api: { maxPauseMs: 15_000 } },
      }),
      processActivation: zeroDowntime,
    };
    const runtime = {
      processes: mixedProject.processSupervisor.runtimeBindings?.processes ?? {},
    };
    const read = await readThisNodeDeploymentTraffic({
      identity: IDENTITY,
      targetRoot: root,
      observe: async () => ({
        status: 'answering',
        listen: '127.0.0.1:8080',
        version: 'test',
        services: [
          'zero-downtime-systemd-primary-production-api',
          'zero-downtime-systemd-primary-production-web',
        ],
      }),
      installed: async () => [
        { identity: IDENTITY, routeId: 'api', upstream: 'http://127.0.0.1:8080' },
        { identity: IDENTITY, routeId: 'web', upstream: 'http://127.0.0.1:8080' },
      ],
    });
    const mixed = explainSwitchTraffic({
      project: mixedProject,
      runtime,
      node: { status: 'answered', read },
    });
    expect(mixed.roles).toEqual([
      { process: 'api', singleInstance: true, mode: 'pause', maxPauseMs: 15_000 },
      { process: 'web', singleInstance: false, mode: 'overlap' },
      { process: 'worker', singleInstance: false, mode: 'unrouted' },
    ]);

    const pureProject = {
      ...makeHandoffProject(root, new HandoffSystemdDriver(), undefined, {
        probe,
        routes: [{ id: 'api', targetId: 'api' }],
        singleInstance: { api: true },
      }),
      processActivation: zeroDowntime,
    };
    const apiBinding = pureProject.processSupervisor.runtimeBindings?.processes.api;
    if (!apiBinding) throw new Error('missing api systemd binding');
    const pureApiRuntime = { processes: { api: apiBinding } };
    const pureExplained = explainSwitchTraffic({
      project: pureProject,
      runtime: pureApiRuntime,
      node: { status: 'answered', read },
    });
    expect(pureExplained.release).toBe('pauses-through-switch');
    expect(pureExplained.roles).toEqual([
      {
        process: 'api',
        singleInstance: true,
        mode: 'pause',
        maxPauseMs: TRAFFIC_SWITCH_DEFAULT_PAUSE_MS,
      },
    ]);

    /* Exceeding switch ceiling refuses in explain even without --node. */
    const tooLongProject = {
      ...makeHandoffProject(root, new HandoffSystemdDriver(), undefined, {
        probe,
        routes: [{ id: 'api', targetId: 'api' }],
        singleInstance: { api: { maxPauseMs: TRAFFIC_SWITCH_MAX_PAUSE_MS + 1 } },
      }),
      processActivation: zeroDowntime,
    };
    const refused = explainSwitchTraffic({
      project: tooLongProject,
      runtime: pureApiRuntime,
    });
    expect(refused.release).toBe('refused');
    expect(refused.refusal?.code).toBe('traffic-switch-pause-exceeds-ceiling');
  });

  test('doctor switchServiceFindings still reports switch-service-paused for a stuck paused service', async () => {
    const routing = switchInMemory({
      'zero-downtime-systemd-primary-production-api': '127.0.0.1:4000',
    });
    routing.pause('zero-downtime-systemd-primary-production-api');
    const status = await routing.client.status();
    const findings = switchServiceFindings(status, [
      {
        name: 'zero-downtime-systemd-primary-production-api',
        route: 'api',
        target: '127.0.0.1:4000',
      },
    ]);
    expect(findings.map((entry) => entry.finding)).toContain('switch-service-paused');
  });
});
