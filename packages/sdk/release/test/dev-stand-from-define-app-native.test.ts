import { expect } from 'bun:test';
import { chmod, mkdir, realpath, symlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { sliceCgroupPath } from '../src/run/envelope.ts';
import { PROBE_ACCOUNT, unitProperty } from './fixtures/real-systemd-release.ts';

/*
 * Real systemd native proof for D6: `devkit dev` starts, verifies readiness, observes ports,
 * preserves reserved development ports across restarts, and removes a multi-role DEV stand
 * declared solely in `devkit.config.ts` (`defineApp`), with no `devkit.dev.ts`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);
const APP_INDEX = path.resolve(import.meta.dir, '../src/app/index.ts');

function httpServerSource(input: { path: string; body: string }): string {
  return [
    'const port = Number(process.env.PORT);',
    "if (!Number.isInteger(port) || port <= 0) throw new Error('missing PORT');",
    'Bun.serve({',
    "  hostname: '127.0.0.1',",
    '  port,',
    '  fetch(request) {',
    '    const url = new URL(request.url);',
    `    if (url.pathname === ${JSON.stringify(input.path)}) {`,
    `      return new Response(${JSON.stringify(input.body)}, { headers: { 'content-type': 'application/json' } });`,
    '    }',
    "    return new Response('not found', { status: 404 });",
    '  },',
    '});',
    '',
  ].join('\n');
}

/** A site whose first page is behind a redirect and is made from what the API answers. */
const SITE_SOURCE = `
const { PORT, PUBLIC_URL, API_URL, API_PUBLIC_URL, WEB_PUBLIC_URL, FILE_ONLY } = process.env;
Bun.serve({
  hostname: '127.0.0.1',
  port: Number(PORT),
  async fetch(request) {
    if (new URL(request.url).pathname === '/')
      return Response.redirect(PUBLIC_URL + '/home', 307);
    if (await Bun.file('broken').exists()) {
      console.error('the page is broken on purpose');
      return new Response('broken', { status: 500 });
    }
    const api = await (await fetch(API_URL + '/health')).json();
    return Response.json({ api, PUBLIC_URL, API_URL, API_PUBLIC_URL, WEB_PUBLIC_URL, FILE_ONLY });
  },
});
`;

async function activeParents(slice: string): Promise<string[]> {
  const active: string[] = [];
  for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1))
    if ((await unitProperty(parent, 'ActiveState')) === 'active') active.push(parent);
  return active;
}

