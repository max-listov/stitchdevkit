import { describe, expect, test } from 'bun:test';
import { symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { restartDevStand, upDevStand } from '../src/dev-stand/lifecycle.ts';
import { downDevStand } from '../src/dev-stand/lifecycle-down.ts';
import { applyDevStand } from '../src/dev-stand/reconcile.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import {
  createFakeExecutable,
  createMockHost,
  defaultSnapshot,
  expectRefusalCode,
  makeSampleDeclaration,
} from './fixtures/dev-stand-launcher-host.ts';

describe('lifecycle ownership fence and post-apply envFile/executable guards', () => {
  test('enforces ownership fence on down, restart, and up --no-apply for foreign, vendor, symlinked, and cross-checkout units', async () => {
    const declaration = makeSampleDeclaration();

    // 1. Foreign unit on role 2 prevents stopping/starting even owned role 1 (zero systemctl calls)
    const foreignHost = await createMockHost();
    await applyDevStand({
      declaration,
      repoRoot: foreignHost.repoRoot,
      driver: foreignHost.driver,
      user: 'devuser',
    });
    await writeFile(
      path.join(foreignHost.unitDir, 'demo-app-web-dev.service'),
      '[Unit]\nDescription=Hand-written foreign unit\n',
    );
    for (const unit of ['demo-app-api-dev.service', 'demo-app-web-dev.service']) {
      foreignHost.snapshots.set(
        unit,
        defaultSnapshot(unit, { loadState: 'loaded', activeState: 'active' }),
      );
    }
    foreignHost.systemctlCalls.length = 0;
    await expectRefusalCode(
      () =>
        downDevStand({
          declaration,
          repoRoot: foreignHost.repoRoot,
          driver: foreignHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration,
          repoRoot: foreignHost.repoRoot,
          driver: foreignHost.driver,
          user: 'devuser',
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: foreignHost.repoRoot,
          driver: foreignHost.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-ownership-refused',
    );
    expect(foreignHost.systemctlCalls).toEqual([]);

    // 2. Symlinked / masked unit file (/dev/null) refused with zero systemctl calls
    const maskedHost = await createMockHost();
    await symlink('/dev/null', path.join(maskedHost.unitDir, 'demo-app-api-dev.service'));
    maskedHost.snapshots.set(
      'demo-app-api-dev.service',
      defaultSnapshot('demo-app-api-dev.service', {
        loadState: 'masked',
        activeState: 'active',
      }),
    );
    await expectRefusalCode(
      () =>
        downDevStand({
          declaration,
          repoRoot: maskedHost.repoRoot,
          roles: ['api'],
          driver: maskedHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration,
          repoRoot: maskedHost.repoRoot,
          roles: ['api'],
          driver: maskedHost.driver,
          user: 'devuser',
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: maskedHost.repoRoot,
          roles: ['api'],
          driver: maskedHost.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-ownership-refused',
    );
    expect(maskedHost.systemctlCalls).toEqual([]);

    // 3. Vendor unit absent in systemdUnitDir but loaded/active in systemd (e.g. postgresql.service)
    const vendorHost = await createMockHost();
    const vendorDecl = defineDevStand({
      id: 'vendor-collision',
      roles: [
        {
          id: 'db',
          unit: 'postgresql.service',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'dev' },
        },
      ],
    });
    vendorHost.snapshots.set(
      'postgresql.service',
      defaultSnapshot('postgresql.service', {
        loadState: 'loaded',
        activeState: 'active',
        subState: 'running',
        fragmentPath: '/usr/lib/systemd/system/postgresql.service',
      }),
    );
    await expectRefusalCode(
      () =>
        downDevStand({
          declaration: vendorDecl,
          repoRoot: vendorHost.repoRoot,
          driver: vendorHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration: vendorDecl,
          repoRoot: vendorHost.repoRoot,
          driver: vendorHost.driver,
          user: 'devuser',
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration: vendorDecl,
          repoRoot: vendorHost.repoRoot,
          driver: vendorHost.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-ownership-refused',
    );
    expect(vendorHost.systemctlCalls).toEqual([]);

    // 4. Cross-checkout unit (owned by another repoRoot) refused with zero systemctl calls
    const crossHost = await createMockHost();
    const otherCheckoutPlan = renderDevStandPlan({
      declaration,
      repoRoot: '/srv/other-checkout',
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { api: crossHost.bunPath, web: crossHost.bunPath },
    });
    for (const unitPlan of otherCheckoutPlan.units) {
      await writeFile(path.join(crossHost.unitDir, unitPlan.unit), unitPlan.contents);
      crossHost.snapshots.set(
        unitPlan.unit,
        defaultSnapshot(unitPlan.unit, { loadState: 'loaded', activeState: 'active' }),
      );
    }
    await expectRefusalCode(
      () =>
        downDevStand({
          declaration,
          repoRoot: crossHost.repoRoot,
          driver: crossHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration,
          repoRoot: crossHost.repoRoot,
          driver: crossHost.driver,
          user: 'devuser',
        }),
      'dev-stand-ownership-refused',
    );
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: crossHost.repoRoot,
          driver: crossHost.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-ownership-refused',
    );
    expect(crossHost.systemctlCalls).toEqual([]);

    // 5. Positive control: absent AND unloaded/inactive unit in downDevStand skips cleanly
    const absentHost = await createMockHost();
    const absentDown = await downDevStand({
      declaration,
      repoRoot: absentHost.repoRoot,
      driver: absentHost.driver,
    });
    expect(absentDown.stoppedWaves).toEqual([]);
    expect(absentDown.alreadyStoppedUnits.sort()).toEqual([
      'demo-app-api-dev.service',
      'demo-app-web-dev.service',
    ]);
    expect(absentHost.systemctlCalls).toEqual([]);
  });

  test('re-verifies envFile and repo-relative executable on up and restart even when units are in sync or --no-apply', async () => {
    // 1. Post-apply .env symlink swap to outside secret -> up and restart refuse with zero systemctl start calls
    const envHost = await createMockHost();
    const declaration = makeSampleDeclaration();
    await applyDevStand({
      declaration,
      repoRoot: envHost.repoRoot,
      driver: envHost.driver,
      user: 'devuser',
    });
    const secretFile = path.join(envHost.root, 'prod-secrets.env');
    await writeFile(secretFile, 'SECRET_KEY=top-secret\n');
    await symlink(secretFile, path.join(envHost.repoRoot, '.env'));

    envHost.systemctlCalls.length = 0;
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: envHost.repoRoot,
          driver: envHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: envHost.repoRoot,
          driver: envHost.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-env-file-unsafe',
    );
    await expectRefusalCode(
      () =>
        restartDevStand({
          declaration,
          repoRoot: envHost.repoRoot,
          driver: envHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );
    expect(envHost.systemctlCalls.filter((call) => call.args[0] === 'start')).toEqual([]);

    // Role-level envFile (apps/web/.env.local) post-apply symlink swap also refused on up
    await unlink(path.join(envHost.repoRoot, '.env'));
    await symlink(secretFile, path.join(envHost.repoRoot, 'apps/web/.env.local'));
    envHost.systemctlCalls.length = 0;
    await expectRefusalCode(
      () =>
        upDevStand({
          declaration,
          repoRoot: envHost.repoRoot,
          roles: ['web'],
          driver: envHost.driver,
          user: 'devuser',
        }),
      'dev-stand-env-file-unsafe',
    );
    expect(envHost.systemctlCalls).toEqual([]);

    // 2. Post-apply repo-relative executable swapped to symlink -> /bin/bash -> up refuses with zero systemctl start calls
    const hostUid = typeof process.geteuid === 'function' ? process.geteuid() : 1000;
    const hostGid = typeof process.getegid === 'function' ? process.getegid() : 1001;
    const execHost = await createMockHost({
      lookupPasswd: async (key) => {
        if (key === 'devuser' || key === hostUid) {
          return { name: 'devuser', uid: hostUid, gid: hostGid };
        }
        throw new Error(`unknown passwd: ${key}`);
      },
      lookupGroup: async (key) => {
        if (key === 'devgroup' || key === hostGid) {
          return { name: 'devgroup', gid: hostGid };
        }
        throw new Error(`unknown group: ${key}`);
      },
    });
    const scriptsDir = path.join(execHost.repoRoot, 'scripts');
    const repoScript = await createFakeExecutable(scriptsDir, 'dev.ts');

    const scriptDecl = defineDevStand({
      id: 'script-swap-app',
      roles: [
        {
          id: 'api',
          command: { executable: './scripts/dev.ts', args: [] },
          memoryPause: { mode: 'pausable', reason: 'dev script' },
        },
      ],
    });
    await applyDevStand({
      declaration: scriptDecl,
      repoRoot: execHost.repoRoot,
      driver: execHost.driver,
      user: 'devuser',
    });

    await unlink(repoScript);
    await symlink(Bun.which('bash') ?? '/bin/sh', repoScript);
    execHost.systemctlCalls.length = 0;

    const fastPathRefusal = await expectRefusalCode(
      () =>
        upDevStand({
          declaration: scriptDecl,
          repoRoot: execHost.repoRoot,
          driver: execHost.driver,
          user: 'devuser',
        }),
      'dev-stand-executable-unsafe',
    );
    expect(fastPathRefusal.message).toContain('forbidden shell');
    const noApplyRefusal = await expectRefusalCode(
      () =>
        upDevStand({
          declaration: scriptDecl,
          repoRoot: execHost.repoRoot,
          driver: execHost.driver,
          user: 'devuser',
          noApply: true,
        }),
      'dev-stand-executable-unsafe',
    );
    expect(noApplyRefusal.message).toContain('forbidden shell');
    expect(execHost.systemctlCalls).toEqual([]);
  });
});
