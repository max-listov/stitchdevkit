import { describe, expect, test } from 'bun:test';
import { readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { defineDevStand } from '../src/dev-stand/contract.ts';
import { createDefaultDevStandHostDriver } from '../src/dev-stand/host-driver.ts';
import { applyDevStand } from '../src/dev-stand/reconcile.ts';
import { removeDevStand } from '../src/dev-stand/remove.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import { readNodeSettings } from '../src/node/settings/node-settings.ts';
import {
  createMockHost,
  defaultSnapshot,
  expectRefusalCode,
  makeSampleDeclaration,
  okOutcome,
} from './fixtures/dev-stand-launcher-host.ts';

describe('ownership fence, vendor shadowing, slice preservation, and remove preflight', () => {
  test('refuses foreign units, cross-checkout units, masked/symlinked units, and vendor shadowing before writing any file', async () => {
    const declaration = makeSampleDeclaration();

    // 1. Foreign unit on role 2 must prevent writing role 1 or slice!
    const foreignHost = await createMockHost();
    await writeFile(
      path.join(foreignHost.unitDir, 'demo-app-web-dev.service'),
      '[Unit]\nDescription=Hand-written foreign unit\n',
    );
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: foreignHost.repoRoot,
          driver: foreignHost.driver,
          user: 'devuser',
        }),
      'dev-stand-ownership-refused',
    );
    expect(
      await readTextOrNull(path.join(foreignHost.unitDir, 'demo-app-api-dev.service')),
    ).toBeNull();
    expect(
      await readTextOrNull(path.join(foreignHost.unitDir, 'dev-stands.slice')),
    ).toBeNull();

    // 2. Unit owned by another checkout root must be refused!
    const otherCheckoutHost = await createMockHost();
    const otherPlan = renderDevStandPlan({
      declaration,
      repoRoot: '/srv/other-checkout',
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: {
        api: otherCheckoutHost.bunPath,
        web: otherCheckoutHost.bunPath,
      },
    });
    const otherApiUnit = otherPlan.units[0];
    expect(otherApiUnit).toBeDefined();
    if (!otherApiUnit) return;
    await writeFile(
      path.join(otherCheckoutHost.unitDir, 'demo-app-api-dev.service'),
      otherApiUnit.contents,
    );
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: otherCheckoutHost.repoRoot,
          driver: otherCheckoutHost.driver,
          user: 'devuser',
        }),
      'dev-stand-ownership-refused',
    );

    // 3. Symlinked / masked unit file (ELOOP via O_NOFOLLOW) must fail closed!
    const maskedHost = await createMockHost();
    await symlink('/dev/null', path.join(maskedHost.unitDir, 'demo-app-api-dev.service'));
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: maskedHost.repoRoot,
          driver: maskedHost.driver,
          user: 'devuser',
        }),
      'dev-stand-ownership-refused',
    );

    // 4. Vendor shadowing (present in /usr/lib/systemd/system) must be refused!
    const vendorHost = await createMockHost();
    await writeFile(
      path.join(vendorHost.vendorDir, 'demo-app-api-dev.service'),
      '[Unit]\nDescription=Vendor unit\n',
    );
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: vendorHost.repoRoot,
          driver: vendorHost.driver,
          user: 'devuser',
        }),
      'dev-stand-unit-shadows-host-unit',
    );

    // 5. Shadowing reported by systemctl show (LoadState=loaded) must be refused!
    const loadedShadowHost = await createMockHost();
    loadedShadowHost.snapshots.set(
      'demo-app-api-dev.service',
      defaultSnapshot('demo-app-api-dev.service', {
        loadState: 'loaded',
        fragmentPath: '/run/systemd/system/demo-app-api-dev.service',
      }),
    );
    await expectRefusalCode(
      () =>
        applyDevStand({
          declaration,
          repoRoot: loadedShadowHost.repoRoot,
          driver: loadedShadowHost.driver,
          user: 'devuser',
        }),
      'dev-stand-unit-shadows-host-unit',
    );
  });

  test('preserves operator-tuned slice, runs daemon-reload before policy sync, reports stale units, and removes cleanly without deleting slice', async () => {
    const host = await createMockHost();
    const customSlice =
      '[Unit]\nDescription=Operator custom slice\n\n[Slice]\nMemoryHigh=8G\n';
    await writeFile(path.join(host.unitDir, 'dev-stands.slice'), customSlice);

    const order: string[] = [];
    const trackingHost = await createMockHost({
      systemdUnitDir: host.unitDir,
      policyDir: host.policyDir,
      stateRoot: host.stateRoot,
      runSystemctl: async (args, options) => {
        order.push(`systemctl:${args[0]}`);
        host.systemctlCalls.push({ args: [...args], timeoutMs: options?.timeoutMs });
        return okOutcome();
      },
      releaseMemoryJudges: {
        systemd: {
          inspectUnits: async (units) => {
            order.push('policy-judge');
            const map = new Map<
              string,
              { loadState: string; activeState: string; subState: string }
            >();
            for (const unit of units) {
              map.set(unit, {
                loadState: 'loaded',
                activeState: 'inactive',
                subState: 'dead',
              });
            }
            return map;
          },
          sliceServices: async () => [
            'demo-app-api-dev.service',
            'demo-app-web-dev.service',
          ],
        },
      },
    });

    const declaration = makeSampleDeclaration();
    const applied = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: trackingHost.driver,
      user: 'devuser',
    });
    expect(applied.slice.action).toBe('preserved');
    expect(await readFile(path.join(host.unitDir, 'dev-stands.slice'), 'utf8')).toBe(
      customSlice,
    );
    expect(order.indexOf('systemctl:daemon-reload')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('policy-judge')).toBeGreaterThan(
      order.indexOf('systemctl:daemon-reload'),
    );

    // Add a stale unit owned by this stand+checkout for a removed role and re-apply
    const canonicalRepo = await realpath(host.repoRoot);
    const staleDecl = defineDevStand({
      id: 'demo-app',
      roles: [
        {
          id: 'old-worker',
          command: { executable: 'bun' },
          memoryPause: { mode: 'pausable', reason: 'old' },
        },
      ],
    });
    const stalePlan = renderDevStandPlan({
      declaration: staleDecl,
      repoRoot: canonicalRepo,
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { 'old-worker': trackingHost.bunPath },
    });
    const staleUnitPlan = stalePlan.units[0];
    expect(staleUnitPlan).toBeDefined();
    if (!staleUnitPlan) return;
    await writeFile(
      path.join(host.unitDir, 'demo-app-old-worker-dev.service'),
      staleUnitPlan.contents,
    );
    const reapplied = await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: trackingHost.driver,
      user: 'devuser',
    });
    expect(reapplied.staleUnits.map((entry) => entry.unit)).toEqual([
      'demo-app-old-worker-dev.service',
    ]);

    // Remove: stop in stop-wave order, disable BEFORE unlink, never delete slice
    const removeEvents: string[] = [];
    const removeDriver = createDefaultDevStandHostDriver({
      platform: 'linux',
      systemdUnitDir: host.unitDir,
      vendorUnitDirs: [host.vendorDir],
      policyDir: host.policyDir,
      stateRoot: host.stateRoot,
      effectiveUid: () => 0,
      runSystemctl: async (args) => {
        if (args[0] === 'disable') {
          // Verify unit files STILL exist on disk when disable runs!
          expect(
            await readTextOrNull(path.join(host.unitDir, 'demo-app-api-dev.service')),
          ).not.toBeNull();
        }
        removeEvents.push(args.join(' '));
        return okOutcome();
      },
      showUnits: async (units) =>
        new Map(
          units.map((unit) => [
            unit,
            defaultSnapshot(unit, { loadState: 'loaded', activeState: 'active' }),
          ]),
        ),
    });

    /* One role by name: what an installed role depends on stays, and so does the role not named. */
    await expectRefusalCode(
      () =>
        removeDevStand({
          declaration,
          repoRoot: host.repoRoot,
          roles: ['api'],
          driver: removeDriver,
        }),
      'dev-stand-dependency-refused',
    );
    expect(removeEvents).toEqual([]);
    const webAlone = await removeDevStand({
      declaration,
      repoRoot: host.repoRoot,
      roles: ['web'],
      driver: removeDriver,
    });
    expect(webAlone.removedUnits).toEqual(['demo-app-web-dev.service']);
    expect(
      await readTextOrNull(path.join(host.unitDir, 'demo-app-api-dev.service')),
    ).not.toBeNull();
    expect(
      Object.keys(readNodeSettings(host.policyDir, (all) => all['pause-stands']) ?? {}),
    ).toEqual(['demo-app-api-dev.service']);
    await applyDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: trackingHost.driver,
      user: 'devuser',
    });

    const removed = await removeDevStand({
      declaration,
      repoRoot: host.repoRoot,
      driver: removeDriver,
    });
    expect(removed.stoppedWaves).toEqual([
      ['demo-app-web-dev.service'],
      ['demo-app-api-dev.service'],
    ]);
    expect(removed.removedUnits.sort()).toEqual([
      'demo-app-api-dev.service',
      'demo-app-web-dev.service',
    ]);
    expect(
      await readTextOrNull(path.join(host.unitDir, 'demo-app-api-dev.service')),
    ).toBeNull();
    expect(await readTextOrNull(path.join(host.unitDir, 'dev-stands.slice'))).toBe(
      customSlice,
    );
    expect(removeEvents.some((line) => line.startsWith('disable --'))).toBe(true);
    expect(removeEvents.some((line) => line === 'daemon-reload')).toBe(true);
    expect(removeEvents.some((line) => line.startsWith('reset-failed --'))).toBe(true);
    expect(removed.memoryPolicy.status).toBe('updated');
    expect(
      readNodeSettings(host.policyDir, (settings) => settings['pause-stands']),
    ).toEqual({});

    // Remove preflight: foreign role 2 must protect owned role 1 from being stopped or deleted!
    const partialHost = await createMockHost();
    await applyDevStand({
      declaration,
      repoRoot: partialHost.repoRoot,
      driver: partialHost.driver,
      user: 'devuser',
    });
    await writeFile(
      path.join(partialHost.unitDir, 'demo-app-web-dev.service'),
      '[Unit]\nDescription=Replaced by operator\n',
    );
    partialHost.systemctlCalls.length = 0;
    await expectRefusalCode(
      () =>
        removeDevStand({
          declaration,
          repoRoot: partialHost.repoRoot,
          driver: partialHost.driver,
        }),
      'dev-stand-ownership-refused',
    );
    expect(partialHost.systemctlCalls).toEqual([]);
    expect(
      await readTextOrNull(path.join(partialHost.unitDir, 'demo-app-api-dev.service')),
    ).not.toBeNull();
  });
});
