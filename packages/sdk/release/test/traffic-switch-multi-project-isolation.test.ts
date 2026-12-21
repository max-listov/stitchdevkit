import { describe, expect, test } from 'bun:test';
import { stopProcessGroup } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  buildTrafficSwitch,
  startTrafficSwitch,
} from '../../../../test/fixtures/traffic-switch-binary.ts';
import {
  type SwitchCanonicalService,
  settleSwitchServicesOnCanonical,
  switchTrafficCapabilities,
} from '../src/adapters/systemd-switch-traffic.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  TrafficSwitchRefusal,
  trafficSwitchClient,
} from '../src/traffic-switch/client.ts';
import {
  assertNoSwitchServiceCollision,
  migrateOwnedLegacySwitchServices,
} from '../src/traffic-switch/service-migration.ts';
import {
  legacyUnscopedSwitchServiceName,
  switchOwnerOf,
  switchServiceName,
} from '../src/traffic-switch/service-name.ts';

const roots = temporaryRoots({ lifetime: 'file' });
let builtBinary: Promise<string> | undefined;
const switchBinary = () => {
  builtBinary ??= roots('multi-project-switch-bin-').then((root) =>
    buildTrafficSwitch(root),
  );
  return builtBinary;
};

const PROJECT_A: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'project-a',
  deploymentId: 'primary',
  environment: 'production',
};

const PROJECT_B: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'project-b',
  deploymentId: 'primary',
  environment: 'production',
};

function startBackend(label: string) {
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) => {
      if (new URL(request.url).pathname === '/health') {
        return new Response(`ok:${label}`, { status: 200 });
      }
      return new Response(label, { status: 200 });
    },
  });
}

function makeService(input: {
  identity: ReleaseObservationIdentity;
  routeId: string;
  port: number;
  host: string;
}): SwitchCanonicalService {
  return {
    name: switchServiceName(input.identity, input.routeId),
    legacyName: legacyUnscopedSwitchServiceName(input.identity, input.routeId),
    owner: switchOwnerOf(input.identity),
    process: input.routeId,
    host: '127.0.0.1',
    canonicalPort: input.port,
    hosts: [input.host],
    pathPrefix: '/',
    healthPath: '/health',
    drainTimeoutMs: 500,
  };
}

async function fetchThroughSwitch(address: string, host: string, path = '/') {
  const response = await fetch(`http://${address}${path}`, {
    headers: { host },
  });
  return { status: response.status, body: await response.text() };
}

