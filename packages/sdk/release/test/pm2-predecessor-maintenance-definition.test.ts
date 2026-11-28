import { expect, test } from 'bun:test';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  hasProvenPm2BootDefinition,
  isCanonicalPm2App,
  type Pm2App,
} from '../src/adapters/pm2-definition.ts';
import { verifyPm2MaintenanceSourceContract } from '../src/adapters/pm2-predecessor-maintenance-support.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { resolvePm2RpcPackage } from '../src/host-apps/pm2/pm2-rpc-read.ts';
import { portableProject } from './fixtures/portable-project.ts';

test('a larger declared stop window preserves boot identity; unknown, smaller and unrelated drift do not', () => {
  const sha = 'a'.repeat(40);
  const releaseRoot = `/srv/example-service/releases/${sha}`;
  const stateRoot = '/srv/example-service/state';
  const project = defineReleaseProject({
    ...portableProject,
    processes: portableProject.processes.map((one) => ({ ...one, stopTimeoutMs: 1000 })),
  });
  const context = {
    project,
    sha,
    releaseRoot,
    stateRoot,
    currentLink: '/srv/example-service/current',
  };
  const app: Pm2App = {
    name: 'example-api',
    pid: 42,
    pm2_env: {
      status: 'online',
      restart_time: 0,
      pm_uptime: 1,
      pm_cwd: `${releaseRoot}/services/api`,
      pm_exec_path: `${releaseRoot}/services/api/dist/index.js`,
      exec_interpreter: 'none',
      exec_mode: 'fork_mode',
      log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
      args: [],
      pm_out_log_path: `${stateRoot}/logs/api-out.log`,
      pm_err_log_path: `${stateRoot}/logs/api-error.log`,
      pm_log_path: `${stateRoot}/logs/api-combined.log`,
      RUNTIME_DATA_ROOT: stateRoot,
      DEVKIT_RELEASE_SHA: sha,
      DEVKIT_RELEASE_ROOT: releaseRoot,
      DEVKIT_RELEASE_STATE_ROOT: stateRoot,
    },
  };
  for (const timeout of [undefined, 999, 1000, 120000]) {
    const observed = { ...app, pm2_env: { ...app.pm2_env, kill_timeout: timeout } };
    expect(hasProvenPm2BootDefinition(context, observed)).toBe(
      timeout !== undefined && timeout >= 1000,
    );
    expect(isCanonicalPm2App(context, observed)).toBe(
      timeout !== undefined && timeout >= 1000,
    );
  }
  for (const drift of [
    { pm_cwd: `${releaseRoot}/other` },
    { pm_exec_path: `${releaseRoot}/other.js` },
    { RUNTIME_DATA_ROOT: `${stateRoot}-other` },
  ])
    expect(
      hasProvenPm2BootDefinition(context, {
        ...app,
        pm2_env: { ...app.pm2_env, kill_timeout: 120000, ...drift },
      }),
    ).toBe(false);
});

const roots = temporaryRoots();
test('supported stock source contract rejects an unknown release and a patched fork', async () => {
  const stock = await resolvePm2RpcPackage();
  expect(['7.0.3', '7.0.4', '7.1.2']).toContain(
    (await verifyPm2MaintenanceSourceContract(stock)).version,
  );
  const copy = await roots('pm2-maintenance-source-');
  await cp(path.join(stock, 'bin'), path.join(copy, 'bin'), { recursive: true });
  await cp(path.join(stock, 'lib'), path.join(copy, 'lib'), { recursive: true });
  await cp(path.join(stock, 'constants.js'), path.join(copy, 'constants.js'));
  await cp(path.join(stock, 'package.json'), path.join(copy, 'package.json'));
  await writeFile(path.join(copy, 'lib/Utility.js'), 'module.exports = {};\n');
  await expect(verifyPm2MaintenanceSourceContract(copy)).rejects.toThrow(
    'supported-source-contract-unproven',
  );
  const unknown = await roots('pm2-maintenance-unknown-');
  await mkdir(path.join(unknown, 'lib'));
  await writeFile(
    path.join(unknown, 'package.json'),
    JSON.stringify({ name: 'pm2', version: '7.0.99' }),
  );
  await expect(verifyPm2MaintenanceSourceContract(unknown)).rejects.toThrow();
});
