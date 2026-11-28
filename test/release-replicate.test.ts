import { expect, test } from 'bun:test';
import type { NodeOwnerSourceApproval } from '../packages/sdk/release/src/node/update/owner-source-identity.ts';
import {
  DeclarationSchema,
  options,
  type ReplicaCarrier,
  ReplicaSchema,
  type ReplicationDependencies,
  replicationExitCode,
  runReplication,
  surfaceUpdateFailure,
} from '../scripts/release-replicate.ts';
import { until } from './fixtures/until.ts';

const REPLICA = {
  label: 'a node',
  host: 'somewhere',
  originRoot: '/srv/store',
  stagingRoot: '/var/tmp/store-staging',
  trustKey: '/etc/keys/origin.pem',
};
const declaration = DeclarationSchema.parse({
  schema: 'release-origin-replicas/v1',
  originRoot: '/srv/source',
  trustKey: '/etc/keys/source.pem',
  replicas: [REPLICA],
});
const approval: NodeOwnerSourceApproval = {
  schema: 'node-owner-source-approval/v1',
  version: '0.224.0',
  sourceSha: 'a'.repeat(40),
  installerSha256: 'b'.repeat(64),
  suiteDigest: 'c'.repeat(64),
  releaseDigest: 'd'.repeat(64),
  sourceArchiveSha256: 'e'.repeat(64),
  channelStatementDigest: 'f'.repeat(64),
  keyId: '0'.repeat(64),
};
const ARGS = [
  '--owner-installer',
  '/tmp/approved.tgz',
  '--owner-approval',
  '/tmp/frozen-owner.json',
];
const isEntry = (command: string[]) =>
  command.at(-1)?.includes('node/update/owner-source-update-cli.js') === true;
const isPublisher = (command: string[]) => command[0] === 'bash' && isEntry(command);
function updateReceipt(status = 'updated') {
  return {
    schema: 'node-surface-update/v1',
    status,
    installedVersion: '0.224.0',
    availableVersion: '0.224.0',
    resolvesFrom: 'signed-origin',
    detail: 'fixture',
    checkedAt: '2026-10-11T00:00:00Z',
    hold: null,
  };
}
function ownerReceipt(command: string[], status = 'updated', skip = false) {
  return JSON.stringify({
    schema: 'node-owner-source-update/v1',
    replication: command[0] === 'bash' ? null : { status: 'replicated' },
    surface: skip ? null : updateReceipt(status),
  });
}
function dependencies(
  carry: ReplicaCarrier,
  replicas = declaration.replicas,
): ReplicationDependencies {
  return {
    readDeclaration: async () => ({ ...declaration, replicas }),
    readApproval: async () => approval,
    verifyInstaller: async () => undefined,
    ownerFrozen: async () => ({
      approval: '/var/lib/owner/0.224.0/owner-approval.json',
      installer: '/var/lib/owner/0.224.0/owner-installer.tgz',
    }),
    carry,
  };
}
function recorder(status = 'updated', skip = false) {
  const seen: string[][] = [];
  const carry: ReplicaCarrier = async (command) => {
    seen.push(command);
    return {
      ok: true,
      stdout: isEntry(command) ? ownerReceipt(command, status, skip) : '',
      stderr: '',
    };
  };
  return { seen, carry };
}

