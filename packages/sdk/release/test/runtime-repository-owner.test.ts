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
    await mkdir(checkout);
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
          target: {
            kind: 'systemd',
            domain: 'system',
            osUid: null,
            unit: 'example-bot.service',
          },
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
    const systemctlCommand = path.join(stateRoot, 'systemctl');
    await writeFile(
      systemctlCommand,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "list-units" ]; then',
        '    echo "example-bot.service loaded active running Example Bot"',
        '    exit 0',
        '  fi',
        '  if [ "$arg" = "show" ]; then',
        '    echo "Id=example-bot.service"',
        '    echo "ActiveState=active"',
        '    echo "MainPID=4242"',
        '    echo "InvocationID=abc123"',
        '    echo "FragmentPath=/etc/systemd/system/example-bot.service"',
        `    echo "WorkingDirectory=${checkout}"`,
        '    echo "Transient=no"',
        '    echo "Slice=system.slice"',
        '    echo "ExecStart={ path=/usr/local/bin/bun ; argv[]=/usr/local/bin/bun dist/bot.js ; ignore_errors=no }"',
        '    exit 0',
        '  fi',
        'done',
        'exit 1',
        '',
      ].join('\n'),
    );
    await chmod(systemctlCommand, 0o755);
    const owner = await createInstalledRuntimeOwner({
      profile: HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-alpha',
        environment: 'development',
        stateRoot,
      }),
      platform: 'linux',
      bootId: async () => 'b'.repeat(64),
      systemctl: systemctlCommand,
    });
    const page = await owner.observedTargets();
    const driver = page.drivers.find((item) => item.kind === 'systemd');
    if (driver?.status !== 'listed')
      throw new Error('the fixture systemd must be listed');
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
      target: { kind: 'systemd', domain: 'system', osUid: null, unit: 'example.service' },
    },
    new AbortController().signal,
  );
  expect(result).toBe(attribution);
});
