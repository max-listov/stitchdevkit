import { expect } from 'bun:test';
import { rename, symlink } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import {
  activateProbeRelease,
  asAccount,
  FOREIGN_ACCOUNT,
  type ProbeDeployment,
  prepareProbeRelease,
  probeDeployment,
  SECOND_FOREIGN_ACCOUNT,
} from './fixtures/real-systemd-release.ts';
import { command, selectLoopbackPorts } from './fixtures/route-logging-process.ts';

/*
 * An application whose static part the node's web server serves from the release, the way a
 * managed application's `parts[].serving` is served: `root <runtimeRoot>/current/<root>`. The
 * deployment's barrier closes the runtime root to every account but its units; the web server is
 * let across it because the deployment names it as a reader. A real nginx, a separate instance on
 * loopback whose workers run as `www-data`, serves the part before a release, after it and after
 * a rollback; the node's own nginx is not touched.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemctl'),
    needs.command('nginx'),
    needs.command('setfacl'),
  ),
);
/* The second foreign account of the fixtures is the web server's: `www-data`. */
const WEB_SERVER = SECOND_FOREIGN_ACCOUNT.user;
const FIRST_SHA = '1'.repeat(40);
const SECOND_SHA = '2'.repeat(40);

/** Writes the release's static part and points the deployment's link at the release. */
async function servePart(deployment: ProbeDeployment, release: ReleaseProcessContext) {
  const part = path.join(release.releaseRoot, 'dist/public');
  await mkdirExactMode(part, { mode: 0o755, recursive: true });
  await writeFileExactMode(path.join(part, 'index.html'), `page of ${release.sha}\n`, {
    mode: 0o644,
  });
  /* The engine's switch: a new link renamed over the old one. */
  const next = path.join(deployment.runtimeRoot, '.current-next');
  await symlink(release.releaseRoot, next);
  await rename(next, path.join(deployment.runtimeRoot, 'current'));
}

nativeTest(
  "a static part is served by the node's web server through the barrier before a release, after it and after a rollback, and only because the deployment names it",
  async () => {
    const parent = await roots.under('/run', 'devkit-probe-runtime-');
    const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const roles = [{ name: 'api' }];
    const deployment = await probeDeployment(parent, probe, roles, {
      readers: [{ user: WEB_SERVER }],
    });
    const unit = deployment.unitOf('api');
    const nginxRoot = await roots.under('/run', 'devkit-probe-nginx-');
    const nginxConfig = path.join(nginxRoot, 'nginx.conf');
    const executable = Bun.which('nginx', {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    });
    if (!executable) throw new Error('nginx is not on the system path');
    const nginx = (args: string[]) =>
      command(
        [executable, '-p', `${nginxRoot}/`, '-c', nginxConfig, ...args],
        args.length === 0 ? 'the instance is stopped by the finally block' : undefined,
      );
    const port = await selectLoopbackPorts((reserve) => reserve());
    await writeFileExactMode(
      nginxConfig,
      `user ${WEB_SERVER}; pid ${nginxRoot}/nginx.pid; error_log ${nginxRoot}/error.log; events { worker_connections 16; }
http { access_log off; client_body_temp_path ${nginxRoot}/body; proxy_temp_path ${nginxRoot}/proxy; fastcgi_temp_path ${nginxRoot}/fastcgi; uwsgi_temp_path ${nginxRoot}/uwsgi; scgi_temp_path ${nginxRoot}/scgi;
  server { listen 127.0.0.1:${port}; root ${deployment.runtimeRoot}/current/dist/public; }
}
`,
      { mode: 0o644 },
    );
    const page = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/index.html`);
      return `${response.status} ${(await response.text()).trim().split(/\r?\n/)[0]}`;
    };
    await adoptProbeUnits([unit]);
    let started = false;
    try {
      const first = await prepareProbeRelease(deployment, FIRST_SHA);
      await servePart(deployment, first);
      await activateProbeRelease(deployment, first);
      expect((await nginx([])).exitCode).toBe(0);
      started = true;
      expect(await page()).toBe(`200 page of ${FIRST_SHA}`);
      /* The reader crosses the root and no further, and no other account crosses it. */
      expect(
        asAccount(SECOND_FOREIGN_ACCOUNT, [
          'ls',
          path.join(deployment.runtimeRoot, 'state'),
        ]),
      ).toBe('EACCES');
      expect(
        asAccount(FOREIGN_ACCOUNT, [
          'cat',
          path.join(first.releaseRoot, 'dist/public/index.html'),
        ]),
      ).toBe('EACCES');

      const second = await prepareProbeRelease(deployment, SECOND_SHA);
      await servePart(deployment, second);
      await activateProbeRelease(deployment, second);
      expect(await page()).toBe(`200 page of ${SECOND_SHA}`);

      await servePart(deployment, first);
      await activateProbeRelease(deployment, first);
      expect(await page()).toBe(`200 page of ${FIRST_SHA}`);

      /* The same deployment declared without the reader: its next activation shuts the server out. */
      const undeclared = await probeDeployment(parent, probe, roles);
      await activateProbeRelease(
        undeclared,
        await prepareProbeRelease(undeclared, SECOND_SHA),
      );
      await servePart(undeclared, second);
      expect(await page()).toBe('403 <html>');
    } finally {
      if (started) await nginx(['-s', 'quit']);
      await removeProbeUnits([unit]);
    }
  },
  120_000,
);
