import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { WireClient } from '@stitchwire/client';
import {
  type ConsumerUpdateOwnerProof,
  generateReleaseOriginIdentity,
} from 'stitchdevkit';
import { observeProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ConsumerUpdateOwnerProofSchema } from '../../src/consumer-update/owner-contract.ts';
import type { ConsumerUpdateIssuerInput } from '../src/consumer-update/issuer.ts';
import type { ConsumerUpdateIssuerProfile } from '../src/consumer-update/issuer-contract.ts';
import type { NodeZone } from '../src/node/zone.ts';

const tempRoot = temporaryRoots();

export async function consumerUpdateIssuerFixture() {
  const root = await tempRoot('consumer-issuer-test-');
  const profile: ConsumerUpdateIssuerProfile = {
    schema: 'consumer-update-issuer-profile/v1',
    originRoot: path.join(root, 'origin'),
    privateKeyPath: path.join(root, 'private.pem'),
    publicKeyPath: path.join(root, 'public.pem'),
    wireSocketPath: path.join(root, 'wire.sock'),
    wireNodeConfig: path.join(root, 'wire.json'),
    stateRoot: path.join(root, 'issuer'),
    callers: ['fixture-peer'],
  };
  const keys = await generateReleaseOriginIdentity({
    privateKeyPath: profile.privateKeyPath,
    publicKeyPath: profile.publicKeyPath,
  });
  const observed = await observeProcessInstance(process.pid);
  if (observed.state !== 'observed')
    throw new Error('fixture native process instance unavailable');
  const leaseId = randomUUID();
  const generation = randomUUID();
  const nonce = randomUUID();
  const capturedAt = new Date().toISOString();
  const digest = 'a'.repeat(64);
  const proof = ConsumerUpdateOwnerProofSchema.parse({
    schema: 'consumer-update-owner-proof/v1',
    capturedAt,
    supportedMutatorRevision: digest,
    lease: {
      schema: 'consumer-update-owner-lease/v1',
      leaseId,
      generation,
      nonce,
      phase: 'awaiting-admission',
      worker: { pid: process.pid, instance: observed.instance },
      lockIdentity: { device: '1', inode: '2' },
      createdAt: capturedAt,
      updatedAt: capturedAt,
      launch: {
        schema: 'consumer-update-launch/v1',
        launchId: leaseId,
        nodeId: 'fixture-peer',
        consumerRoot: path.join(root, 'consumer'),
        rootIdentity: { device: '1', inode: '3' },
        updaterRoot: path.join(root, 'updater'),
        updaterPath: path.join(root, 'updater/bin.js'),
        updaterDigest: digest,
        workerExecutable: process.execPath,
        workerExecutableDigest: digest,
        originKeyId: keys.keyId,
        suite: {
          version: '0.196.0',
          sourceSha: 'b'.repeat(40),
          suiteDigest: 'c'.repeat(64),
        },
        issuerNode: 'issuer',
        controller: { pid: process.pid, instance: observed.instance },
        controllerExecutable: process.execPath,
        controllerExecutableDigest: digest,
        controllerArgv: [process.execPath, 'consumer-update'],
        controllerCwd: root,
        createdAt: capturedAt,
        expiresAt: new Date(Date.parse(capturedAt) + 270_000).toISOString(),
      },
    },
  });
  const request = { leaseId, generation, nonce };
  const status = (ownerProof: ConsumerUpdateOwnerProof) => ({
    installedVersion: '0.196.0',
    selfVerification: 'verified',
    proof: {
      version: '0.196.0',
      planeVersion: '0.196.0',
      resident: 'ready',
      inventory: { outcome: 'ok', errors: 0 },
    },
    consumerUpdates: {
      schema: 'consumer-update-owner-status/v1',
      capturedAt: new Date().toISOString(),
      proofs: [ownerProof],
      refusals: [],
    },
  });
  const calls: Parameters<WireClient['call']>[0][] = [];
  let current = proof;
  let readNumber = 0;
  let read: ((number: number) => unknown) | undefined;
  let nodeId = 'fixture-issuer';
  let identityReads = 0;
  let localReads = 0;
  const readStatus = async () => (read ? await read(++readNumber) : status(current));
  const client: NonNullable<ConsumerUpdateIssuerInput['client']> = {
    async status() {
      identityReads++;
      return { nodeId };
    },
    async call(input) {
      calls.push(input);
      return {
        v: 7,
        id: randomUUID(),
        ts: new Date().toISOString(),
        from: 'fixture-peer',
        code: 0,
        stdout: JSON.stringify(await readStatus()),
        stderr: '',
        failure: 'none',
        refusal: 'none',
        transportCause: null,
        retryAfterMs: null,
        detail: '',
        truncated: false,
      };
    },
  };
  let verifiedTargets = 0;
  const input = {
    caller: 'fixture-peer',
    request,
    profile,
    client,
    readLocalStatus: async () => {
      localReads++;
      return readStatus();
    },
    verifyTarget: async () => {
      verifiedTargets++;
    },
    /* The issuer stands on an inner node; a test of an outer one replaces this. */
    readZone: async (): Promise<{ zone: NodeZone; file: string }> => ({
      zone: 'inner',
      file: '/fixture/etc/stitch/zone',
    }),
  };
  return {
    input,
    calls,
    proof,
    status,
    targets: () => verifiedTargets,
    identityReads: () => identityReads,
    localReads: () => localReads,
    setIdentity(value: string) {
      nodeId = value;
    },
    setProof(value: ConsumerUpdateOwnerProof) {
      current = value;
    },
    setRead(value: (number: number) => unknown) {
      read = value;
    },
  };
}
