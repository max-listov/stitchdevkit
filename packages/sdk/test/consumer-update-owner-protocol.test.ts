import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ConsumerUpdateLeaseSchema,
  ConsumerUpdateOwnerProofSchema,
  ownerProofOf,
  ownerProofProtocolOf,
} from '../src/consumer-update/owner-contract.ts';
import {
  assertTargetReadsConsumer,
  type ConsumerUpdateDeclaration,
  ConsumerUpdateDeclarationSchema,
  MINIMUM_CONSUMER_RELEASE,
  type OwnerProtocol,
  ownerProtocolOf,
} from '../src/consumer-update/owner-protocol.ts';
import {
  AuthorPackageSchema,
  packedPackageMetadata,
} from '../src/packed-package-metadata.ts';
import { ReleaseVersionSchema } from '../src/release-version.ts';
import { CURRENT_OWNER_PROTOCOL } from './fixtures/current-owner-protocol.ts';
import { releaseAfterMinimum, releaseBeforeMinimum } from './fixtures/suite-fixture.ts';

test.each(['0.100.0', '0.223.0', '0.227.0', '0.234.0', '0.238.4'])(
  'release %s, from before the declaration, has no owner worker this controller can start',
  (version) => {
    expect(ownerProtocolOf({ version })).toBeNull();
    expect(ownerProtocolOf({ version, archive: { declaration: undefined } })).toBeNull();
  },
);

test('a release from 0.239.0 on is judged by what its archive declares, and by nothing until it is read', () => {
  expect(ownerProtocolOf({ version: '0.239.0' })).toBe('declared-in-archive');
  expect(ownerProtocolOf({ version: MINIMUM_CONSUMER_RELEASE })).toBe(
    'declared-in-archive',
  );
  expect(
    ownerProtocolOf({ version: '0.239.0', archive: { declaration: undefined } }),
  ).toBeNull();
  const declaration: ConsumerUpdateDeclaration = {
    ownerProtocol: 'v2',
    readsConsumersFrom: MINIMUM_CONSUMER_RELEASE,
  };
  expect(ownerProtocolOf({ version: '0.239.0', archive: { declaration } })).toEqual(
    declaration,
  );
});

test.each([
  { ownerProtocol: 'v9', readsConsumersFrom: MINIMUM_CONSUMER_RELEASE },
  { ownerProtocol: 'v1', readsConsumersFrom: MINIMUM_CONSUMER_RELEASE },
  { ownerProtocol: 'v2' },
  { ownerProtocol: 'v2', readsConsumersFrom: MINIMUM_CONSUMER_RELEASE, extra: true },
  { ownerProtocol: 'v2', readsConsumersFrom: 'latest' },
  'v2',
  null,
])('a declaration this controller cannot read is no protocol: %j', (declaration) => {
  expect(ownerProtocolOf({ version: '0.239.0', archive: { declaration } })).toBeNull();
});

test.each(['0.0.0', '1.2.3', '0.299.0'])(
  'valid release version %s passes ReleaseVersionSchema and ConsumerUpdateDeclarationSchema',
  (version) => {
    expect(ReleaseVersionSchema.safeParse(version).success).toBe(true);
    const declaration = { ownerProtocol: 'v2', readsConsumersFrom: version };
    const parsed = ConsumerUpdateDeclarationSchema.safeParse(declaration);
    expect(parsed.success).toBe(true);
    expect(ownerProtocolOf({ version: '0.299.0', archive: { declaration } })).toEqual({
      ownerProtocol: 'v2',
      readsConsumersFrom: version,
    });
  },
);

test.each([
  '01.2.3',
  '1.02.3',
  '1.2.03',
  '00.0.0',
  '1.2.3-rc.1',
  '1.2.3+build.1',
  '1.2.3-alpha.1+001',
])(
  'non-canonical release version %s fails ConsumerUpdateDeclarationSchema at readsConsumersFrom before compatibility comparison',
  (version) => {
    expect(ReleaseVersionSchema.safeParse(version).success).toBe(false);
    const declaration = { ownerProtocol: 'v2', readsConsumersFrom: version };
    const parsed = ConsumerUpdateDeclarationSchema.safeParse(declaration);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path)).toContainEqual([
        'readsConsumersFrom',
      ]);
    }
    expect(ownerProtocolOf({ version: '0.299.0', archive: { declaration } })).toBeNull();
  },
);

test('a declaration is the answer for the release that makes it, whatever its version says', () => {
  const declaration: ConsumerUpdateDeclaration = {
    ownerProtocol: 'v2',
    readsConsumersFrom: '0.240.0',
  };
  expect(ownerProtocolOf({ version: '0.236.0', archive: { declaration } })).toEqual(
    declaration,
  );
});

