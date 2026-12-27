import { expect, test } from 'bun:test';
import { symlink } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { createStaticSupervisor } from '../src/adapters/static.ts';
import { createSystemdSupervisorWithHandoff } from '../src/adapters/systemd.ts';
import {
  createSystemdHostDriver,
  type SystemdSupervisorDriver,
  type SystemdUnitObservation,
} from '../src/adapters/systemd-host-driver.ts';
import type { SystemdProcessBindingInput } from '../src/contract/adapters.ts';
import { assertDeploymentAccessToolsAvailable } from '../src/engine/deployment-access.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { activateRelease } from '../src/engine/stages/activate.ts';
import { preflightRelease } from '../src/engine/stages/preflight.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const roots = temporaryRoots();

class RecordingSystemdDriver implements SystemdSupervisorDriver {
  readonly calls: string[] = [];

  async observe(unit: string): Promise<SystemdUnitObservation> {
    return {
      unit,
      state: 'inactive',
      loadState: 'not-found',
      activeState: 'inactive',
      subState: 'dead',
      pid: 0,
      restartCount: 0,
      startedAt: 0,
      runtime: null,
    };
  }

  async writeBinding() {}
  async restart() {}
  async stop() {}

  async deploymentGroup() {
    return 0;
  }

  async adoptDeploymentAccess() {
    return [];
  }

  preflightDeploymentAccess() {
    /* Accessing `this.calls` proves `this` binding is preserved on class-based drivers. */
    this.calls.push('checked');
    assertDeploymentAccessToolsAvailable(() => null);
  }
}

const MANAGED_BOOT: NonNullable<SystemdProcessBindingInput['boot']> = {
  user: 'demo',
  group: 'demo',
  probe: {
    kind: 'http',
    url: 'http://127.0.0.1:3000/health',
    timeoutMs: 1_000,
  },
};

test('assertDeploymentAccessToolsAvailable refuses missing or non-executable getfacl/setfacl naming acl', async () => {
  expect(() =>
    assertDeploymentAccessToolsAvailable((tool) => `/usr/bin/${tool}`),
  ).not.toThrow();
  expect(() => assertDeploymentAccessToolsAvailable()).not.toThrow();

  expect(() => assertDeploymentAccessToolsAvailable(() => null)).toThrow(
    /deployment-access-tools-missing:.*getfacl, setfacl.*`acl`/,
  );
  expect(() =>
    assertDeploymentAccessToolsAvailable((tool) =>
      tool === 'getfacl' ? null : '/usr/bin/setfacl',
    ),
  ).toThrow(/deployment-access-tools-missing:.*: getfacl;.*`acl`/);
  expect(() =>
    assertDeploymentAccessToolsAvailable((tool) =>
      tool === 'setfacl' ? null : '/usr/bin/getfacl',
    ),
  ).toThrow(/deployment-access-tools-missing:.*: setfacl;.*`acl`/);

  const binDir = await roots('acl-nonexec-');
  await writeFileExactMode(path.join(binDir, 'getfacl'), '#!/bin/sh\n', { mode: 0o644 });
  await writeFileExactMode(path.join(binDir, 'setfacl'), '#!/bin/sh\n', { mode: 0o644 });
  expect(() =>
    assertDeploymentAccessToolsAvailable((tool) => Bun.which(tool, { PATH: binDir })),
  ).toThrow(/deployment-access-tools-missing:.*getfacl, setfacl/);
});

test('systemd and static supervisors wire preflightAccess only when deployment access is managed', async () => {
  /* Production host driver wires preflightDeploymentAccess and passes on this host. */
  const hostDriver = createSystemdHostDriver();
  expect(hostDriver.preflightDeploymentAccess).toBeDefined();
  expect(() => hostDriver.preflightDeploymentAccess?.()).not.toThrow();

  const driver = new RecordingSystemdDriver();

  /* Managed boot unit wires preflightAccess and preserves class driver `this`. */
  const managedBoot = createSystemdSupervisorWithHandoff(
    {
      processes: { api: { unit: 'demo-api.service', boot: MANAGED_BOOT } },
      driver,
    },
    null,
  );
  expect(managedBoot.preflightAccess).toBeDefined();
  await expect(managedBoot.preflightAccess?.()).rejects.toThrow(
    'deployment-access-tools-missing',
  );
  expect(driver.calls).toEqual(['checked']);

  /* Scheduled-only supervisor wires preflightAccess. */
  const scheduledOnly = createSystemdSupervisorWithHandoff(
    {
      processes: {},
      schedules: {
        nightly: {
          unit: 'demo-nightly.service',
          entrypoint: 'dist/nightly.js',
          user: 'demo',
          group: 'demo',
          memoryMb: 128,
          cpuPercent: 50,
          run: { schedule: { calendar: 'daily' }, timeoutMs: 30_000 },
        },
      },
      driver,
    },
    null,
  );
  expect(scheduledOnly.preflightAccess).toBeDefined();

  /* Unmanaged unit (no boot, no schedules) does NOT wire preflightAccess. */
  const unmanaged = createSystemdSupervisorWithHandoff(
    { processes: { api: { unit: 'demo-api.service' } }, driver },
    null,
  );
  expect(unmanaged.preflightAccess).toBeUndefined();

  /* Managed unit whose driver lacks deploymentGroup or adoptDeploymentAccess does NOT wire preflightAccess. */
  const noGroupDriver: SystemdSupervisorDriver = {
    observe: (unit) => driver.observe(unit),
    writeBinding: () => driver.writeBinding(),
    restart: () => driver.restart(),
    stop: () => driver.stop(),
    adoptDeploymentAccess: () => driver.adoptDeploymentAccess(),
    preflightDeploymentAccess: () => driver.preflightDeploymentAccess(),
  };
  expect(
    createSystemdSupervisorWithHandoff(
      {
        processes: { api: { unit: 'demo-api.service', boot: MANAGED_BOOT } },
        driver: noGroupDriver,
      },
      null,
    ).preflightAccess,
  ).toBeUndefined();

  const noAdoptDriver: SystemdSupervisorDriver = {
    observe: (unit) => driver.observe(unit),
    writeBinding: () => driver.writeBinding(),
    restart: () => driver.restart(),
    stop: () => driver.stop(),
    deploymentGroup: () => driver.deploymentGroup(),
    preflightDeploymentAccess: () => driver.preflightDeploymentAccess(),
  };
  expect(
    createSystemdSupervisorWithHandoff(
      {
        processes: { api: { unit: 'demo-api.service', boot: MANAGED_BOOT } },
        driver: noAdoptDriver,
      },
      null,
    ).preflightAccess,
  ).toBeUndefined();

  /* Static supervisor always wires preflightAccess and passes on host with acl installed. */
  const staticSupervisor = createStaticSupervisor();
  expect(staticSupervisor.preflightAccess).toBeDefined();
  expect(() => staticSupervisor.preflightAccess?.()).not.toThrow();
});

