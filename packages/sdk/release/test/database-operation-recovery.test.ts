import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  collectDeploymentDatabaseDebt,
  issueDeploymentDatabase,
  releaseDeploymentDatabase,
} from '../src/deployment/database.ts';
import {
  deploymentDatabaseRegistryFile,
  readDeploymentDatabases,
} from '../src/deployment/database-registry.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('db-native-recovery-');
  return root;
}
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'fixture',
  deploymentId: 'isolated',
  environment: 'test',
};

test('native crash before or after synthetic provision preserves debt until default owner-proof collection', async () => {
  for (const effect of [false, true]) {
    const stateRoot = await fixture();
    const marker = path.join(stateRoot, 'entered');
    const created = path.join(stateRoot, 'external-effect');
    const script = path.join(stateRoot, 'child.ts');
    const module = Bun.resolveSync('../src/deployment/database', import.meta.dir);
    await writeFile(
      script,
      `import {issueDeploymentDatabase} from ${JSON.stringify(module)};
await issueDeploymentDatabase({stateRoot:${JSON.stringify(stateRoot)},identity:${JSON.stringify(identity)},environmentNames:['DATABASE_URL'],provision:async()=>{
${effect ? `await Bun.write(${JSON.stringify(created)},'synthetic-effect');` : ''}
await Bun.write(${JSON.stringify(marker)},'entered');await Bun.sleep(30000);return {DATABASE_URL:'postgres:///isolated'};
}});`,
    );
    const child = spawnUnderTest([process.execPath, script], {
      stdout: 'ignore',
      stderr: 'pipe',
    });
    try {
      await until(() => Bun.file(marker).exists(), 5_000);
      expect(await Bun.file(marker).exists()).toBeTrue();
      expect(await Bun.file(created).exists()).toBe(effect);
      child.kill('SIGKILL');
      await child.exited;
      let provisions = 0;
      let drops = 0;
      expect(
        await issueDeploymentDatabase({
          stateRoot,
          identity,
          environmentNames: ['DATABASE_URL'],
          provision: async () => {
            provisions++;
            return { DATABASE_URL: 'postgres:///isolated' };
          },
        }),
      ).toMatchObject({ status: 'refused', reason: 'database-release-debt' });
      expect(provisions).toBe(0);
      expect((await readDeploymentDatabases(stateRoot)).entries[0]).toMatchObject({
        state: 'release-failed',
        holder: null,
      });
      const collected = await collectDeploymentDatabaseDebt({
        stateRoot,
        projectId: identity.projectId,
        release: async () => {
          drops++;
          await rm(created, { force: true });
        },
      });
      expect(collected.collected).toEqual([identity]);
      expect(drops).toBe(1);
      expect((await readDeploymentDatabases(stateRoot)).entries).toEqual([]);
    } finally {
      await stopProcessGroup(child);
      await child.exited;
    }
  }
}, 15000);

test('late successful provision after disappearing claim records reconciliation instead of green success', async () => {
  const stateRoot = await fixture();
  const result = await issueDeploymentDatabase({
    stateRoot,
    identity,
    environmentNames: ['DATABASE_URL'],
    provision: async () => {
      await writeFile(
        deploymentDatabaseRegistryFile(stateRoot),
        JSON.stringify({ schema: 'deployment-databases/v2', revision: 2, entries: [] }),
      );
      return { DATABASE_URL: 'postgres:///isolated' };
    },
  });
  expect(result).toMatchObject({
    status: 'refused',
    reason: 'database-claim-superseded',
  });
  expect((await readDeploymentDatabases(stateRoot)).entries[0]).toMatchObject({
    state: 'release-failed',
    holder: null,
    detail: expect.stringContaining('external effect requires reconciliation'),
  });
});

test('holder lifetime changed under same operation UUID cannot settle as released', async () => {
  const stateRoot = await fixture();
  await issueDeploymentDatabase({
    stateRoot,
    identity,
    environmentNames: ['DATABASE_URL'],
    provision: async () => ({ DATABASE_URL: 'postgres:///isolated' }),
  });
  const outcome = await releaseDeploymentDatabase({
    stateRoot,
    identity,
    release: async () => {
      const registry = await readDeploymentDatabases(stateRoot);
      const entry = registry.entries[0];
      if (!entry?.holder?.process) throw new Error('native fixture owner missing');
      await writeFile(
        deploymentDatabaseRegistryFile(stateRoot),
        JSON.stringify({
          ...registry,
          entries: [
            {
              ...entry,
              holder: {
                ...entry.holder,
                process: { ...entry.holder.process, startId: '1' },
              },
            },
          ],
        }),
      );
    },
  });
  expect(outcome).toMatchObject({ status: 'owed', reason: 'database-claim-superseded' });
  expect((await readDeploymentDatabases(stateRoot)).entries[0]?.state).toBe('releasing');
});

