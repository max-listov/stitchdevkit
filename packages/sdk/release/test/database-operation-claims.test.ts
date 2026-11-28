import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  issueDeploymentDatabase,
  releaseDeploymentDatabase,
} from '../src/deployment/database.ts';
import {
  deploymentDatabaseRegistryFile,
  readDeploymentDatabases,
} from '../src/deployment/database-registry.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('db-operation-');
  return root;
}
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'preview',
  environment: 'development',
};
function deferred() {
  let finish = () => {};
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}
test('same PID issue/issue and issue/release do not authorize foreign operations', async () => {
  const stateRoot = await fixture();
  const entered = deferred();
  const gate = deferred();
  let provisions = 0;
  let drops = 0;
  const provision = async () => {
    provisions++;
    entered.finish();
    await gate.promise;
    return { DATABASE_URL: 'postgres:///fixture' };
  };
  const a = issueDeploymentDatabase({
    stateRoot,
    identity,
    environmentNames: ['DATABASE_URL'],
    provision,
  });
  await entered.promise;
  expect(
    await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision,
    }),
  ).toMatchObject({ status: 'refused', reason: 'database-provision-in-flight' });
  expect(
    await releaseDeploymentDatabase({
      stateRoot,
      identity,
      release: async () => {
        drops++;
      },
    }),
  ).toMatchObject({ status: 'owed', reason: 'database-provision-in-flight' });
  expect(provisions).toBe(1);
  expect(drops).toBe(0);
  gate.finish();
  expect(await a).toMatchObject({ status: 'issued' });
  expect(
    await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision,
    }),
  ).toMatchObject({ status: 'issued' });
  expect(provisions).toBe(1);
});
test('same PID release/release drops once, unknown provision effects become debt', async () => {
  const stateRoot = await fixture();
  await issueDeploymentDatabase({
    stateRoot,
    identity,
    environmentNames: ['DATABASE_URL'],
    provision: async () => ({ DATABASE_URL: 'postgres:///fixture' }),
  });
  const entered = deferred();
  const gate = deferred();
  let drops = 0;
  const release = async () => {
    drops++;
    entered.finish();
    await gate.promise;
  };
  const a = releaseDeploymentDatabase({ stateRoot, identity, release });
  await entered.promise;
  expect(await releaseDeploymentDatabase({ stateRoot, identity, release })).toMatchObject(
    { status: 'owed', reason: 'database-release-in-flight' },
  );
  gate.finish();
  expect(await a).toEqual({ status: 'released' });
  expect(drops).toBe(1);
  await expect(
    issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision: async () => {
        throw new Error('effect unknown');
      },
    }),
  ).rejects.toThrow('effect unknown');
  expect((await readDeploymentDatabases(stateRoot)).entries).toMatchObject([
    {
      state: 'release-failed',
      holder: null,
      detail: expect.stringContaining('effect unknown'),
    },
  ]);
});

test('stale release settlement returns owed and preserves successor claim', async () => {
  const stateRoot = await fixture();
  await issueDeploymentDatabase({
    stateRoot,
    identity,
    environmentNames: ['DATABASE_URL'],
    provision: async () => ({ DATABASE_URL: 'postgres:///fixture' }),
  });
  const successor = crypto.randomUUID();
  const result = await releaseDeploymentDatabase({
    stateRoot,
    identity,
    release: async () => {
      const registry = await readDeploymentDatabases(stateRoot);
      const entry = registry.entries[0];
      if (!entry?.holder) throw new Error('release claim missing');
      await writeFile(
        deploymentDatabaseRegistryFile(stateRoot),
        JSON.stringify({
          ...registry,
          revision: registry.revision + 1,
          entries: [{ ...entry, holder: { ...entry.holder, claim: successor } }],
        }),
      );
    },
  });
  expect(result).toMatchObject({ status: 'owed', reason: 'database-claim-superseded' });
  expect((await readDeploymentDatabases(stateRoot)).entries[0]?.holder?.claim).toBe(
    successor,
  );
});
