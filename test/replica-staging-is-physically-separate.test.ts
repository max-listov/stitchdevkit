import { expect, test } from 'bun:test';
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  manageReplicaStaging,
  replicaStagingCommand,
} from '../scripts/release-replica-staging.ts';
import { DeclarationSchema, runReplication } from '../scripts/release-replicate.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

test('ordinary staging is disposable; the independent store and key survive', async () => {
  const root = await tempRoot('carrier-independent-');
  const paths = {
    originRoot: path.join(root, 'store'),
    stagingRoot: path.join(root, 'staging'),
    trustKey: path.join(root, 'key.pem'),
  };
  await mkdir(paths.originRoot);
  await writeFile(path.join(paths.originRoot, 'retained'), 'store');
  await writeFile(paths.trustKey, 'key');
  expect(
    (await runProcess(['bash', '-c', replicaStagingCommand(paths, 'prepare')], root))
      .exitCode,
  ).toBe(0);
  await writeFile(path.join(paths.stagingRoot, 'discarded'), 'scratch');
  await manageReplicaStaging(paths, 'remove');
  await expect(stat(paths.stagingRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(path.join(paths.originRoot, 'retained'), 'utf8')).toBe('store');
  expect(await readFile(paths.trustKey, 'utf8')).toBe('key');
});

test.each(['independent', 'source', 'source-alias'])(
  'carrier preserves its publisher source with %s staging',
  async (kind) => {
    const root = await tempRoot('carrier-retained-source-');
    const physical = path.join(root, 'physical');
    const source = path.join(physical, 'source');
    await mkdir(source, { recursive: true });
    await symlink(physical, path.join(root, 'alias'));
    const marker = path.join(source, 'retained');
    await writeFile(marker, 'publisher');
    const key = path.join(root, 'key.pem');
    await writeFile(key, 'key');
    const stagingRoot =
      kind === 'source'
        ? source
        : kind === 'source-alias'
          ? path.join(root, 'alias/source')
          : path.join(root, 'staging');
    const declaration = DeclarationSchema.parse({
      schema: 'release-origin-replicas/v1',
      originRoot: source,
      trustKey: key,
      replicas: [
        {
          label: 'local',
          host: 'localhost',
          originRoot: path.join(root, 'target-store'),
          stagingRoot,
          trustKey: key,
        },
      ],
    });
    const call = runReplication(
      [
        '--owner-installer',
        path.join(root, 'installer'),
        '--owner-approval',
        path.join(root, 'approval'),
        '--no-update',
      ],
      {
        readDeclaration: async () => declaration,
        readApproval: async () => ({
          schema: 'node-owner-source-approval/v1',
          version: '1.2.3',
          sourceSha: 'a'.repeat(40),
          installerSha256: 'b'.repeat(64),
          suiteDigest: 'c'.repeat(64),
          releaseDigest: 'd'.repeat(64),
          sourceArchiveSha256: 'e'.repeat(64),
          channelStatementDigest: 'f'.repeat(64),
          keyId: '0'.repeat(64),
        }),
        verifyInstaller: async () => undefined,
        ownerFrozen: async () => {
          throw new Error('this replication names its approval');
        },
        carry: async (command) => {
          if (command[0] !== 'ssh')
            return { ok: false, stdout: '', stderr: 'intentional copy refusal' };
          const program = command[2];
          if (!program) throw new Error('Missing carrier program');
          const result = await runProcess(['bash', '-c', program], root);
          return { ...result, ok: result.exitCode === 0 };
        },
      },
    );
    if (kind === 'source')
      await expect(call).rejects.toThrow('replica-retained-path-overlap');
    else {
      const result = await call;
      expect(result.results[0]?.status).toBe('failed');
      expect(result.results[0]?.detail).toContain(
        kind === 'independent'
          ? 'intentional copy refusal'
          : 'replica-physical-path-overlap',
      );
    }
    expect(await readFile(marker, 'utf8')).toBe('publisher');
    expect(await readFile(key, 'utf8')).toBe('key');
  },
);

test.each(['store', 'key'])(
  'a staging ancestor alias cannot destroy the retained %s',
  async (target) => {
    const root = await tempRoot('carrier-physical-alias-');
    const physical = path.join(root, 'physical');
    await mkdir(path.join(physical, 'store'), { recursive: true });
    await symlink(physical, path.join(root, 'alias'));
    const paths = {
      originRoot: path.join(physical, 'store'),
      stagingRoot: path.join(root, 'alias', target === 'store' ? 'store' : 'scratch'),
      trustKey:
        target === 'store'
          ? path.join(root, 'key.pem')
          : path.join(physical, 'scratch/key.pem'),
    };
    await mkdir(path.dirname(paths.trustKey), { recursive: true });
    await writeFile(paths.trustKey, 'key');
    await writeFile(path.join(paths.originRoot, 'retained'), 'store');
    const actions: Array<Parameters<typeof replicaStagingCommand>[1]> = [
      'prepare',
      'remove',
    ];
    for (const action of actions) {
      const result = await runProcess(
        ['bash', '-c', replicaStagingCommand(paths, action)],
        root,
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('replica-physical-path-overlap');
      expect(await readFile(path.join(paths.originRoot, 'retained'), 'utf8')).toBe(
        'store',
      );
      expect(await readFile(paths.trustKey, 'utf8')).toBe('key');
    }
  },
);