test('corrupt and unavailable registry refuse effects and preserve cause, including failed settlement', async () => {
  for (const bad of ['{broken', 'directory']) {
    const stateRoot = await fixture();
    const file = deploymentDatabaseRegistryFile(stateRoot);
    if (bad === 'directory') await mkdir(file);
    else await writeFile(file, bad);
    let effects = 0;
    await expect(
      issueDeploymentDatabase({
        stateRoot,
        identity,
        environmentNames: ['DATABASE_URL'],
        provision: async () => {
          effects++;
          return { DATABASE_URL: 'postgres:///isolated' };
        },
      }),
    ).rejects.toThrow();
    expect(effects).toBe(0);
  }
  const stateRoot = await fixture();
  const primary = new Error('external-provision-failed');
  let caught: unknown;
  try {
    await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision: async () => {
        await writeFile(deploymentDatabaseRegistryFile(stateRoot), '{broken');
        throw primary;
      },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AggregateError);
  if (!(caught instanceof AggregateError)) throw new Error('aggregate missing');
  expect(caught.errors).toContain(primary);
  expect(caught.errors[1]).toMatchObject({
    message: 'deployment-database-registry-corrupt',
    cause: expect.any(SyntaxError),
  });
});

test('missing or empty provision environment persists validation debt instead of issued/live intent', async () => {
  const invalidEnvironments: Record<string, string>[] = [{}, { DATABASE_URL: '' }];
  for (const environment of invalidEnvironments) {
    const stateRoot = await fixture();
    const result = await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision: async () => environment,
    });
    expect(result).toMatchObject({
      status: 'refused',
      reason: 'database-environment-invalid',
    });
    expect((await readDeploymentDatabases(stateRoot)).entries[0]).toMatchObject({
      state: 'release-failed',
      holder: null,
      detail: expect.stringContaining('database-environment-invalid'),
    });
    let again = 0;
    expect(
      await issueDeploymentDatabase({
        stateRoot,
        identity,
        environmentNames: ['DATABASE_URL'],
        provision: async () => {
          again++;
          return { DATABASE_URL: 'postgres:///isolated' };
        },
      }),
    ).toMatchObject({ status: 'refused', reason: 'database-release-debt' });
    expect(again).toBe(0);
  }
});

test('collector preserves failed-drop and corrupt-settlement aggregate causes', async () => {
  const stateRoot = await fixture();
  await expect(
    issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision: async () => {
        throw new Error('initial-provision-uncertain');
      },
    }),
  ).rejects.toThrow('initial-provision-uncertain');
  const primary = new Error('collector-drop-primary');
  let caught: unknown;
  try {
    await collectDeploymentDatabaseDebt({
      stateRoot,
      projectId: identity.projectId,
      release: async () => {
        await writeFile(deploymentDatabaseRegistryFile(stateRoot), '{broken');
        throw primary;
      },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AggregateError);
  if (!(caught instanceof AggregateError)) throw new Error('aggregate missing');
  expect(caught.errors).toContain(primary);
  expect(caught.errors[1]).toMatchObject({
    message: 'deployment-database-registry-corrupt',
    cause: expect.any(SyntaxError),
  });
});

test('failed provision after disappearing claim retains an uncertain-effect debt', async () => {
  const stateRoot = await fixture();
  await expect(
    issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision: async () => {
        await writeFile(
          deploymentDatabaseRegistryFile(stateRoot),
          JSON.stringify({ schema: 'deployment-databases/v2', revision: 2, entries: [] }),
        );
        throw new Error('created-then-unconfirmed');
      },
    }),
  ).rejects.toThrow('created-then-unconfirmed');
  expect((await readDeploymentDatabases(stateRoot)).entries[0]).toMatchObject({
    state: 'release-failed',
    holder: null,
    detail: expect.stringContaining('created-then-unconfirmed'),
  });
});

