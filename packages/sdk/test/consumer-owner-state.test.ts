import { expect, test } from 'bun:test';
import { link, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  OWNER_RECORD_REOPENS_AFTER_REPLACEMENT,
  readOwnerRecord,
  writeOwnerRecord,
} from '../src/consumer-update/owner-state.ts';
import { installedDependency } from '../src/installed-dependency.ts';
import { loadOnDemand } from '../src/load-on-demand.ts';
import { devkitPackageRoot } from '../src/package-root.ts';

// Injected SDK errors must come from the module whose predicate is under test.
const { createManagedFileBoundary, ManagedFileError }: typeof import('stitchkit/files') =
  await loadOnDemand(() => import(Bun.resolveSync('stitchkit/files', devkitPackageRoot)));

const tempRoot = temporaryRoots();

async function fixture() {
  const root = await tempRoot('consumer-owner-state-');
  const context = { stateRoot: root };
  await writeOwnerRecord('lease.json', { phase: 'awaiting-admission' }, context);
  return { root, context };
}

test('owner record reopens changed or retired snapshots before decoding their bytes', async () => {
  const { context } = await fixture();
  let reads = 0;
  const boundary: typeof createManagedFileBoundary = async (config) => {
    const actual = await createManagedFileBoundary(config);
    return {
      ...actual,
      async read(relative, options) {
        reads++;
        if (reads === 1)
          throw new ManagedFileError('FILE_CHANGED', 'replaced during read');
        const record = await actual.read(relative, options);
        if (reads === 2) {
          if (!record.observation) throw new Error('Descriptor observation required');
          return {
            ...record,
            bytes: new Uint8Array([0xff]),
            observation: { ...record.observation, nlink: 0 },
          };
        }
        return record;
      },
    };
  };
  expect(await readOwnerRecord('lease.json', context, boundary)).toEqual({
    phase: 'awaiting-admission',
  });
  expect(reads).toBe(3);
});

test('owner record preserves the exact refusal after the bounded snapshot read budget', async () => {
  const { context } = await fixture();
  const failure = new ManagedFileError('FILE_CHANGED', 'continuous replacement');
  let reads = 0;
  const boundary: typeof createManagedFileBoundary = async (config) => ({
    ...(await createManagedFileBoundary(config)),
    async read() {
      reads++;
      throw failure;
    },
  });
  await expect(readOwnerRecord('lease.json', context, boundary)).rejects.toBe(failure);
  expect(reads).toBe(OWNER_RECORD_REOPENS_AFTER_REPLACEMENT + 1);
});

test('owner record preserves a foreign installation error without treating it as its own retry', async () => {
  const { context } = await fixture();
  const application = await tempRoot('foreign-owner-files-');
  const owner = await installedDependency('stitchkit', devkitPackageRoot);
  if (!owner) throw new Error('Owning StitchKit installation unavailable');
  await writeFile(
    path.join(application, 'package.json'),
    JSON.stringify({
      name: 'foreign-owner-fixture',
      private: true,
      type: 'module',
      dependencies: { stitchkit: owner.metadata.version },
    }),
  );
  await requireProcess(
    [
      'bun',
      'install',
      '--ignore-scripts',
      '--backend',
      'copyfile',
      '--linker',
      'isolated',
    ],
    application,
  );
  const foreign: typeof import('stitchkit/files') = await loadOnDemand(
    () => import(Bun.resolveSync('stitchkit/files', application)),
  );
  const failure = new foreign.ManagedFileError('FILE_CHANGED', 'foreign installation');
  expect(failure).not.toBeInstanceOf(ManagedFileError);
  let reads = 0;
  const boundary: typeof createManagedFileBoundary = async (config) => ({
    ...(await createManagedFileBoundary(config)),
    async read() {
      reads++;
      throw failure;
    },
  });
  await expect(readOwnerRecord('lease.json', context, boundary)).rejects.toBe(failure);
  expect(reads).toBe(1);
});

/*
 * A worker publishes its lease several times in a row while it starts, and the reader met a
 * replacement on three consecutive opens under a loaded gate: the native parent exited with
 * `managed file changed during read` before it published readiness.
 */