test('declaration separates target-held key, carrier staging and immutable store', () => {
  expect(declaration.replicas[0]).toEqual(REPLICA);
  for (const stagingRoot of ['/srv/store', '/srv', '/srv/store/staging', '/var/tmp/a b'])
    expect(
      DeclarationSchema.safeParse({
        ...declaration,
        replicas: [{ ...REPLICA, stagingRoot }],
      }).success,
    ).toBe(false);
  expect(
    DeclarationSchema.safeParse({ ...declaration, originRoot: 'relative' }).success,
  ).toBe(false);
  expect(
    DeclarationSchema.safeParse({ ...declaration, version: '0.224.0' }).success,
  ).toBe(false);
  expect(
    DeclarationSchema.safeParse({ ...declaration, originRoot: '/srv/$(touch bad)' })
      .success,
  ).toBe(false);
});
test.each([
  { trustKey: REPLICA.stagingRoot },
  { trustKey: `${REPLICA.stagingRoot}/public.pem` },
  { trustKey: `${REPLICA.originRoot}/public.pem` },
  { stagingRoot: '/srv/alias/../store' },
  { originRoot: '/srv/./store' },
  { trustKey: '/etc/alias/../keys/origin.pem' },
])('unsafe runtime paths refuse before any transport operation: %p', async (paths) => {
  const bad = { ...REPLICA, ...paths };
  expect(ReplicaSchema.safeParse(bad).success).toBe(false);
  const { seen, carry } = recorder();
  await expect(runReplication(ARGS, dependencies(carry, [bad]))).rejects.toThrow();
  expect(seen).toEqual([]);
});
test('owner approval and installer are explicit independent inputs; key replacement is no option', () => {
  expect(() => options([])).toThrow('independently frozen');
  expect(options(ARGS).declaration).toBe('/etc/stitchdevkit/replicas.json');
  expect(options([...ARGS, '--declaration', '/tmp/replicas.json']).declaration).toBe(
    '/tmp/replicas.json',
  );
  expect(options(ARGS).skipUpdate).toBe(false);
  expect(options([...ARGS, '--no-update']).skipUpdate).toBe(true);
  expect(() => options([...ARGS, '--install-trust-key'])).toThrow('Unknown option');
  expect(() => options([...ARGS, '--yolo'])).toThrow('Unknown option');
  /* The release reads what its owner froze, and never both that and a named pair. */
  expect(options(['--owner-frozen']).ownerFrozen).toBe(true);
  expect(() => options(['--owner-frozen', ...ARGS])).toThrow('independently frozen');
});

