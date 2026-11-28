import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ReleaseObservationIdentitySchema } from '../src/contract/observation.ts';
import { RuntimeCheckReferenceSchema } from '../src/contract/runtime-check-reference.ts';
import {
  RuntimeDefinitionSchema,
  RuntimeTargetSchema,
} from '../src/contract/runtime-owner.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { nodeRouteOwnership } from '../src/node/route/plan.ts';
import { RuntimeInventoryPolicySchema } from '../src/runtime/owner/installation-contract.ts';
import {
  readRuntimeInstallation,
  timerManagerEnvironment,
} from '../src/runtime/owner/installation-read.ts';
import { attributeRuntimeTarget } from '../src/runtime/target/attribution.ts';
import { attributeRuntimeCheck } from './fixtures/runtime-check-attribution.ts';

type RuntimeCheckReference = z.infer<typeof RuntimeCheckReferenceSchema>;

const tempRoot = temporaryRoots();

const identity = ReleaseObservationIdentitySchema.parse({
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'primary',
  environment: 'development',
});

test('a resident without a session environment addresses its own user bus without mutating global env', () => {
  const inherited = { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/other' };
  const account = { username: 'operator', uid: 1001 };
  expect(timerManagerEnvironment('operator', account, {}).XDG_RUNTIME_DIR).toBe(
    '/run/user/1001',
  );
  expect(timerManagerEnvironment('operator', account, inherited)).toEqual({
    PATH: '/usr/bin',
    XDG_RUNTIME_DIR: '/run/user/1001',
  });
  expect(timerManagerEnvironment('another', account, inherited)).toBe(inherited);
  expect(timerManagerEnvironment(undefined, account, inherited)).toBe(inherited);
  expect(inherited.XDG_RUNTIME_DIR).toBe('/run/user/other');
});
const target = RuntimeTargetSchema.parse({
  kind: 'systemd',
  domain: 'system',
  osUid: null,
  unit: 'example.service',
});
const emptyCatalog = HostAppsCatalogSchema.parse({
  schema: 'host-apps-catalog/v1',
  revision: 0,
  deployments: [],
});
const definition = RuntimeDefinitionSchema.parse({
  schema: 'runtime-definition/v1',
  id: 'example',
  revision: 1,
  label: 'Example',
  actions: [
    {
      id: 'server',
      target,
      role: 'primary',
      ownership: 'borrowed',
      desired: 'running',
      readiness: { kind: 'none' },
      project: { repository: 'example/product', identity },
    },
  ],
  edges: [],
  maxParallel: 1,
});

test('check attribution matches declared provider coordinates for working-tree and atomic targets', () => {
  const check = RuntimeCheckReferenceSchema.parse({
    service: 'example.observation',
    nodeId: 'node-alpha',
    checkId: 'service-ready',
    key: '',
    keyKind: 'plain',
  });
  const declared = RuntimeDefinitionSchema.parse({
    ...definition,
    actions: definition.actions.map((action) => ({
      ...action,
      project: { ...action.project, checks: [check] },
    })),
  });
  const working = attributeRuntimeTarget({
    target,
    definitions: [declared],
    catalog: emptyCatalog,
  });
  expect(attributeRuntimeCheck(check, [working]).product?.repositoryId).toBe(
    'example/product',
  );
  const variants: Partial<RuntimeCheckReference>[] = [
    { nodeId: 'node-beta' },
    { service: 'other.observation' },
    { checkId: 'other-check' },
    { key: 'other' },
    { keyKind: 'sha256' },
  ];
  for (const changed of variants)
    expect(attributeRuntimeCheck({ ...check, ...changed }, [working]).status).toBe(
      'unknown',
    );
  const catalog = HostAppsCatalogSchema.parse({
    ...emptyCatalog,
    deployments: [
      {
        identity,
        repositoryId: 'example/product',
        runtimeRoot: '/srv/example',
        registeredAt: '2026-09-28T00:00:00Z',
        targets: [
          {
            id: 'server',
            kind: 'systemd',
            unit: 'example.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            resourceBudget: { memoryMb: 64, cpuPercent: 10 },
            checks: [check],
          },
        ],
      },
    ],
  });
  const atomic = attributeRuntimeTarget({ target, definitions: [], catalog });
  expect(attributeRuntimeCheck(check, [atomic]).product?.repositoryId).toBe(
    'example/product',
  );
  const different = {
    ...working,
    product: working.product
      ? { ...working.product, repositoryId: 'example/other' }
      : null,
  };
  expect(attributeRuntimeCheck(check, [working, different]).status).toBe('conflict');
  expect(
    RuntimeCheckReferenceSchema.safeParse({ ...check, keyKind: 'sha256' }).success,
  ).toBe(false);
  expect(
    RuntimeCheckReferenceSchema.parse({
      ...check,
      keyKind: 'sha256',
      key: 'a'.repeat(64),
    }).key,
  ).toBe('a'.repeat(64));
});

test('timer user managers are separate bounded read scopes, not system timer aliases', async () => {
  const queried: (string | undefined)[] = [];
  const result = await readRuntimeInstallation({
    includeRoot: null,
    platform: 'linux',
    policy: { timerUsers: ['operator', 'unavailable'] },
    timers: async (user) => {
      queried.push(user);
      if (user === 'unavailable') throw new Error('not available');
      return ['same.timer'];
    },
  });
  expect(queried).toEqual([undefined, 'operator', 'unavailable']);
  expect(result.resources.map((row) => row.scope)).toEqual(['system', 'user:operator']);
  expect(result.coverage.find((row) => row.scope === 'user:unavailable')?.status).toBe(
    'unavailable',
  );
  expect(
    RuntimeInventoryPolicySchema.safeParse({ timerUsers: ['--system'] }).success,
  ).toBe(false);
});

test('a working-tree declaration projects its product without granting process ownership', () => {
  const result = attributeRuntimeTarget({
    target,
    definitions: [definition],
    catalog: emptyCatalog,
  });
  expect(result.status).toBe('declared');
  expect(result.product).toEqual({
    repositoryId: 'example/product',
    identity,
    role: 'primary',
    releaseSha: null,
  });
  expect(result.provenance[0]?.source).toBe('runtime-definition');
  expect(definition.actions[0]?.ownership).toBe('borrowed');
});

test('atomic catalog identity includes the registered SHA, not a guessed active process SHA', () => {
  const catalog = HostAppsCatalogSchema.parse({
    ...emptyCatalog,
    revision: 7,
    deployments: [
      {
        identity,
        repositoryId: 'example/product',
        releaseSha: 'a'.repeat(40),
        runtimeRoot: '/srv/example',
        registeredAt: '2026-09-28T00:00:00Z',
        targets: [
          {
            id: 'server',
            kind: 'systemd',
            unit: 'example.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            resourceBudget: { memoryMb: 64, cpuPercent: 10 },
          },
        ],
      },
    ],
  });
  const result = attributeRuntimeTarget({ target, definitions: [], catalog });
  expect(result.status).toBe('declared');
  expect(result.product?.releaseSha).toBe('a'.repeat(40));
  expect(result.provenance[0]?.revision).toBe(7);
  const conflict = attributeRuntimeTarget({
    target,
    definitions: [
      {
        ...definition,
        actions: definition.actions.map((action) => ({
          ...action,
          project: { ...action.project, repository: 'example/other' },
        })),
      },
    ],
    catalog,
  });
  expect(conflict.status).toBe('conflict');
  expect(conflict.product).toBeNull();
  /* A conflict shows both claims with where each came from, so the contradiction can be read off it. */
  expect(conflict.provenance.map((item) => item.source).toSorted()).toEqual([
    'deployment-catalog',
    'runtime-definition',
  ]);
  expect(
    conflict.provenance.find((item) => item.source === 'deployment-catalog')?.revision,
  ).toBe(7);
  const foreignScope = RuntimeTargetSchema.parse({
    ...target,
    domain: 'user',
    osUid: 1000,
  });
  expect(
    attributeRuntimeTarget({ target: foreignScope, definitions: [], catalog }).status,
  ).toBe('unknown');
});

test('one repository holding two deployments attributes each unit to its own deployment, not to the repository', () => {
  const unit = (name: string) =>
    RuntimeTargetSchema.parse({
      kind: 'systemd',
      domain: 'system',
      osUid: null,
      unit: name,
    });
  const deployment = (deploymentId: string, root: string, name: string, sha: string) => ({
    identity: { ...identity, deploymentId },
    repositoryId: 'example/product',
    releaseSha: sha.repeat(40),
    runtimeRoot: root,
    registeredAt: '2026-09-28T00:00:00Z',
    targets: [
      {
        id: 'server',
        kind: 'systemd',
        unit: name,
        lifecycle: 'continuous',
        criticality: 'critical',
        resourceBudget: { memoryMb: 64, cpuPercent: 10 },
      },
    ],
  });
  const catalog = HostAppsCatalogSchema.parse({
    ...emptyCatalog,
    revision: 3,
    deployments: [
      deployment('primary', '/srv/example', 'example.service', 'a'),
      deployment('worker', '/srv/example-worker', 'example-worker.service', 'b'),
    ],
  });
  const primary = attributeRuntimeTarget({
    target: unit('example.service'),
    definitions: [],
    catalog,
  });
  const worker = attributeRuntimeTarget({
    target: unit('example-worker.service'),
    definitions: [],
    catalog,
  });
  /* One repository is the origin of both, and each unit still names the deployment it belongs to. */
  expect(primary.product?.repositoryId).toBe('example/product');
  expect(worker.product?.repositoryId).toBe('example/product');
  expect(primary.product?.identity.deploymentId).toBe('primary');
  expect(worker.product?.identity.deploymentId).toBe('worker');
  expect(primary.product?.releaseSha).toBe('a'.repeat(40));
  expect(worker.product?.releaseSha).toBe('b'.repeat(40));
  /* A unit the catalog does not hold is not borrowed from the repository's other deployments. */
  expect(
    attributeRuntimeTarget({ target: unit('stranger.service'), definitions: [], catalog })
      .status,
  ).toBe('unknown');
});

test('an atomic PM2 process is the deployment whose root it runs in, never a name alone', () => {
  const catalog = HostAppsCatalogSchema.parse({
    ...emptyCatalog,
    revision: 9,
    deployments: [
      {
        identity,
        repositoryId: 'example/product',
        releaseSha: 'b'.repeat(40),
        runtimeRoot: '/srv/example',
        registeredAt: '2026-09-28T00:00:00Z',
        targets: [
          {
            id: 'backend',
            kind: 'pm2',
            processName: 'example-backend',
            lifecycle: 'continuous',
            criticality: 'critical',
            resourceBudget: { memoryMb: 64, cpuPercent: 10 },
          },
        ],
      },
    ],
  });
  const pm2 = RuntimeTargetSchema.parse({
    kind: 'pm2',
    managerScope: '/var/lib/example/.pm2',
    osUid: 0,
    pmId: 3,
  });
  const attribute = (identity: string, workingDirectory?: string) =>
    attributeRuntimeTarget({
      target: pm2,
      definitions: [],
      catalog,
      sighting: { identity, workingDirectory },
    });
  const declared = attribute(
    'example-backend',
    `/srv/example/releases/${'b'.repeat(40)}/packages/backend`,
  );
  expect(declared.status).toBe('declared');
  expect(declared.product).toEqual({
    repositoryId: 'example/product',
    identity,
    role: 'backend',
    releaseSha: 'b'.repeat(40),
  });
  expect(declared.provenance).toEqual([
    {
      source: 'deployment-catalog',
      identity: 'example/primary/development/backend',
      revision: 9,
    },
  ]);
  /* The same name in a working tree, a sibling root, the root itself or with no directory. */
  expect(attribute('example-backend', '/opt/checkouts/example-product').status).toBe(
    'unknown',
  );
  expect(attribute('example-backend', '/srv/example-dev/releases/x').status).toBe(
    'unknown',
  );
  expect(attribute('example-backend', '/srv/example').status).toBe('unknown');
  expect(attribute('example-backend').status).toBe('unknown');
  /* A process inside the root under another name is not the declared one. */
  expect(attribute('example-frontend', '/srv/example/releases/x').status).toBe('unknown');
  /* Without the sighting's own evidence, the target coordinates alone never attribute. */
  expect(attributeRuntimeTarget({ target: pm2, definitions: [], catalog }).status).toBe(
    'unknown',
  );
});

test('inventory bounds coverage, never returns cron commands or treats a read scope as nginx ownership', async () => {
  const root = await tempRoot('inventory-read-');
  const cron = path.join(root, 'root-crontab');
  const body =
    'TOKEN=do-not-return\n# comment\n* * * * * /opt/task --credential=do-not-return\n';
  await writeFile(cron, body);
  const policy = RuntimeInventoryPolicySchema.parse({
    cronFiles: [cron],
    fragmentDirectories: [root],
    databaseInstances: [{ controller: 'postgresql', instance: 'main' }],
  });
  const result = await readRuntimeInstallation({
    policy,
    includeRoot: null,
    platform: 'linux',
    timers: async () => ['example.timer'],
  });
  expect(result.resources.filter((entry) => entry.kind === 'cron')).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('do-not-return');
  expect(
    result.resources.every(
      (entry) =>
        entry.attribution.status === 'unknown' && entry.management === 'external-managed',
    ),
  ).toBe(true);
  expect(result.coverage.find((entry) => entry.kind === 'database')?.status).toBe(
    'declaration-only',
  );
  expect(result.resources.find((entry) => entry.kind === 'database')?.state).toBe(
    'unknown',
  );
  expect(await readFile(cron, 'utf8')).toBe(body);
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    nodeId: 'node-alpha',
    environment: 'production',
    mode: 'systemd',
    stateRoot: root,
    inventory: policy,
  });
  expect(nodeRouteOwnership(profile).includeRoot).toBeNull();
  const absent = await readRuntimeInstallation({
    policy: { cronFiles: [path.join(root, 'absent')] },
    includeRoot: null,
    platform: 'linux',
    timers: async () => {
      throw new Error('provider-secret');
    },
  });
  expect(absent.coverage.filter((entry) => entry.status === 'unavailable')).toHaveLength(
    2,
  );
  expect(absent.resources).toEqual([]);
  expect(JSON.stringify(absent)).not.toContain('provider-secret');
  expect(absent.coverage.find((entry) => entry.kind === 'fragment')?.status).toBe(
    'undeclared',
  );
});

test('conflicting installation claims stay unattributed and cannot introduce credentials', async () => {
  const product = {
    repositoryId: 'example/one',
    identity,
    role: 'scheduler',
    releaseSha: null,
  };
  const result = await readRuntimeInstallation({
    policy: {
      declarations: [
        { kind: 'timer', scope: 'system', key: 'example.timer', product },
        {
          kind: 'timer',
          scope: 'system',
          key: 'example.timer',
          product: { ...product, repositoryId: 'example/two' },
        },
      ],
    },
    includeRoot: null,
    platform: 'linux',
    timers: async () => ['example.timer'],
  });
  expect(result.resources[0]?.attribution.status).toBe('conflict');
  expect(result.resources[0]?.attribution.product).toBeNull();
  expect(
    RuntimeInventoryPolicySchema.safeParse({
      databaseInstances: [
        { controller: 'postgresql', instance: 'main', password: 'secret' },
      ],
    }).success,
  ).toBe(false);
});