test('provision callback cannot mutate captured deployment authority or widen declared environment names', async () => {
  const stateRoot = await fixture();
  const original = { ...identity };
  const result = await issueDeploymentDatabase({
    stateRoot,
    identity: original,
    environmentNames: ['DATABASE_URL'],
    provision: async (context) => {
      context.identity.projectId = 'callback-forged-project';
      Object.defineProperty(context.environmentNames, '0', {
        value: 'FORGED_ENVIRONMENT',
      });
      return { FORGED_ENVIRONMENT: 'forged' };
    },
  });
  expect(result).toMatchObject({
    status: 'refused',
    reason: 'database-environment-invalid',
  });
  expect(original).toEqual(identity);
  const entries = (await readDeploymentDatabases(stateRoot)).entries;
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    identity,
    environmentNames: ['DATABASE_URL'],
    state: 'release-failed',
    holder: null,
  });
});

test('drop callback receives independent deployment identity and declared-name copies', async () => {
  const stateRoot = await fixture();
  const original = { ...identity };
  await issueDeploymentDatabase({
    stateRoot,
    identity: original,
    environmentNames: ['DATABASE_URL'],
    provision: async () => ({ DATABASE_URL: 'postgres:///isolated' }),
  });
  const released = await releaseDeploymentDatabase({
    stateRoot,
    identity: original,
    release: async (context) => {
      context.identity.projectId = 'callback-forged-project';
      Object.defineProperty(context.environmentNames, '0', {
        value: 'FORGED_ENVIRONMENT',
      });
    },
  });
  expect(released).toEqual({ status: 'released' });
  expect(original).toEqual(identity);
  expect((await readDeploymentDatabases(stateRoot)).entries).toEqual([]);
});

test('persisted issued environment and registry identity declarations fail closed', async () => {
  const stamp = new Date().toISOString();
  const base = {
    identity,
    environmentNames: ['DATABASE_URL'],
    state: 'issued',
    holder: null,
    issuedAt: stamp,
    updatedAt: stamp,
  };
  const valid = { ...base, environment: { DATABASE_URL: 'postgres:///isolated' } };
  for (const registry of [
    { schema: 'deployment-databases/v2', revision: 0, entries: [base] },
    {
      schema: 'deployment-databases/v2',
      revision: 0,
      entries: [{ ...base, environment: {} }],
    },
    {
      schema: 'deployment-databases/v2',
      revision: 0,
      entries: [
        {
          ...base,
          environment: { DATABASE_URL: 'postgres:///isolated', EXTRA_URL: 'undeclared' },
        },
      ],
    },
    { schema: 'deployment-databases/v2', revision: 0, entries: [valid, valid] },
    {
      schema: 'deployment-databases/v2',
      revision: Number.MAX_SAFE_INTEGER + 1,
      entries: [],
    },
  ]) {
    const stateRoot = await fixture();
    await writeFile(deploymentDatabaseRegistryFile(stateRoot), JSON.stringify(registry));
    let effects = 0;
    await expect(
      issueDeploymentDatabase({
        stateRoot,
        identity,
        environmentNames: ['DATABASE_URL'],
        provision: async () => {
          effects++;
          return { DATABASE_URL: 'postgres:///isolated' };
        },
      }),
    ).rejects.toThrow('deployment-database-registry-corrupt');
    expect(effects).toBe(0);
  }
});

test('issued retry refuses declaration drift and exact retry performs no new external effect', async () => {
  const stateRoot = await fixture();
  let effects = 0;
  const provision = async () => {
    effects++;
    return { DATABASE_URL: 'postgres:///isolated' };
  };
  expect(
    await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision,
    }),
  ).toMatchObject({ status: 'issued' });
  expect(
    await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['RENAMED_DATABASE_URL'],
      provision,
    }),
  ).toMatchObject({ status: 'refused', reason: 'database-environment-invalid' });
  expect(effects).toBe(1);
  expect(
    await issueDeploymentDatabase({
      stateRoot,
      identity,
      environmentNames: ['DATABASE_URL'],
      provision,
    }),
  ).toMatchObject({
    status: 'issued',
    environment: { DATABASE_URL: 'postgres:///isolated' },
  });
  expect(effects).toBe(1);
  expect((await readDeploymentDatabases(stateRoot)).entries[0]?.environmentNames).toEqual(
    ['DATABASE_URL'],
  );
});