test('a record replaced on several consecutive reads is still read once the writer has published', async () => {
  const { context } = await fixture();
  let reads = 0;
  const boundary: typeof createManagedFileBoundary = async (config) => {
    const actual = await createManagedFileBoundary(config);
    return {
      ...actual,
      async read(relative, options) {
        reads++;
        if (reads <= 5)
          throw new ManagedFileError('FILE_CHANGED', 'replaced during read');
        return actual.read(relative, options);
      },
    };
  };
  expect(await readOwnerRecord('lease.json', context, boundary)).toEqual({
    phase: 'awaiting-admission',
  });
  expect(reads).toBe(6);
});

test('owner record waits for the staging hardlink to retire before decoding publication bytes', async () => {
  const { root, context } = await fixture();
  const staging = path.join(root, 'staging.json');
  await link(path.join(root, 'lease.json'), staging);
  let reads = 0;
  const boundary: typeof createManagedFileBoundary = async (config) => {
    const actual = await createManagedFileBoundary(config);
    return {
      ...actual,
      async read(relative, options) {
        const record = await actual.read(relative, options);
        reads++;
        if (reads === 1) {
          expect(record.observation?.nlink).toBe(2);
          await unlink(staging);
          return { ...record, bytes: new Uint8Array([0xff]) };
        }
        return record;
      },
    };
  };
  expect(await readOwnerRecord('lease.json', context, boundary)).toEqual({
    phase: 'awaiting-admission',
  });
  expect(reads).toBe(2);
});

for (const links of [2, 3]) {
  test(`owner record refuses a persistent ${links}-link inode without decoding it`, async () => {
    const { root, context } = await fixture();
    const file = path.join(root, 'lease.json');
    await writeFile(file, new Uint8Array([0xff]));
    for (let index = 1; index < links; index++)
      await link(file, path.join(root, `alias-${index}.json`));
    let reads = 0;
    const boundary: typeof createManagedFileBoundary = async (config) => {
      const actual = await createManagedFileBoundary(config);
      return {
        ...actual,
        async read(relative, options) {
          reads++;
          return actual.read(relative, options);
        },
      };
    };
    await expect(readOwnerRecord('lease.json', context, boundary)).rejects.toMatchObject({
      code: 'FILE_UNSAFE_LINK',
    });
    /* Two links are reread through the writer's window, a third is never a publication. */
    if (links === 2) expect(reads).toBeGreaterThan(3);
    else expect(reads).toBe(1);
  });
}

test('a staging link a loaded writer removes late is waited for, not refused', async () => {
  const { root, context } = await fixture();
  const staging = path.join(root, 'staging.json');
  await link(path.join(root, 'lease.json'), staging);
  let reads = 0;
  const boundary: typeof createManagedFileBoundary = async (config) => {
    const actual = await createManagedFileBoundary(config);
    return {
      ...actual,
      async read(relative, options) {
        reads++;
        /* The writer's unlink lands after several rereads, as on a descheduled writer. */
        if (reads === 6) await unlink(staging);
        return actual.read(relative, options);
      },
    };
  };
  expect(await readOwnerRecord('lease.json', context, boundary)).toEqual({
    phase: 'awaiting-admission',
  });
  expect(reads).toBe(6);
});

for (const unsafe of ['symlink', 'json', 'utf8', 'oversize']) {
  test(`owner record refuses ${unsafe} immediately without snapshot retries`, async () => {
    const { root, context } = await fixture();
    const file = path.join(root, 'lease.json');
    let record = 'lease.json';
    if (unsafe === 'symlink') {
      await symlink(file, path.join(root, 'alias.json'));
      record = 'alias.json';
    } else if (unsafe === 'json') await writeFile(file, '{');
    else if (unsafe === 'utf8') await writeFile(file, new Uint8Array([0xff]));
    else await writeFile(file, 'x'.repeat(262_145));
    let reads = 0;
    const boundary: typeof createManagedFileBoundary = async (config) => {
      const actual = await createManagedFileBoundary(config);
      return {
        ...actual,
        async read(relative, options) {
          reads++;
          return actual.read(relative, options);
        },
      };
    };
    await expect(readOwnerRecord(record, context, boundary)).rejects.toThrow();
    expect(reads).toBe(1);
  });
}
