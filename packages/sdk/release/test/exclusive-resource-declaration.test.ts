import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { defineReleaseProject } from '../src/contract/project.ts';
import type { StopExitPolicy } from '../src/contract/stop-exit-policy.ts';
import {
  type ApplicationRole,
  resolveApplicationRoles,
} from '../src/managed-application/application-role.ts';
import { exclusiveResourceRefusals } from '../src/managed-application/application-role-validation.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import { managedApplicationSystemdStopTimeoutMs } from '../src/supervisor/systemd-boot-binding.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * Some applications consume one exclusive external resource: a bot that polls with a token holds that
 * token's session, and a second poller makes the service refuse both. Such an application is replaced
 * sequentially, and the replacement is proven rather than assumed: its predecessor is stopped by a
 * contract the stop can read back, and no generation starts beside it. This is the declaration of it.
 */

const STOP: StopExitPolicy = { kind: 'signal-exit-code', codes: [143] };
const SHUTDOWN = { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 };

type DeclarationInput = z.input<typeof ManagedApplicationReleaseDeclarationSchema>;

function declaration(overrides: Partial<DeclarationInput> = {}): DeclarationInput {
  return {
    schema: 'managed-application-release/v1',
    id: 'poller',
    packageRoot: '.',
    entrypoint: 'build-output/poller.js',
    inputs: ['scripts/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['build-output'],
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    stateRootEnvironment: [],
    shutdown: SHUTDOWN,
    routes: [],
    roles: [],
    runtime: {
      mode: 'pm2',
      runtimeRoot: '/srv/poller',
      environmentFile: '/srv/poller.env',
    },
    ...overrides,
  };
}

describe('the declaration of an exclusive resource', () => {
  test('a PM2 application names the resource and the exit of its stop, and both reach its process', async () => {
    const fixture = await createReleaseFixture();
    const release = defineManagedApplicationRelease({
      application: declaration({
        exclusive: { resource: 'telegram-polling:poller', stopExit: STOP },
      }),
      project: fixture.project,
      observation: { deploymentId: 'primary', environment: 'production' },
      readiness: { async verify() {} },
    });
    const [process] = release.project.processes;
    expect(process).toMatchObject({
      name: 'poller',
      exclusiveResource: 'telegram-polling:poller',
      stopExitPolicy: STOP,
      /* PM2 waits for the drain the application's shutdown budget allows, not for its own default. */
      stopTimeoutMs: managedApplicationSystemdStopTimeoutMs(SHUTDOWN),
    });
    expect(release.project.processes).toHaveLength(1);
  });

  test('an application that holds nothing exclusive keeps the process it always had', async () => {
    const fixture = await createReleaseFixture();
    const release = defineManagedApplicationRelease({
      application: declaration(),
      project: fixture.project,
      observation: { deploymentId: 'primary', environment: 'production' },
      readiness: { async verify() {} },
    });
    const [process] = release.project.processes;
    expect(process?.exclusiveResource).toBeUndefined();
    expect(process?.stopExitPolicy).toBeUndefined();
    expect(process?.stopTimeoutMs).toBeUndefined();
  });

  test('under PM2 a resource without the exit of its stop is refused: a deleted name proves nothing', () => {
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse(
        declaration({ exclusive: { resource: 'telegram-polling:poller' } }),
      ),
    ).toThrow('declares no stopExit: its predecessor must be proven gone');
  });

  test('a systemd unit states its own exit policy, so a stop contract beside it is refused', () => {
    const systemd: DeclarationInput['runtime'] = {
      mode: 'systemd',
      runtimeRoot: '/srv/poller',
      environmentFile: '/srv/poller.env',
      unit: 'poller.service',
      launcher: '/usr/bin/bun',
      args: [],
      user: 'poller',
      group: 'poller',
      nodeSockets: [],
      nodeDirectories: [],
      wireServices: [],
      probe: { kind: 'application-state', timeoutMs: 5_000 },
    };
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse(
        declaration({
          runtime: systemd,
          exclusive: { resource: 'telegram-polling:poller', stopExit: STOP },
        }),
      ),
    ).toThrow('declares stopExit and runs under a systemd unit');
    /* The resource alone is the whole declaration there. */
    const parsed = ManagedApplicationReleaseDeclarationSchema.parse(
      declaration({
        runtime: systemd,
        exclusive: { resource: 'telegram-polling:poller' },
      }),
    );
    expect(parsed.exclusive).toEqual({ resource: 'telegram-polling:poller' });
  });

  test('an application of several roles declares the resource on the role that holds it', () => {
    const role: ApplicationRole = {
      id: 'poller',
      entrypoint: 'build-output/poller.js',
      exclusive: { resource: 'telegram-polling:poller', stopExit: STOP },
    };
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse(
        declaration({
          roles: [role],
          exclusive: { resource: 'other', stopExit: STOP },
        }),
      ),
    ).toThrow('declares its exclusive resource on the role that holds it');
    const parsed = ManagedApplicationReleaseDeclarationSchema.parse(
      declaration({ roles: [role] }),
    );
    expect(parsed.roles[0]?.exclusive?.resource).toBe('telegram-polling:poller');
  });

  test('one resource has one holder', () => {
    const roles = resolveApplicationRoles({
      applicationId: 'shop',
      entrypoint: 'build-output/index.js',
      roles: [
        {
          id: 'one',
          entrypoint: 'build-output/one.js',
          exclusive: { resource: 'seat', stopExit: STOP },
        },
        {
          id: 'two',
          entrypoint: 'build-output/two.js',
          exclusive: { resource: 'seat', stopExit: STOP },
        },
        { id: 'three', entrypoint: 'build-output/three.js' },
      ],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    });
    expect(exclusiveResourceRefusals({ roles, supervision: 'pm2' })).toEqual([
      {
        path: ['roles'],
        message:
          'roles one and two both hold the exclusive resource seat: one resource has one holder',
      },
    ]);
  });
});

describe('what the project refuses of a process that holds an exclusive resource', () => {
  async function projectWith(
    process: Record<string, unknown>,
    activation?: 'zero-downtime',
  ) {
    const fixture = await createReleaseFixture();
    const base = fixture.project.processes[0];
    if (!base) throw new Error('the fixture declares a process');
    return () =>
      defineReleaseProject({
        ...fixture.project,
        processes: [{ ...base, ...process }],
        ...(activation
          ? {
              processActivation: {
                ...fixture.project.processActivation,
                targetBindingStrategy: activation,
              },
            }
          : {}),
      });
  }

  test('a stop contract makes it a declaration the project accepts', async () => {
    const define = await projectWith({
      exclusiveResource: 'telegram-polling:poller',
      stopExitPolicy: STOP,
    });
    expect(define().processes[0]?.exclusiveResource).toBe('telegram-polling:poller');
  });

  test('without a stop contract it is refused, naming the process and the resource', async () => {
    const define = await projectWith({ exclusiveResource: 'telegram-polling:poller' });
    expect(define).toThrow(
      'holds the exclusive resource telegram-polling:poller and declares no stopExitPolicy',
    );
  });

  test('a zero-downtime handoff is refused: it starts a generation beside its predecessor', async () => {
    const define = await projectWith(
      { exclusiveResource: 'telegram-polling:poller', stopExitPolicy: STOP },
      'zero-downtime',
    );
    expect(define).toThrow(
      'a zero-downtime handoff starts a generation beside its predecessor',
    );
  });
});
