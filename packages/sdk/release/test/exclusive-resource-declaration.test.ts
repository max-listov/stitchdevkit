import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import {
  type ApplicationRole,
  resolveApplicationRoles,
} from '../src/managed-application/application-role.ts';
import { exclusiveResourceRefusals } from '../src/managed-application/application-role-validation.ts';
import { ManagedApplicationReleaseDeclarationSchema } from '../src/managed-application/managed-application-release-schema.ts';
import {
  boundManagedApplicationRelease,
  boundReleaseProject,
} from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * Some applications consume one exclusive external resource: a bot that polls with a token holds that
 * token's session, and a second poller makes the service refuse both. Such an application is replaced
 * sequentially, and no generation starts beside it. This is the declaration of it.
 */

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
      unit: 'poller.service',
      launcher: '/usr/bin/bun',
      args: [],
      user: 'poller',
      group: 'poller',
      nodeSockets: [],
      nodeDirectories: [],
      wireServices: [],
      probe: { kind: 'application-state', timeoutMs: 5_000 },
    },
    ...overrides,
  };
}

describe('the declaration of an exclusive resource', () => {
  test('a managed application names the resource and it reaches its process', async () => {
    const fixture = await createReleaseFixture();
    const release = boundManagedApplicationRelease({
      application: declaration({
        exclusive: { resource: 'telegram-polling:poller' },
      }),
      project: {
        ...fixture.project,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
      observation: { deploymentId: 'primary', environment: 'production' },
      readiness: { async verify() {} },
    });
    const [process] = release.project.processes;
    expect(process).toMatchObject({
      name: 'poller',
      exclusiveResource: 'telegram-polling:poller',
    });
    expect(release.project.processes).toHaveLength(1);
  });

  test('an application that holds nothing exclusive keeps the process it always had', async () => {
    const fixture = await createReleaseFixture();
    const release = boundManagedApplicationRelease({
      application: declaration(),
      project: {
        ...fixture.project,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
      observation: { deploymentId: 'primary', environment: 'production' },
      readiness: { async verify() {} },
    });
    const [process] = release.project.processes;
    expect(process?.exclusiveResource).toBeUndefined();
    expect(process?.stopTimeoutMs).toBeUndefined();
  });

  test('a systemd unit states its own exit policy, so the resource alone is the whole declaration', () => {
    const parsed = ManagedApplicationReleaseDeclarationSchema.parse(
      declaration({
        exclusive: { resource: 'telegram-polling:poller' },
      }),
    );
    expect(parsed.exclusive).toEqual({ resource: 'telegram-polling:poller' });
  });

  test('an application of several roles declares the resource on the role that holds it', () => {
    const role: ApplicationRole = {
      id: 'poller',
      entrypoint: 'build-output/poller.js',
      exclusive: { resource: 'telegram-polling:poller' },
    };
    expect(() =>
      ManagedApplicationReleaseDeclarationSchema.parse(
        declaration({
          roles: [role],
          exclusive: { resource: 'other' },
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
          exclusive: { resource: 'seat' },
        },
        {
          id: 'two',
          entrypoint: 'build-output/two.js',
          exclusive: { resource: 'seat' },
        },
        { id: 'three', entrypoint: 'build-output/three.js' },
      ],
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    });
    expect(exclusiveResourceRefusals({ roles })).toEqual([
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
      boundReleaseProject({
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

  test('an exclusive resource declaration is accepted with disruptive activation', async () => {
    const define = await projectWith({
      exclusiveResource: 'telegram-polling:poller',
    });
    expect(define().processes[0]?.exclusiveResource).toBe('telegram-polling:poller');
  });

  test('a zero-downtime handoff is refused: it starts a generation beside its predecessor', async () => {
    const define = await projectWith(
      { exclusiveResource: 'telegram-polling:poller' },
      'zero-downtime',
    );
    expect(define).toThrow(
      'a zero-downtime handoff starts a generation beside its predecessor',
    );
  });
});
