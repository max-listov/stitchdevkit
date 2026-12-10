import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  createBunRuntimeAdapter,
  createSystemdSupervisor,
} from '../src/adapters/index.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { readThisNodeDeploymentTraffic } from '../src/deployment/deployment-traffic.ts';
import { httpAvailabilityMeasurement } from '../src/index.ts';
import { explainedTrafficSwitching } from '../src/release/project-explain-traffic.ts';
import { bindTestNodeFacts } from './fixtures/bound-release-project.ts';
import { HandoffSystemdDriver, TARGET_SHA } from './fixtures/systemd-handoff-fixture.ts';

const tempRoot = temporaryRoots();

describe('systemd supervisor automatic traffic-switch wiring (no public TargetBindingHandoff API)', () => {
  test('removes TargetBindingHandoff symbols from public adapters and rejects targetBindingHandoff on createSystemdSupervisor', async () => {
    const adapterIndexSource = await readFile(
      path.resolve(import.meta.dir, '../src/adapters/index.ts'),
      'utf8',
    );
    expect(adapterIndexSource).not.toContain('TargetBindingHandoff');

    const supervisor = createSystemdSupervisor({
      processes: { api: { unit: 'api.service' } },
      // @ts-expect-error targetBindingHandoff is no longer accepted on createSystemdSupervisor
      targetBindingHandoff: undefined,
    });
    expect(supervisor.capabilities).toEqual({ targetBindingHandoff: true });
  });

  test('releaseDeployConfig project with a route switches through the traffic switch with zero switching words in the declaration', async () => {
    const runtimeRoot = await tempRoot('auto-switch-wiring-');
    const driver = new HandoffSystemdDriver();
    const project = defineReleaseProject({
      id: 'plain-routed-app',
      branch: 'main',
      githubWorkflow: 'deploy.yml',
      environmentLink: '.env',
      verificationReportFile: 'runtime/verification.json',
      attemptReportFile: 'runtime/attempt.json',
      bootstrapSeedMarkerFile: 'runtime/bootstrap.json',
      stateDirectories: ['logs', 'runtime'],
      retainedReleases: 3,
      lockWaitSeconds: 120,
      environmentNames: { required: [], ports: ['API_PORT'], database: [] },
      runtime: createBunRuntimeAdapter({
        packageFile: 'package.json',
        lockfile: 'bun.lock',
      }),
      /* Zero mention of traffic switching or handoff in the supervisor declaration. */
      processSupervisor: createSystemdSupervisor({
        driver,
        processes: {
          api: {
            unit: 'plain-routed-api.service',
            boot: {
              launcher: '/usr/bin/env',
              args: [],
              user: 'app',
              group: 'app',
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:4000/ready',
                timeoutMs: 2_000,
              },
            },
          },
        },
      }),
      processActivation: { targetBindingStrategy: 'zero-downtime' },
      availabilityMeasurement: httpAvailabilityMeasurement({
        probeId: 'api-ready',
        sampleIntervalMs: 500,
        preWindowMs: 500,
        postWindowMs: 500,
        timeoutMs: 5_000,
        requestTimeoutMs: 500,
        targets: [{ id: 'api-ready', url: 'http://127.0.0.1:4000/ready' }],
      }),
      observation: {
        enabled: true,
        deploymentId: 'primary',
        environment: 'production',
      },
      runtimeManifest: {
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            id: 'api',
            kind: 'systemd',
            unit: 'plain-routed-api.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            resourceBudget: { memoryMb: 256, cpuPercent: 100 },
            operator: { app: 'plain-routed-app', process: 'api' },
          },
        ],
        routes: [{ id: 'api', targetId: 'api' }],
      },
      commands: {
        gates: { executable: 'bun', args: ['run', 'check'] },
        install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
        build: { executable: 'bun', args: ['run', 'build'] },
      },
      candidate: { ttlSeconds: 600, identityFiles: ['bun.lock'] },
      runtimeErrorSignals: { errorLog: [], combinedLog: ['FATAL'] },
      processes: [
        {
          name: 'api',
          cwd: '.',
          executable: 'dist/api.js',
          outputs: ['dist'],
          runtimeStatePaths: [],
          stateRootEnv: [],
          portEnv: ['API_PORT'],
          logs: {
            out: 'logs/api.out',
            error: 'logs/api.err',
            combined: 'logs/api.log',
          },
        },
      ],
      probes: [
        {
          id: 'api-ready',
          phase: 'post-activation',
          async verify() {
            return { responseStatus: 200 };
          },
        },
      ],
      recovery: {
        verificationFailure: {
          withoutDatabaseChanges: 'rollback',
          withDatabaseChanges: 'manual',
        },
      },
    });

    const deployConfig = defineReleaseDeployConfig({
      project,
      projectRoot: runtimeRoot,
      artifactRoot: path.join(runtimeRoot, 'artifacts'),
      runnerEntrypoint: path.join(runtimeRoot, 'scripts/release/runner.ts'),
    });

    expect(deployConfig.project.processSupervisor.capabilities).toEqual({
      targetBindingHandoff: true,
    });
    expect(deployConfig.project.processSupervisor.explainTrafficSwitching).toBeFunction();
    expect(
      deployConfig.project.processSupervisor.preflightTargetBindingHandoff,
    ).toBeFunction();
    expect(deployConfig.project.processSupervisor.routeUpstreams).toBeFunction();

    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: 'plain-routed-app',
      deploymentId: 'primary',
      environment: 'production',
    };
    const explained = await explainedTrafficSwitching({
      project: deployConfig.project,
      ask: async () =>
        readThisNodeDeploymentTraffic({
          identity,
          observe: async () => ({
            status: 'answering',
            listen: '127.0.0.1:8080',
            version: 'test',
            services: ['primary-production-api'],
          }),
          installed: async () => [
            { identity, routeId: 'api', upstream: 'http://127.0.0.1:8080' },
          ],
        }),
    });
    expect(explained).toEqual({
      strategy: 'zero-downtime',
      node: { status: 'answering', listen: '127.0.0.1:8080', version: 'test' },
      routes: [
        {
          route: 'api',
          process: 'api',
          service: 'primary-production-api',
          throughSwitch: true,
        },
      ],
      roles: [{ process: 'api', singleInstance: false, mode: 'overlap' }],
      release: 'moves-through-switch',
      refusal: null,
    });

    /* Confirm preflight runs against the node's traffic switch automatically without any handoff config. */
    const releaseRoot = path.join(runtimeRoot, 'releases', TARGET_SHA);
    await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
    await writeFile(
      path.join(releaseRoot, '.release/runtime-manifest.json'),
      JSON.stringify({
        ...deployConfig.project.runtimeManifest,
        routes: [{ id: 'api', targetId: 'api', upstream: 'http://127.0.0.1:4000' }],
      }),
    );
    await expect(
      deployConfig.project.processSupervisor.preflightTargetBindingHandoff?.(
        {
          project: bindTestNodeFacts(deployConfig.project, { runtimeRoot }),
          sha: TARGET_SHA,
          releaseRoot,
          currentLink: path.join(runtimeRoot, 'current'),
          stateRoot: path.join(runtimeRoot, 'state'),
          issuedPorts: { API_PORT: '4000' },
        },
        { actions: { api: 'reconcile' }, targetBindingStrategy: 'zero-downtime' },
      ),
    ).rejects.toThrow('traffic-switch-not-installed');
  });
});
