import { describe, expect, test } from 'bun:test';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { bunApi, defineApp, nextApp } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import {
  addressBootProbe,
  DeclaredBootProbeSchema,
  ManagedBootProbeSchema,
} from '../src/contract/boot-probe.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { DevStandReadinessSchema, defineDevStand } from '../src/dev-stand/contract.ts';
import { devStandFromApp } from '../src/dev-stand/from-app.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { readyDevStand } from '../src/dev-stand/overview.ts';
import { waitForDevStandRoleReadiness } from '../src/dev-stand/readiness.ts';
import { createHostAppsReadiness } from '../src/host-apps/readiness.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';

const tempRoot = temporaryRoots();
const PROXY_HEADERS = {
  Host: 'app.example.invalid',
  'X-Forwarded-Proto': 'https',
};

async function startProxyOriginGuardServer(): Promise<{
  port: number;
  url: string;
  close: () => Promise<void>;
}> {
  const server = createServer((request, response) => {
    const validHost = request.headers.host === 'app.example.invalid';
    const validProto = request.headers['x-forwarded-proto'] === 'https';
    if (!validHost || !validProto) {
      response.writeHead(400, { 'content-type': 'text/plain' });
      response.end('Invalid proxy origin');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('expected TCP loopback address');
  }
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}/health`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('HTTP probe headers across boot probes, release readiness, and DEV stands', () => {
  test('ManagedBootProbeSchema, DeclaredBootProbeSchema, and DevStandReadinessSchema accept safe headers and reject CRLF/control chars', () => {
    const parsedHttp = ManagedBootProbeSchema.parse({
      kind: 'http',
      url: 'http://127.0.0.1:4100/health',
      timeoutMs: 2_000,
      headers: PROXY_HEADERS,
    });
    expect(parsedHttp).toEqual({
      kind: 'http',
      url: 'http://127.0.0.1:4100/health',
      timeoutMs: 2_000,
      headers: PROXY_HEADERS,
    });

    const parsedRole = DeclaredBootProbeSchema.parse({
      kind: 'http',
      path: '/health',
      timeoutMs: 2_000,
      headers: PROXY_HEADERS,
    });
    const addressed = addressBootProbe(parsedRole, {
      process: 'api',
      variable: 'PORT',
      port: '4100',
    });
    expect(addressed).toEqual({
      kind: 'http',
      url: 'http://127.0.0.1:4100/health',
      timeoutMs: 2_000,
      headers: PROXY_HEADERS,
    });

    const parsedDev = DevStandReadinessSchema.parse({
      kind: 'http',
      url: 'http://127.0.0.1:4100/health',
      timeoutMs: 5_000,
      headers: PROXY_HEADERS,
    });
    expect(parsedDev.headers).toEqual(PROXY_HEADERS);

    /* Negative controls: CRLF, NUL, non-Latin1 Unicode, case-duplicate names, and malformed header names are refused. */
    for (const badHeaders of [
      { Host: 'app.example.invalid\r\nX-Injected: 1' },
      { Host: 'app.example.invalid\u0000' },
      { Host: 'app.example.invalid', 'X-Note': 'non-latin1-\u0100' },
      { Host: 'a.example.invalid', host: 'b.example.invalid' },
      { 'Bad Header': 'value' },
      { 'Bad:Name': 'value' },
    ]) {
      expect(
        ManagedBootProbeSchema.safeParse({
          kind: 'http',
          url: 'http://127.0.0.1:4100/health',
          timeoutMs: 2_000,
          headers: badHeaders,
        }).success,
      ).toBe(false);
      expect(
        DevStandReadinessSchema.safeParse({
          kind: 'http',
          url: 'http://127.0.0.1:4100/health',
          timeoutMs: 5_000,
          headers: badHeaders,
        }).success,
      ).toBe(false);
    }
  });

  test('systemd HostAppsDriver.probe, release readiness probe, and DevStandHostDriver.probeHttp transmit configured headers', async () => {
    const server = await startProxyOriginGuardServer();
    try {
      const hostDriver = createDefaultHostAppsDriver();
      const readiness = createHostAppsReadiness({
        driver: hostDriver,
        now: () => new Date(),
        nowMs: () => Date.now(),
        sleep: async () => undefined,
      });

      /* Without headers, the proxy-origin guard returns 400 so boot probe fails. */
      const withoutHeaders = await readiness.waitForReadiness({
        kind: 'http',
        url: server.url,
        timeoutMs: 200,
      });
      expect(withoutHeaders.outcome).toBe('readiness-timeout');

      /* With Host + X-Forwarded-Proto headers, boot probe succeeds immediately. */
      const withHeaders = await readiness.waitForReadiness({
        kind: 'http',
        url: server.url,
        timeoutMs: 2_000,
        headers: PROXY_HEADERS,
      });
      expect(withHeaders.outcome).toBe('ready');

      /* DEV stand readiness (waitForDevStandRoleReadiness + readyDevStand) sends headers too. */
      const devDriver = createDefaultDevStandHostDriver({
        platform: 'linux',
        policyDir: await tempRoot('probe-headers-policy-'),
        stateRoot: await tempRoot('probe-headers-state-'),
        systemdUnitDir: await tempRoot('probe-headers-units-'),
        showUnits: async (units) =>
          new Map(
            units.map((unit) => [
              unit,
              {
                unit,
                loadState: 'loaded',
                activeState: 'active',
                subState: 'running',
                fragmentPath: `/etc/systemd/system/${unit}`,
                controlGroup: `/dev-stands.slice/${unit}`,
                mainPid: 4242,
                memoryCurrentBytes: 1024,
              },
            ]),
          ),
        listeningPorts: async () => [Number(new URL(server.url).port)],
        sleep: async () => undefined,
      });
      const declaration = defineDevStand({
        id: 'proxy-guarded',
        roles: [
          {
            id: 'api',
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'dev'] },
            memoryPause: { mode: 'pausable', reason: 'dev api' },
            readiness: {
              kind: 'http',
              url: server.url,
              timeoutMs: 2_000,
              headers: PROXY_HEADERS,
            },
          },
        ],
      });
      const [apiRole] = declaration.roles;
      if (!apiRole) throw new Error('expected api role');
      await expect(
        waitForDevStandRoleReadiness(apiRole, 'proxy-guarded-api-dev.service', devDriver),
      ).resolves.toBeUndefined();
      const ready = await readyDevStand({
        declaration,
        driver: devDriver,
      });
      expect(ready.ready).toBe(true);

      /* Negative control: DEV stand readiness without headers gets HTTP 400. */
      const bareDeclaration = defineDevStand({
        id: 'proxy-guarded-bare',
        roles: [
          {
            id: 'api',
            cwd: '.',
            command: { executable: 'bun', args: ['run', 'dev'] },
            memoryPause: { mode: 'pausable', reason: 'dev api' },
            readiness: {
              kind: 'http',
              url: server.url,
              timeoutMs: 1_000,
            },
          },
        ],
      });
      const bareReady = await readyDevStand({
        declaration: bareDeclaration,
        driver: devDriver,
      });
      expect(bareReady.ready).toBe(false);
      expect(bareReady.roles[0]?.waitingOn).toContain('answered 400');

      /* Release-time derived readiness probe in expandApp / bunApiRole / nextAppRole passes headers. */
      const repo = await tempRoot('probe-headers-app-');
      await mkdir(path.join(repo, 'apps/api/src'), { recursive: true });
      await mkdir(path.join(repo, 'apps/web'), { recursive: true });
      await mkdir(path.join(repo, 'node_modules'), { recursive: true });
      await symlink(devkitPackageRoot, path.join(repo, 'node_modules/stitchdevkit'));
      await writeFile(
        path.join(repo, 'package.json'),
        JSON.stringify({
          name: 'proxy-app',
          version: '2026.12.10.1',
          private: true,
          workspaces: ['apps/*'],
          scripts: { check: 'true', test: 'true' },
        }),
      );
      await writeFile(
        path.join(repo, 'apps/api/package.json'),
        JSON.stringify({ name: '@proxy/api', scripts: { build: 'true' } }),
      );
      await writeFile(
        path.join(repo, 'apps/web/package.json'),
        JSON.stringify({ name: '@proxy/web', scripts: { build: 'true' } }),
      );

      expect(
        bunApiRole({ id: 'api', dir: 'apps/api', healthHeaders: PROXY_HEADERS })
          .readiness,
      ).toMatchObject({ kind: 'http', path: '/health', headers: PROXY_HEADERS });
      expect(
        nextAppRole({ id: 'web', dir: 'apps/web', healthHeaders: PROXY_HEADERS })
          .readiness,
      ).toMatchObject({ kind: 'http', path: '/api/health', headers: PROXY_HEADERS });

      const app = defineApp({
        id: 'proxy-app',
        roles: {
          api: bunApi({
            dir: 'apps/api',
            health: { path: '/health', json: { ok: true }, headers: PROXY_HEADERS },
          }),
          web: nextApp({
            dir: 'apps/web',
            health: { path: '/health', headers: PROXY_HEADERS },
          }),
        },
      });
      const expanded = await expandApp(app, repo);
      const apiProbe = expanded.project.probes.find(
        (probe) => probe.id === 'api-readiness',
      );
      const apiProcess = expanded.project.processes.find(
        (process) => process.name === apiProbe?.process,
      );
      const portVar = apiProcess?.portEnv?.[0];
      expect(apiProbe).toBeDefined();
      expect(apiProcess).toBeDefined();
      expect(portVar).toBeDefined();
      if (!apiProcess || !portVar)
        throw new Error('expected derived api process and port');
      const sha = 'a'.repeat(40);
      const releaseRoot = '/srv/proxy-app/releases/a';
      const { productRelease, ...restProject } = expanded.project;
      const boundProject: ReleaseProject = {
        ...restProject,
        sshHost: 'node.example.invalid',
        repositoryRoot: repo,
        runtimeRoot: '/srv/proxy-app',
        environmentFile: '/etc/proxy-app/env',
        deploymentReaders: [],
        ...(productRelease !== undefined
          ? {
              productRelease: {
                ...productRelease,
                registryFile: '/srv/proxy-app/state/product-releases.json',
              },
            }
          : {}),
      };
      await expect(
        apiProbe?.verify({
          project: boundProject,
          sha,
          releaseRoot,
          stateRoot: '/srv/proxy-app/state',
          environment: {},
          processBindings: {
            [apiProcess.name]: {
              sha,
              releaseRoot,
              outputs: {},
              releaseEnvironment: { [portVar]: String(server.port) },
            },
          },
        }),
      ).resolves.toBeUndefined();

      const devDerived = await devStandFromApp({
        candidate: app,
        projectRoot: await realpath(repo),
        stateRoot: await tempRoot('probe-headers-dev-state-'),
        policyDir: await tempRoot('probe-headers-dev-policy-'),
        persistReservations: false,
      });
      expect(
        devDerived.declaration.roles.find((role) => role.id === 'api')?.readiness,
      ).toMatchObject({ kind: 'http', headers: PROXY_HEADERS });
    } finally {
      await server.close();
    }
  });
});
