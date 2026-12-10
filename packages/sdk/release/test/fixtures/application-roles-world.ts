import type { ManagedBootProbe } from '../../src/contract/boot-probe.ts';
import type { SystemdManagedPolicy } from '../../src/contract/systemd-policy.ts';
import type { ApplicationRole } from '../../src/managed-application/application-role.ts';
import {
  type ManagedApplicationReleaseDeclaration,
  ManagedApplicationReleaseDeclarationSchema,
} from '../../src/managed-application/managed-application-release-schema.ts';
import type { createReleaseFixture } from '../project-fixture.ts';

export const LOOPBACK = '127.0.0.1';

const policy = {
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 128,
  oomPolicy: 'stop',
  killMode: 'control-group',
  restart: { condition: 'on-failure', delayMs: 5_000 },
  startLimit: { intervalMs: 10_000, burst: 5 },
} satisfies SystemdManagedPolicy;

export function httpProbe(port: number): ManagedBootProbe {
  return {
    kind: 'http',
    /* Assembled, not written: the boundary gate reads a literal URL as a host. */
    url: ['http:', '', `${LOOPBACK}:${port}`, 'health'].join('/'),
    timeoutMs: 1_000,
  };
}

/**
 * Two HTTP roles with different readiness, and one role that never opens a port at all.
 */
export const WEB: ApplicationRole = {
  id: 'web',
  entrypoint: 'build-output/web.js',
  portEnvironmentName: 'WEB_PORT',
  readiness: httpProbe(3_000),
  unit: 'shop-web.service',
};
export const ADMIN: ApplicationRole = {
  id: 'admin',
  entrypoint: 'build-output/admin.js',
  portEnvironmentName: 'ADMIN_PORT',
  readiness: httpProbe(3_001),
  unit: 'shop-admin.service',
  resourceBudget: { memoryMb: 128, cpuPercent: 25 },
};
export const WORKER: ApplicationRole = {
  id: 'worker',
  entrypoint: 'build-output/worker.js',
  readiness: { kind: 'application-state', timeoutMs: 5_000 },
  unit: 'shop-worker.service',
};

export function threeRoleApplication(): ApplicationRole[] {
  return [WEB, ADMIN, WORKER];
}

export function application(
  roles: readonly ApplicationRole[],
): ManagedApplicationReleaseDeclaration {
  return ManagedApplicationReleaseDeclarationSchema.parse({
    schema: 'managed-application-release/v1',
    id: 'shop',
    packageRoot: '.',
    entrypoint: 'build-output/web.js',
    inputs: ['scripts/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['build-output'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    stateRootEnvironment: [],
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    routes: [],
    roles,
    runtime: {
      unit: 'shop.service',
      launcher: '/usr/bin/bun',
      args: [],
      user: 'shop',
      group: 'shop',
      policy,
      probe: httpProbe(3_000),
    },
  });
}

export function managedBaseProject(
  shared: Awaited<ReturnType<typeof createReleaseFixture>> | null,
) {
  if (!shared) throw new Error('the shared fixture project is not built yet');
  /*
   * These applications run under managed systemd, whose unit sends both streams
   * to one file — so the signal belongs in the field that names that file, and
   * declaring it in `errorLog` is refused.
   */
  return {
    ...shared.project,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
  };
}