describe('multi-project devkit-switch isolation, migration, and collision protection', () => {
  test('two projects sharing primary/production and api/frontend stay isolated and answer through real devkit-switch', async () => {
    const root = await roots('multi-project-real-switch-');
    const started = await startTrafficSwitch(await switchBinary(), root);
    const aApi = startBackend('project-a:api');
    const aFront = startBackend('project-a:frontend');
    const bApi = startBackend('project-b:api');
    const bApiStandby = startBackend('project-b:api:standby');
    const bFront = startBackend('project-b:frontend');
    try {
      const client = trafficSwitchClient({ socketPath: started.controlSocket });
      const servicesA = [
        makeService({
          identity: PROJECT_A,
          routeId: 'api',
          port: aApi.port ?? 0,
          host: 'api.project-a.example.invalid',
        }),
        makeService({
          identity: PROJECT_A,
          routeId: 'frontend',
          port: aFront.port ?? 0,
          host: 'project-a.example.invalid',
        }),
      ];
      const servicesB = [
        makeService({
          identity: PROJECT_B,
          routeId: 'api',
          port: bApi.port ?? 0,
          host: 'api.project-b.example.invalid',
        }),
        makeService({
          identity: PROJECT_B,
          routeId: 'frontend',
          port: bFront.port ?? 0,
          host: 'project-b.example.invalid',
        }),
      ];

      await settleSwitchServicesOnCanonical({ client, services: servicesA });
      await settleSwitchServicesOnCanonical({ client, services: servicesB });

      /* Run an overlap candidate -> final switch on project-b while verifying project-a stays untouched. */
      const bApiService = servicesB[0];
      if (!bApiService) throw new Error('missing project-b api service');
      const overlap = switchTrafficCapabilities({
        client,
        services: [{ ...bApiService, standbyPort: bApiStandby.port ?? 0 }],
        canonicalReleaseSha: async () => 'b'.repeat(40),
      });
      await overlap.prepare();
      await overlap.switchTrafficToCandidate({
        targetSha: 'b'.repeat(40),
        previousShas: ['a'.repeat(40)],
      });
      expect(
        await fetchThroughSwitch(started.address, 'api.project-b.example.invalid'),
      ).toEqual({ status: 200, body: 'project-b:api:standby' });
      expect(
        await fetchThroughSwitch(started.address, 'api.project-a.example.invalid'),
      ).toEqual({ status: 200, body: 'project-a:api' });

      await overlap.switchTrafficToFinal({
        targetSha: 'b'.repeat(40),
        previousShas: ['a'.repeat(40)],
      });

      const status = await client.status();
      expect(status.services.map((s) => s.name).sort()).toEqual([
        'project-a-primary-production-api',
        'project-a-primary-production-frontend',
        'project-b-primary-production-api',
        'project-b-primary-production-frontend',
      ]);
      for (const svc of status.services) {
        expect(svc.owner?.projectId).toBe(
          svc.name.startsWith('project-a-') ? 'project-a' : 'project-b',
        );
      }

      /* Older strict readers calling status without ?includeOwner=1 receive no owner field. */
      const strictStatus = await client.status({ includeOwner: false });
      for (const svc of strictStatus.services) {
        expect(svc.owner).toBeUndefined();
      }

      expect(
        await fetchThroughSwitch(started.address, 'api.project-a.example.invalid'),
      ).toEqual({ status: 200, body: 'project-a:api' });
      expect(
        await fetchThroughSwitch(started.address, 'project-a.example.invalid'),
      ).toEqual({ status: 200, body: 'project-a:frontend' });
      expect(
        await fetchThroughSwitch(started.address, 'api.project-b.example.invalid'),
      ).toEqual({ status: 200, body: 'project-b:api' });
      expect(
        await fetchThroughSwitch(started.address, 'project-b.example.invalid'),
      ).toEqual({ status: 200, body: 'project-b:frontend' });
    } finally {
      aApi.stop(true);
      aFront.stop(true);
      bApi.stop(true);
      bApiStandby.stop(true);
      bFront.stop(true);
      await stopProcessGroup(started.process);
    }
  }, 120_000);

  test('atomically migrates owned legacy unscoped keys without dropping live traffic and never steals another project legacy key', async () => {
    const root = await roots('legacy-migration-real-switch-');
    const started = await startTrafficSwitch(await switchBinary(), root);
    const aApi = startBackend('project-a:api');
    const bApi = startBackend('project-b:api');
    try {
      const client = trafficSwitchClient({ socketPath: started.controlSocket });

      /* Seed legacy unscoped service belonging to project-a (without owner metadata). */
      await client.deploy('primary-production-api', {
        target: `127.0.0.1:${aApi.port}`,
        hosts: ['api.project-a.example.invalid'],
        health: { path: '/health', timeoutMs: 3_000 },
      });

      /* Deploying project-b MUST NOT steal or rename project-a's legacy unscoped key. */
      const bService = makeService({
        identity: PROJECT_B,
        routeId: 'api',
        port: bApi.port ?? 0,
        host: 'api.project-b.example.invalid',
      });
      await settleSwitchServicesOnCanonical({ client, services: [bService] });
      const afterB = await client.status();
      expect(afterB.services.map((s) => s.name).sort()).toEqual([
        'primary-production-api',
        'project-b-primary-production-api',
      ]);

      /* Now run continuous HTTP traffic against project-a while migrating its legacy key. */
      let stopLoad = false;
      let okCount = 0;
      let failCount = 0;
      const loadLoop = Promise.all(
        Array.from({ length: 4 }, async () => {
          while (!stopLoad) {
            const answer = await fetchThroughSwitch(
              started.address,
              'api.project-a.example.invalid',
            );
            if (answer.status === 200 && answer.body === 'project-a:api') okCount += 1;
            else failCount += 1;
          }
        }),
      );
      let migrated: Awaited<ReturnType<typeof migrateOwnedLegacySwitchServices>>;
      try {
        const aService = makeService({
          identity: PROJECT_A,
          routeId: 'api',
          port: aApi.port ?? 0,
          host: 'api.project-a.example.invalid',
        });
        migrated = await migrateOwnedLegacySwitchServices({
          client,
          services: [aService],
        });
        await settleSwitchServicesOnCanonical({ client, services: [aService] });
      } finally {
        stopLoad = true;
        await loadLoop;
      }

      expect(migrated).toMatchObject([
        {
          from: 'primary-production-api',
          to: 'project-a-primary-production-api',
          owner: switchOwnerOf(PROJECT_A),
        },
      ]);
      expect(failCount).toBe(0);
      expect(okCount).toBeGreaterThan(0);

      const afterMigration = await client.status();
      expect(afterMigration.services.map((s) => s.name).sort()).toEqual([
        'project-a-primary-production-api',
        'project-b-primary-production-api',
      ]);
      expect(
        afterMigration.services.find((s) => s.name === 'project-a-primary-production-api')
          ?.owner,
      ).toEqual(switchOwnerOf(PROJECT_A));
      expect(
        await fetchThroughSwitch(started.address, 'api.project-a.example.invalid'),
      ).toEqual({ status: 200, body: 'project-a:api' });
      expect(
        await fetchThroughSwitch(started.address, 'api.project-b.example.invalid'),
      ).toEqual({ status: 200, body: 'project-b:api' });
    } finally {
      aApi.stop(true);
      bApi.stop(true);
      await stopProcessGroup(started.process);
    }
  }, 120_000);

  test('refuses cross-project service overwrite and host hijack in both SDK preflight and Go switch', async () => {
    const root = await roots('collision-refusal-real-switch-');
    const started = await startTrafficSwitch(await switchBinary(), root);
    const aApi = startBackend('project-a:api');
    const bApi = startBackend('project-b:api');
    try {
      const client = trafficSwitchClient({ socketPath: started.controlSocket });
      const aService = makeService({
        identity: PROJECT_A,
        routeId: 'api',
        port: aApi.port ?? 0,
        host: 'api.project-a.example.invalid',
      });
      await settleSwitchServicesOnCanonical({ client, services: [aService] });

      /* 1. Go switch refuses cross-project overwrite of same service name with owner-conflict. */
      const overwriteErr = await client
        .deploy(aService.name, {
          target: `127.0.0.1:${bApi.port}`,
          hosts: ['api.project-b.example.invalid'],
          owner: switchOwnerOf(PROJECT_B),
          health: { path: '/health', timeoutMs: 2_000 },
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      if (!(overwriteErr instanceof TrafficSwitchRefusal)) {
        throw new Error(`expected TrafficSwitchRefusal, got ${String(overwriteErr)}`);
      }
      expect(overwriteErr.code).toBe('owner-conflict');

      /* 2. Go switch refuses cross-project host hijack with route-conflict naming existing owner. */
      const hijackErr = await client
        .deploy('project-b-primary-production-api', {
          target: `127.0.0.1:${bApi.port}`,
          hosts: ['api.project-a.example.invalid'],
          owner: switchOwnerOf(PROJECT_B),
          health: { path: '/health', timeoutMs: 2_000 },
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      if (!(hijackErr instanceof TrafficSwitchRefusal)) {
        throw new Error(`expected TrafficSwitchRefusal, got ${String(hijackErr)}`);
      }
      expect(hijackErr.code).toBe('route-conflict');
      expect(hijackErr.message).toContain('project-a/primary/production');

      /* 3. SDK collision preflight refuses both overwrite and host hijack loudly before mutating switch. */
      const status = await client.status();
      expect(() =>
        assertNoSwitchServiceCollision({
          status,
          service: {
            ...aService,
            owner: switchOwnerOf(PROJECT_B),
            canonicalPort: bApi.port ?? 0,
            hosts: ['api.project-b.example.invalid'],
          },
        }),
      ).toThrow('traffic-switch-service-collision');

      const hijackService = makeService({
        identity: PROJECT_B,
        routeId: 'api',
        port: bApi.port ?? 0,
        host: 'api.project-a.example.invalid',
      });
      await expect(
        settleSwitchServicesOnCanonical({ client, services: [hijackService] }),
      ).rejects.toThrow('traffic-switch-service-collision');

      /* Project A stayed serving untouched throughout every refused attempt. */
      expect(
        await fetchThroughSwitch(started.address, 'api.project-a.example.invalid'),
      ).toEqual({ status: 200, body: 'project-a:api' });
    } finally {
      aApi.stop(true);
      bApi.stop(true);
      await stopProcessGroup(started.process);
    }
  }, 120_000);
});