test('the release in this source declares the protocol and floor the source states', async () => {
  const manifest = z
    .object({ consumerUpdate: z.unknown() })
    .parse(
      JSON.parse(await readFile(path.join(import.meta.dir, '../package.json'), 'utf8')),
    );
  expect(manifest.consumerUpdate).toEqual({
    ownerProtocol: CURRENT_OWNER_PROTOCOL,
    readsConsumersFrom: MINIMUM_CONSUMER_RELEASE,
  });
});

test('the packer carries the declaration into the manifest of the archive unchanged', async () => {
  const author = AuthorPackageSchema.parse(
    JSON.parse(await readFile(path.join(import.meta.dir, '../package.json'), 'utf8')),
  );
  expect(packedPackageMetadata(author)).toMatchObject({
    consumerUpdate: { ownerProtocol: 'v2', readsConsumersFrom: MINIMUM_CONSUMER_RELEASE },
  });
});

test('a target reads a consumer at or after its floor and names the way up for one before it', () => {
  const contract: ConsumerUpdateDeclaration = {
    ownerProtocol: 'v2',
    readsConsumersFrom: MINIMUM_CONSUMER_RELEASE,
  };
  expect(() =>
    assertTargetReadsConsumer(contract, MINIMUM_CONSUMER_RELEASE),
  ).not.toThrow();
  expect(() => assertTargetReadsConsumer(contract, releaseAfterMinimum(1))).not.toThrow();
  expect(() => assertTargetReadsConsumer(contract, null)).not.toThrow();
  expect(() => assertTargetReadsConsumer(contract, releaseBeforeMinimum())).toThrow(
    `devkit consumer-update . --version ${MINIMUM_CONSUMER_RELEASE}`,
  );
});

const instance: { platform: 'linux'; bootId: string; namespace: string } = {
  platform: 'linux',
  bootId: 'boot',
  namespace: 'ns',
};
const lease = ConsumerUpdateLeaseSchema.parse({
  schema: 'consumer-update-owner-lease/v1',
  leaseId: crypto.randomUUID(),
  generation: crypto.randomUUID(),
  nonce: crypto.randomUUID(),
  launch: {
    schema: 'consumer-update-launch/v1',
    launchId: crypto.randomUUID(),
    nodeId: 'node',
    consumerRoot: '/consumer',
    rootIdentity: { device: '1', inode: '2' },
    updaterRoot: '/updater',
    updaterPath: '/updater/update.js',
    updaterDigest: 'a'.repeat(64),
    workerExecutable: '/bun',
    workerExecutableDigest: 'b'.repeat(64),
    originKeyId: 'c'.repeat(64),
    suite: {
      version: MINIMUM_CONSUMER_RELEASE,
      sourceSha: 'd'.repeat(40),
      suiteDigest: 'e'.repeat(64),
    },
    issuerNode: 'issuer',
    controller: { pid: 1, instance: { ...instance, startId: '1' } },
    controllerExecutable: '/devkit',
    controllerExecutableDigest: 'f'.repeat(64),
    controllerArgv: ['/devkit', 'consumer-update'],
    controllerCwd: '/consumer',
    createdAt: '2026-10-19T00:00:00Z',
    expiresAt: '2026-10-19T00:04:00Z',
  },
  worker: { pid: 2, instance: { ...instance, startId: '2' } },
  lockIdentity: { device: '1', inode: '3' },
  phase: 'awaiting-admission',
  createdAt: '2026-10-19T00:00:00Z',
  updatedAt: '2026-10-19T00:00:00Z',
});
const measurement = {
  lease,
  capturedAt: '2026-10-19T00:00:01Z',
  supportedMutatorRevision: 'a'.repeat(64),
};

test('a proof is written in the form its protocol names, and read back as that protocol', () => {
  const protocols: OwnerProtocol[] = ['v2'];
  for (const protocol of protocols) {
    const proof = ownerProofOf(protocol, measurement);
    expect(ownerProofProtocolOf(proof)).toBe(protocol);
    expect(ConsumerUpdateOwnerProofSchema.parse(proof)).toEqual(proof);
  }
  expect(ownerProofOf('v2', measurement).schema).toBe('consumer-update-owner-proof/v2');
});

test('no other form is read as a proof: a field the protocol does not have, or a schema it does not name, is no proof', () => {
  const v2 = ownerProofOf('v2', measurement);
  expect(
    ConsumerUpdateOwnerProofSchema.safeParse({ ...v2, legacyInvocationIds: [] }).success,
  ).toBe(false);
  for (const schema of [
    'consumer-update-owner-proof/v1',
    'consumer-update-owner-proof/v3',
  ])
    expect(ConsumerUpdateOwnerProofSchema.safeParse({ ...v2, schema }).success).toBe(
      false,
    );
});
