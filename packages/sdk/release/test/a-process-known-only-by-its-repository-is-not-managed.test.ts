import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';

/*
 * A checkout's passport says which repository a running process came from. It does not
 * say which deployment the process is, who may restart it or what release it runs: that
 * is a declaration, and nobody made one. So the node shows the repository and refuses to
 * manage the process — every control entry is addressed by a declared definition, and a
 * process found only by its files has none.
 */

const tempRoot = temporaryRoots();

test('a process attributed only by its repository is shown and never managed', async () => {
  const stateRoot = await tempRoot('runtime-repository-only-');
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
  await mkdir(path.join(stateRoot, 'runtime-owner'));
  const catalogFile = path.join(stateRoot, 'runtime-owner/catalog.json');
  const catalogBytes = JSON.stringify({
    schema: 'runtime-catalog/v1',
    revision: 1,
    definitions: [],
    proposals: [],
  });
  await writeFile(catalogFile, catalogBytes);
  /* The manager answers read-only queries and records every call, so a control command would show. */
  const calls = path.join(stateRoot, 'systemctl-calls');
  const systemctl = path.join(stateRoot, 'systemctl');
  await writeFile(
    systemctl,
    [
      '#!/bin/sh',
      `echo "$*" >> '${calls}'`,
      'for arg in "$@"; do',
      '  if [ "$arg" = "list-units" ]; then',
      '    echo "example-bot.service loaded active running Example Bot"',
      '    exit 0',
      '  fi',
      '  if [ "$arg" = "show" ]; then',
      '    echo "Id=example-bot.service"',
      '    echo "ActiveState=active"',
      '    echo "MainPID=4242"',
      '    echo "InvocationID=inv-example-bot"',
      '    echo "FragmentPath=/etc/systemd/system/example-bot.service"',
      `    echo "WorkingDirectory=${checkout}"`,
      '    echo "Transient=no"',
      '    echo "Slice=system.slice"',
      '    echo "ExecStart={ path=/usr/local/bin/bun ; argv[]=/usr/local/bin/bun dist/bot.js ; ignore_errors=no }"',
      '    exit 0',
      '  fi',
      'done',
      'exit 73',
      '',
    ].join('\n'),
  );
  await chmod(systemctl, 0o755);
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
    systemctl,
  });

  const page = await owner.observedTargets();
  const driver = page.drivers.find((item) => item.kind === 'systemd');
  if (driver?.status !== 'listed') throw new Error('the fixture systemd must be listed');
  const target = driver.targets[0];
  /* Shown with what the files say, and nothing the files do not say. */
  expect(target?.attribution).toEqual({
    status: 'repository',
    product: null,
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
      {
        source: 'repository-passport',
        identity: path.join(checkout, '.passport.json'),
        revision: null,
      },
    ],
  });

  /*
   * Every way to manage it is addressed by a definition, and the names a caller might derive
   * from what it sees (the project, the process name, the repository with its slash dropped) name none.
   */
  const revision = 1;
  const desiredStates: Array<'running' | 'stopped'> = ['running', 'stopped'];
  for (const definitionId of ['application', 'example-bot', 'example-application']) {
    expect(await owner.plan(definitionId, revision)).toMatchObject({
      status: 'not-found',
    });
    expect(
      await owner.start({
        requestId: crypto.randomUUID(),
        definitionId,
        expectedDefinitionRevision: revision,
        expectedPlanDigest: 'a'.repeat(64),
      }),
    ).toMatchObject({ status: 'not-found' });
    for (const desired of desiredStates)
      expect(
        await owner.executeTransition({
          requestId: crypto.randomUUID(),
          definitionId,
          expectedCatalogRevision: 1,
          expectedDefinitionRevision: revision,
          desired,
          expectedPreviewDigest: 'a'.repeat(64),
        }),
      ).toMatchObject({ status: 'not-found' });
    expect(
      await owner.executeRestart({
        requestId: crypto.randomUUID(),
        definitionId,
        expectedCatalogRevision: 1,
        expectedDefinitionRevision: revision,
        expectedPreviewDigest: 'a'.repeat(64),
      }),
    ).toMatchObject({ status: 'not-found' });
  }

  /* Nothing was asked of the manager but to read, and nothing was declared on the process's behalf. */
  const asked = (await readFile(calls, 'utf8')).trim().split('\n');
  expect(asked.length).toBeGreaterThan(0);
  expect(
    asked.every((line) => line.includes('list-units') || line.includes('show')),
  ).toBe(true);
  expect(await readFile(catalogFile, 'utf8')).toBe(catalogBytes);
});
