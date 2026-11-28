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
  await mkdir(path.join(stateRoot, 'runtime-owner'));
  const catalogFile = path.join(stateRoot, 'runtime-owner/catalog.json');
  const catalogBytes = JSON.stringify({
    schema: 'runtime-catalog/v1',
    revision: 1,
    definitions: [],
    proposals: [],
  });
  await writeFile(catalogFile, catalogBytes);
  /* The manager answers one question and records every call, so a control command would show. */
  const calls = path.join(stateRoot, 'pm2-calls');
  const pm2Command = path.join(stateRoot, 'pm2');
  const entry = {
    pm_id: 0,
    name: 'example-bot',
    pid: 4242,
    pm2_env: { status: 'online', pm_uptime: 1_700_000_000_000, pm_cwd: checkout },
  };
  await writeFile(
    pm2Command,
    `#!/bin/sh\necho "$*" >> '${calls}'\nif [ "$#" -ne 1 ] || [ "$1" != 'jlist' ]; then exit 73; fi\ncat <<'JSON'\n${JSON.stringify([entry])}\nJSON\n`,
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
   * from what it sees (the project, the PM2 name, the repository with its slash dropped) name none.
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

  /* Nothing was asked of the manager but to list, and nothing was declared on the process's behalf. */
  const asked = (await readFile(calls, 'utf8')).trim().split('\n');
  expect(new Set(asked)).toEqual(new Set(['jlist']));
  expect(await readFile(catalogFile, 'utf8')).toBe(catalogBytes);
});
