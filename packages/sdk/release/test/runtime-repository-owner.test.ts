import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { RuntimeAttributionSchema } from '../src/contract/runtime-attribution.ts';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';
import {
  attributeRuntimeRepository,
  withRuntimeRepository,
} from '../src/runtime/target/repository.ts';

const tempRoot = temporaryRoots();
const identity = {
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'primary',
  environment: 'development',
};
const check = {
  service: 'example.observation',
  nodeId: 'node-alpha',
  checkId: 'ready',
  key: '',
  keyKind: 'plain',
};

test.each([
  ['no project', undefined],
  ['repository only', { repository: 'example/declared' }],
  ['identity only', { identity }],
  ['checks only', { checks: [check] }],
])(
  'the installed owner reads passport ownership with %s in its runtime definition',
  async (_label, project) => {
    const stateRoot = await tempRoot('runtime-passport-owner-');
    const checkout = path.join(stateRoot, 'checkout');
    const home = path.join(stateRoot, 'pm2-home');
    await mkdir(checkout);
    await mkdir(home);
    await writeFile(
      path.join(checkout, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/application',
          project: 'application',
          productName: 'Application',
        },
      }),
    );
    const definition = RuntimeDefinitionSchema.parse({
      schema: 'runtime-definition/v1',
      id: 'example',
      revision: 7,
      label: 'Example',
      actions: [
        {
          id: 'bot',
          target: { kind: 'pm2', managerScope: home, osUid: 501, pmId: 0 },
          role: 'primary',
          ownership: 'borrowed',
          desired: 'running',
          readiness: { kind: 'none' },
          ...(project ? { project } : {}),
        },
      ],
      edges: [],
      maxParallel: 1,
    });
    await mkdir(path.join(stateRoot, 'runtime-owner'));
    const catalogFile = path.join(stateRoot, 'runtime-owner/catalog.json');
    const catalogBytes = JSON.stringify({
      schema: 'runtime-catalog/v1',
      revision: 1,
      definitions: [definition],
      proposals: [],
    });
    await writeFile(catalogFile, catalogBytes);
    const pm2Command = path.join(stateRoot, 'pm2');
    const entry = {
      pm_id: 0,
      name: 'example-bot',
      pid: 4242,
      pm2_env: {
        status: 'online',
        pm_uptime: 1_700_000_000_000,
        pm_cwd: checkout,
      },
    };
    await writeFile(
      pm2Command,
      `#!/bin/sh\nif [ "$#" -ne 1 ] || [ "$1" != 'jlist' ]; then exit 73; fi\ncat <<'JSON'\n${JSON.stringify([entry])}\nJSON\n`,
    );
    await chmod(pm2Command, 0o755);
    const owner = await createInstalledRuntimeOwner({
      profile: HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'pm2',
        nodeId: 'node-alpha',
        environment: 'development',
        stateRoot,
        pm2Command,
        observedScopes: { pm2: [{ managerScope: home, osUid: 501 }] },
      }),
      platform: 'darwin',
      bootId: async () => 'b'.repeat(64),
    });
    const page = await owner.observedTargets();
    const driver = page.drivers.find((item) => item.kind === 'pm2');
    if (driver?.status !== 'listed') throw new Error('the fixture PM2 must be listed');
    expect(driver.refused ?? []).toEqual([]);
    expect(driver.targets).toHaveLength(1);
    const target = driver.targets[0];
    expect(target?.status).toBe('running');
    expect(target?.attribution).toEqual({
      status: 'repository',
      product: null,
      ...(definition.actions[0]?.project?.checks ? { checks: [] } : {}),
      repository: {
        root: checkout,
        identity: {
          repositoryId: 'example/application',
          project: 'application',
          productName: 'Application',
        },
        matchesDeclaration: null,
      },
      provenance: [
        { source: 'runtime-definition', identity: 'example/bot', revision: 7 },
        {
          source: 'repository-passport',
          identity: path.join(checkout, '.passport.json'),
          revision: null,
        },
      ],
    });
    expect(await readFile(catalogFile, 'utf8')).toBe(catalogBytes);
  },
);

test.each(['example/application', 'example/other'])(
  'a complete declaration keeps its product and passport match for %s',
  (repositoryId) => {
    const attribution = RuntimeAttributionSchema.parse({
      status: 'declared',
      product: { repositoryId, identity, role: 'bot', releaseSha: null },
      checks: [check],
      provenance: [
        { source: 'runtime-definition', identity: 'example/bot', revision: 8 },
      ],
    });
    const result = withRuntimeRepository(attribution, {
      root: '/work/application',
      identity: { repositoryId: 'example/application' },
    });
    expect(result.status).toBe('declared');
    expect(result.product).toEqual(attribution.product);
    expect(result.checks).toEqual(attribution.checks);
    expect(result.repository?.matchesDeclaration).toBe(
      repositoryId === 'example/application',
    );
  },
);

test('conflicting claims remain conflicting when a passport is found', () => {
  const attribution = RuntimeAttributionSchema.parse({
    status: 'conflict',
    product: null,
    provenance: [{ source: 'runtime-definition', identity: 'example/bot', revision: 8 }],
  });
  const result = withRuntimeRepository(attribution, {
    root: '/work/application',
    identity: { repositoryId: 'example/application' },
  });
  expect(result.status).toBe('conflict');
  expect(result.product).toBeNull();
  expect(result.repository?.matchesDeclaration).toBeNull();
  expect(result.provenance.slice(0, -1)).toEqual(attribution.provenance);
});

test.each([
  {
    status: 'platform',
    platform: {
      evidence: 'macos-system-volume',
      packages: ['com.example.system'],
      path: '/System/example',
    },
  },
  {
    status: 'third-party',
    thirdParty: {
      evidence: 'operator-declaration',
      vendor: 'Example',
      product: 'Agent',
      path: '/opt/example',
      teamId: null,
      declaredBy: 'operator',
    },
  },
])('a $status owner never requests passport evidence', async (claim) => {
  const attribution = RuntimeAttributionSchema.parse({
    ...claim,
    product: null,
    provenance: [],
  });
  const result = await attributeRuntimeRepository(
    attribution,
    async () => {
      throw new Error('must not read another owner passport');
    },
    {
      identity: 'example',
      status: 'running',
      workingDirectory: '/work/application',
      target: { kind: 'pm2', managerScope: '/tmp/manager', osUid: 501, pmId: 0 },
    },
    new AbortController().signal,
  );
  expect(result).toBe(attribution);
});