test('preflightRelease, rollback activateRelease, and migrate-before-build refuse missing ACL tools before mutations or process stops', async () => {
  const fixture = await createReleaseFixture();
  const events: string[] = [];
  const failingSupervisor = {
    ...fixture.project.processSupervisor,
    preflightAccess() {
      events.push('preflightAccess');
      assertDeploymentAccessToolsAvailable(() => null);
    },
    async inspect(
      context: Parameters<typeof fixture.project.processSupervisor.inspect>[0],
    ) {
      events.push('inspect');
      return fixture.project.processSupervisor.inspect(context);
    },
    async activate(
      context: Parameters<typeof fixture.project.processSupervisor.activate>[0],
      input: Parameters<typeof fixture.project.processSupervisor.activate>[1],
    ) {
      events.push('activate');
      return fixture.project.processSupervisor.activate(context, input);
    },
  };
  const project = boundReleaseProject({
    ...fixture.project,
    processSupervisor: failingSupervisor,
    commands: {
      ...fixture.project.commands,
      preflight: { executable: process.execPath, args: ['-e', 'process.exit(42)'] },
    },
  });

  const supervisorOptions = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project,
    processMode: 'supervisor',
    plan: fixtureReleasePlan,
  });
  await prepareRelease(supervisorOptions);

  /* Supervisor preflight fails before commands.preflight or activate ever run. */
  await expect(preflightRelease(supervisorOptions, {})).rejects.toThrow(
    /deployment-access-tools-missing:.*getfacl, setfacl.*`acl`/,
  );
  expect(events).toEqual(['preflightAccess']);

  /* Rollback skips preflightRelease, so activateRelease refuses before inspect/activate. */
  events.length = 0;
  const layout = createReleaseLayout(supervisorOptions);
  await symlink(layout.releaseRoot, layout.currentLink);
  const rollbackOptions = ReleaseOptionsSchema.parse({
    ...supervisorOptions,
    command: 'rollback',
    expectedCurrent: supervisorOptions.sha,
  });
  await expect(activateRelease(rollbackOptions, {})).rejects.toThrow(
    /deployment-access-tools-missing:.*getfacl, setfacl.*`acl`/,
  );
  expect(events).toEqual(['preflightAccess']);

  /* Positive control: processMode === 'filesystem' skips preflightAccess in both preflightRelease and activateRelease. */
  events.length = 0;
  const fsProject = boundReleaseProject({
    ...fixture.project,
    processSupervisor: failingSupervisor,
  });
  const fsOptions = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: fsProject,
    processMode: 'filesystem',
    plan: fixtureReleasePlan,
  });
  await preflightRelease(fsOptions, {});
  await activateRelease(fsOptions, {});
  expect(events).toEqual([]);

  /* migrate-before-build refuses inside prepareSourcesMutateBuild before database.migrate runs. */
  const migrateFixture = await createReleaseFixture();
  const baseDatabase = migrateFixture.project.database;
  if (!baseDatabase) throw new Error('the fixture declares a database');
  const migrateEvents: string[] = [];
  const migrateProject = boundReleaseProject({
    ...migrateFixture.project,
    processSupervisor: {
      ...migrateFixture.project.processSupervisor,
      preflightAccess() {
        migrateEvents.push('preflightAccess');
        assertDeploymentAccessToolsAvailable(() => null);
      },
    },
    database: {
      ...baseDatabase,
      ordering: 'migrate-before-build',
      adapter: {
        ...baseDatabase.adapter,
        async inspect() {
          migrateEvents.push('db-inspect');
          return { ready: true, pending: ['001_init'], details: 'pending' };
        },
      },
      migrate: { executable: process.execPath, args: ['-e', 'process.exit(43)'] },
    },
  });
  const migrateOptions = ReleaseOptionsSchema.parse({
    ...migrateFixture.options,
    project: migrateProject,
    processMode: 'supervisor',
    plan: { ...fixtureReleasePlan, databaseImpact: true },
  });
  await expect(runRelease(migrateOptions)).rejects.toThrow(
    /deployment-access-tools-missing:.*getfacl, setfacl.*`acl`/,
  );
  expect(migrateEvents).toEqual(['preflightAccess']);
});