nativeTest(
  'devkit-dev starts a multi-role DEV stand directly from devkit.config.ts (defineApp) on real systemd with development port reservations',
  async () => {
    const repo = await roots.shortRoot('devkit-probe-app-');
    await chmod(repo, 0o755);
    await mkdir(path.join(repo, 'apps/api'), { recursive: true });
    await mkdir(path.join(repo, 'apps/web'), { recursive: true });
    await chmod(path.join(repo, 'apps'), 0o755);
    await chmod(path.join(repo, 'apps/api'), 0o755);
    await chmod(path.join(repo, 'apps/web'), 0o755);
    await mkdir(path.join(repo, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(repo, 'node_modules/stitchdevkit'));

    const id = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const slice = `${id}.slice`;
    const units = [`${id}-api-dev.service`, `${id}-web-dev.service`, slice];

    await writeFileExactMode(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: id,
        private: true,
        scripts: { check: 'true', test: 'true' },
      }),
      { mode: 0o644 },
    );
    await writeFileExactMode(
      path.join(repo, 'apps/api/package.json'),
      JSON.stringify({ name: `@${id}/api`, scripts: { build: 'true' } }),
      { mode: 0o644 },
    );
    await writeFileExactMode(
      path.join(repo, 'apps/web/package.json'),
      JSON.stringify({ name: `@${id}/web`, scripts: { build: 'true' } }),
      { mode: 0o644 },
    );
    await writeFileExactMode(
      path.join(repo, 'apps/api/server.js'),
      httpServerSource({ path: '/health', body: '{"ok":true}' }),
      { mode: 0o644 },
    );
    await writeFileExactMode(path.join(repo, 'apps/web/server.js'), SITE_SOURCE, {
      mode: 0o644,
    });
    /* What a start without a stand needs: the stand's own port and addresses win over it. */
    await writeFileExactMode(
      path.join(repo, '.env'),
      [
        'PORT=1',
        'API_URL=http://127.0.0.1:1',
        'WEB_PUBLIC_URL=http://127.0.0.1:1',
        'API_PUBLIC_URL=http://127.0.0.1:1',
        'FILE_ONLY="kept 100% $HOME"',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );
    await writeFileExactMode(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunApi, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        `  id: ${JSON.stringify(id)},`,
        `  dev: { slice: ${JSON.stringify(slice)} },`,
        '  roles: {',
        '    api: bunApi({',
        "      dir: 'apps/api',",
        "      health: { path: '/health', json: { ok: true } },",
        "      dev: { command: 'bun server.js', memoryMb: 256 },",
        '    }),',
        '    web: nextApp({',
        "      dir: 'apps/web',",
        '      dev: {',
        "        command: 'bun server.js', memoryMb: 256, after: ['api'],",
        "        environment: { API_PUBLIC_URL: 'https://api.example.com' },",
        '      },',
        '    }),',
        '  },',
        '});',
        '',
      ].join('\n'),
      { mode: 0o644 },
    );

    const policyDir = await roots('dev-stand-app-native-policy-');
    const stateRoot = await roots.shortRoot('devkit-probe-state-');
    await chmod(stateRoot, 0o755);
    const driver = createDefaultDevStandHostDriver({
      systemdUnitDir: '/etc/systemd/system',
      policyDir,
      stateRoot,
    });
    const bunPath = await realpath(process.execPath);
    const parentsBefore = await activeParents(slice);
    await adoptProbeUnits(units);

    const runCli = async (args: string[]) => {
      const lines: string[] = [];
      const code = await runDevkitDev({
        cwd: repo,
        args: [...args, '--bun-path', bunPath],
        driver,
        write: (line) => lines.push(line),
        skipDevkitCheck: true,
      });
      return { code, output: lines.join('\n') };
    };

    try {
      /* 1. Explain is read-only and builds units + readiness URLs from defineApp without persisting reservations. */
      const explained = await runCli([
        'explain',
        '--json',
        '--user',
        PROBE_ACCOUNT.user,
        '--group',
        PROBE_ACCOUNT.group,
      ]);
      expect(explained.code).toBe(0);
      expect((await readDeploymentReservations(stateRoot)).reservations).toEqual([]);

      /* 2. Up reserves development ports, starts roles in dependency order (api -> web), and proves HTTP readiness. */
      const up = await runCli([
        'up',
        '--json',
        '--user',
        PROBE_ACCOUNT.user,
        '--group',
        PROBE_ACCOUNT.group,
      ]);
      expect(up.code).toBe(0);

      const reservations = (await readDeploymentReservations(stateRoot)).reservations;
      expect(reservations).toHaveLength(2);
      const apiReservation = reservations.find((entry) => entry.variable === 'api:PORT');
      const webReservation = reservations.find((entry) => entry.variable === 'web:PORT');
      expect(apiReservation?.profile).toBe('development');
      expect(webReservation?.profile).toBe('development');
      if (!apiReservation || !webReservation) {
        throw new Error('expected api:PORT and web:PORT reservations');
      }

      /* 3. Live HTTP responses on the exact node-issued ports. */
      const apiResp = await fetch(`http://127.0.0.1:${apiReservation.port}/health`);
      expect(apiResp.status).toBe(200);
      expect(await apiResp.json()).toEqual({ ok: true });
      /* A role knows its own address and those of the others, and `up` gives the one to open. */
      const api = `http://127.0.0.1:${apiReservation.port}`;
      const web = `http://127.0.0.1:${webReservation.port}`;
      expect(JSON.parse(up.output).address).toBe(web);
      expect(await (await fetch(web)).json()).toEqual({
        api: { ok: true },
        PUBLIC_URL: web,
        API_URL: api,
        API_PUBLIC_URL: 'https://api.example.com',
        WEB_PUBLIC_URL: web,
        FILE_ONLY: 'kept 100% $HOME',
      });

      /* 4. Ready & ports observe live systemd units on those exact ports. */
      const ready = await runCli(['ready', '--json']);
      expect(ready.code).toBe(0);
      expect(JSON.parse(ready.output).ready).toBe(true);

      const ports = await runCli(['ports', '--json']);
      expect(ports.code).toBe(0);
      const portRows = z
        .object({
          roles: z.array(
            z.object({ id: z.string(), ports: z.array(z.number()) }).loose(),
          ),
        })
        .loose()
        .parse(JSON.parse(ports.output)).roles;
      expect(portRows.find((row) => row.id === 'api')?.ports).toContain(
        apiReservation.port,
      );
      expect(portRows.find((row) => row.id === 'web')?.ports).toContain(
        webReservation.port,
      );

      /* 5. Down + up preserves the exact same reserved ports across restarts. */
      expect((await runCli(['down', '--json'])).code).toBe(0);
      expect(
        (
          await runCli([
            'up',
            '--json',
            '--user',
            PROBE_ACCOUNT.user,
            '--group',
            PROBE_ACCOUNT.group,
          ])
        ).code,
      ).toBe(0);
      /* A stranger on the port of a stopped role answers its check, and the stand does not start. */
      expect((await runCli(['down', 'web'])).code).toBe(0);
      const stranger = Bun.serve({
        hostname: '127.0.0.1',
        port: webReservation.port,
        fetch: () => new Response('someone else'),
      });
      try {
        for (const command of ['up', 'restart'])
          expect(
            await runCli([
              command,
              'web',
              '--user',
              PROBE_ACCOUNT.user,
              '--group',
              PROBE_ACCOUNT.group,
            ]).catch((error: unknown) => error),
          ).toMatchObject({ code: 'dev-stand-port-taken' });
      } finally {
        await stranger.stop(true);
      }

      /* Every role is ready, and the page behind the redirect is an error: no address is given. */
      await writeFileExactMode(path.join(repo, 'apps/web/broken'), '', { mode: 0o644 });
      const failed = await runCli([
        'restart',
        'web',
        '--user',
        PROBE_ACCOUNT.user,
        '--group',
        PROBE_ACCOUNT.group,
      ]).catch((error: unknown) => error);
      expect(failed).toMatchObject({ code: 'dev-stand-page-failed' });
      expect(String(failed)).toContain(`${web}/home answered 500`);
      expect(String(failed)).toContain('the page is broken on purpose');

      const afterRestart = (await readDeploymentReservations(stateRoot)).reservations;
      expect(afterRestart.find((entry) => entry.variable === 'api:PORT')?.port).toBe(
        apiReservation.port,
      );
      expect(afterRestart.find((entry) => entry.variable === 'web:PORT')?.port).toBe(
        webReservation.port,
      );
    } finally {
      await runCli(['remove', '--json']).catch(() => undefined);
      await removeProbeUnits(units);
      for (const parent of sliceCgroupPath(slice).split('/').slice(0, -1).reverse()) {
        if (parentsBefore.includes(parent)) continue;
        if ((await unitProperty(parent, 'SliceOf')) === '')
          await runProcess(['systemctl', 'stop', '--', parent], '/');
      }
    }
    expect((await readDeploymentReservations(stateRoot)).reservations).toEqual([]);
  },
  120_000,
);