test('--owner-frozen reads the approval and installer the release owner froze', async () => {
  const read: string[] = [];
  const verified: string[] = [];
  const { carry } = recorder();
  await runReplication(['--owner-frozen'], {
    ...dependencies(carry),
    readApproval: async (file) => {
      read.push(file);
      return approval;
    },
    verifyInstaller: async (input) => {
      verified.push(input.installer);
    },
  });
  expect(read).toEqual(['/var/lib/owner/0.224.0/owner-approval.json']);
  expect(verified).toEqual(['/var/lib/owner/0.224.0/owner-installer.tgz']);
});
test.each([
  'updated',
  'current',
  'failed',
  'unavailable',
  'held',
  'unbound',
  'available',
  'origin-behind',
])('exit-zero surface is judged by its %s receipt', async (status) => {
  const { carry } = recorder(status);
  const { results } = await runReplication(ARGS, dependencies(carry));
  const accepted = status === 'updated' || status === 'current';
  expect(results[0]?.status).toBe(accepted ? 'replicated' : 'adopted-not-updated');
  expect(replicationExitCode(results)).toBe(accepted ? 0 : 1);
});
test('partial or malformed receipts cannot prove either adoption or convergence', async () => {
  for (const stdout of ['', 'not json', '{}', '{"status":"updated"}']) {
    expect(surfaceUpdateFailure({ ok: true, stdout, stderr: '' })).not.toBeNull();
    const carry: ReplicaCarrier = async () => ({ ok: true, stdout, stderr: '' });
    const failed = (await runReplication(ARGS, dependencies(carry))).results[0];
    expect(failed?.status).toBe('failed');
    // The reason the answer was refused travels with the failure, not only that it was.
    expect(failed?.detail).toContain('owner installer answered no valid receipt: ');
    expect(failed?.detail.length).toBeGreaterThan(
      'owner installer answered no valid receipt: '.length,
    );
  }
  const unreadable: ReplicaCarrier = async () => ({
    ok: true,
    stdout: 'not json',
    stderr: '',
  });
  expect(
    (await runReplication(ARGS, dependencies(unreadable))).results[0]?.detail,
  ).toContain('JSON');
  expect(
    surfaceUpdateFailure({
      ok: false,
      stdout: JSON.stringify(updateReceipt()),
      stderr: 'refused',
    }),
  ).toBe('refused');
});
test('transport invokes the approved source entry; old installed readers and key copy never run', async () => {
  const { seen, carry } = recorder();
  const { results } = await runReplication(ARGS, dependencies(carry));
  expect(results.map((result) => result.status)).toEqual(['replicated', 'local']);
  const storeCopy = seen.find(
    (command) => command[0] === 'rsync' && command.includes('/srv/source/'),
  );
  /*
   * Objects are named by their digest: a name and size the store holds are linked whatever their
   * time, which the store set when it copied them. Compared by time, every release carried all.
   */
  const objectCopy = seen.find(
    (command) => command[0] === 'rsync' && command.includes('/srv/source/objects/'),
  );
  expect(objectCopy).toEqual([
    'rsync',
    '-rlpgoD',
    '--size-only',
    '--link-dest=/srv/store/objects',
    '/srv/source/objects/',
    'somewhere:/var/tmp/store-staging/objects/',
  ]);
  expect(seen.indexOf(objectCopy ?? [])).toBeLessThan(seen.indexOf(storeCopy ?? []));
  expect(storeCopy).toContain('/objects/');
  expect(storeCopy).toContain('--link-dest=/srv/store');
  expect(storeCopy).toContain('somewhere:/var/tmp/store-staging/');
  expect(storeCopy).toContain('replica.json');
  expect(storeCopy).toContain('/locks/');
  expect(storeCopy).not.toContain('--delete');
  expect(seen.some((command) => command[0] === 'scp')).toBe(false);
  expect(
    seen.some(
      (command) =>
        command.at(-1) === 'node-surface-update' ||
        command.at(-1)?.includes('node-origin-replica'),
    ),
  ).toBe(false);
  const entry = seen.find((command) => command[0] === 'ssh' && isEntry(command));
  expect(entry?.at(-1)).toContain('owner-source-installer-digest-mismatch');
  expect(entry?.at(-1)).toContain('owner-source-trust-key-mismatch');
  expect(entry?.at(-1)).toContain('/etc/keys/origin.pem');
  expect(seen.at(-1)?.at(-1)).toContain('"remove"');
  expect(seen.at(-1)?.at(-1)).toContain('/srv/source');
});
test('failed copy is cleaned and prevents owner entry execution', async () => {
  const seen: string[][] = [];
  const carry: ReplicaCarrier = async (command) => {
    seen.push(command);
    return {
      ok: command[0] !== 'rsync',
      stdout: '',
      stderr: command[0] === 'rsync' ? 'connection refused' : '',
    };
  };
  const { results } = await runReplication([...ARGS, '--no-update'], dependencies(carry));
  expect(results[0]?.status).toBe('failed');
  expect(results[0]?.detail).toContain('could not be carried');
  expect(seen.some(isEntry)).toBe(false);
  expect(seen.at(-1)?.at(-1)).toContain('"remove"');
});
test('preflight refusal precedes every carrier call', async () => {
  const { seen, carry } = recorder();
  const deps = {
    ...dependencies(carry),
    verifyInstaller: async () => {
      throw new Error('owner-source-installer-digest-mismatch');
    },
  };
  await expect(runReplication(ARGS, deps)).rejects.toThrow('digest-mismatch');
  expect(seen).toEqual([]);
});
test('--no-update adopts stores without invoking any surface and has no publisher install', async () => {
  const { seen, carry } = recorder('updated', true);
  const { results } = await runReplication([...ARGS, '--no-update'], dependencies(carry));
  expect(results.map((result) => result.label)).toEqual(['a node']);
  expect(seen.some(isPublisher)).toBe(false);
  expect(seen.find(isEntry)?.at(-1)).toContain('--no-update');
  expect(results[0]?.update).toBeUndefined();
});
test('the replication stage includes declared pull nodes and preserves offline as deferred', async () => {
  const { carry } = recorder();
  const pullReplicas = {
    socketPath: '/run/wire.sock',
    timeoutMs: 50_000,
    nodes: ['laptop'],
  };
  const seen: unknown[] = [];
  const deps: ReplicationDependencies = {
    ...dependencies(carry),
    readDeclaration: async () => ({ ...declaration, pullReplicas }),
    pull: async (input) => {
      seen.push(input);
      return [
        {
          label: 'laptop',
          status: 'deferred',
          detail: 'target offline; scheduled catch-up',
        },
      ];
    },
  };
  const { results } = await runReplication(ARGS, deps);
  expect(seen).toEqual([{ declaration: pullReplicas, approval }]);
  expect(results.map(({ label }) => label)).toEqual(['a node', 'publisher', 'laptop']);
  expect(results.at(-1)?.status).toBe('deferred');
  expect(replicationExitCode(results)).toBe(0);
  expect(
    replicationExitCode([
      ...results,
      { label: 'bad', status: 'failed', detail: 'refused' },
    ]),
  ).toBe(1);
  seen.length = 0;
  await runReplication([...ARGS, '--no-update'], {
    ...deps,
    ...{ carry: recorder('updated', true).carry },
  });
  expect(seen).toEqual([]);
});
test('pull replicas are asked only after the publisher update that restarts the local agent', async () => {
  const order: string[] = [];
  const { carry: recorded } = recorder();
  const carry: ReplicaCarrier = async (command) => {
    if (isPublisher(command)) {
      order.push('publisher-start');
      await Bun.sleep(20); // sleeps: holds the publisher update open so a concurrent pull would show.
      order.push('publisher-end');
    }
    return recorded(command);
  };
  await runReplication(ARGS, {
    ...dependencies(carry),
    readDeclaration: async () => ({
      ...declaration,
      pullReplicas: {
        socketPath: '/run/wire.sock',
        timeoutMs: 50_000,
        nodes: ['laptop'],
      },
    }),
    pull: async () => {
      order.push('pull');
      return [{ label: 'laptop', status: 'current', detail: 'current' }];
    },
  });
  expect(order).toEqual(['publisher-start', 'publisher-end', 'pull']);
});
test('publisher and replicas run concurrently; all finish even when one replica throws', async () => {
  let publisherStarted = false;
  const seenPublisher: boolean[] = [];
  const finished: string[] = [];
  const carry: ReplicaCarrier = async (command) => {
    if (isPublisher(command)) {
      publisherStarted = true;
      await until(
        () => seenPublisher.length === 2,
        5_000,
        'both replica carriers started before the publisher completed',
      );
      finished.push('publisher');
    }
    if (command[0] === 'rsync' && command.at(-1)?.endsWith('/store-staging/')) {
      await until(
        () => publisherStarted,
        5_000,
        'publisher began while the replica carrier was in progress',
      );
      seenPublisher.push(publisherStarted);
      if (command.at(-1)?.startsWith('somewhere:'))
        throw new Error('replica carrier failed');
      finished.push('second replica');
    }
    return {
      ok: true,
      stdout: isEntry(command) ? ownerReceipt(command) : '',
      stderr: '',
    };
  };
  await expect(
    runReplication(
      ARGS,
      dependencies(carry, [REPLICA, { ...REPLICA, label: 'second', host: 'elsewhere' }]),
    ),
  ).rejects.toThrow('replica carrier failed');
  expect(seenPublisher).toEqual([true, true]);
  expect(finished.sort()).toEqual(['publisher', 'second replica']);
});
