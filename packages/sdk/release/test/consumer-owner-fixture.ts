import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ConsumerUpdateAdmissionResponseSchema,
  ConsumerUpdateApplyOutcomeSchema,
} from 'stitchdevkit';
import { observeProcessInstance } from 'stitchkit/process';
import { ConsumerUpdateIssuerProfileSchema } from '../src/consumer-update/issuer-contract.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-processor.ts';
import { createRuntimeOperationOwner } from '../src/runtime/operation/operation.ts';
import { createRuntimeOwner } from '../src/runtime/owner/owner.ts';
import { createRuntimeCatalog } from '../src/runtime/target/catalog.ts';
import { createRuntimeEventHub } from '../src/runtime/target/events.ts';
import {
  createMemoryRuntimeCatalogStore,
  createMemoryRuntimeOperationStore,
} from './fixtures/memory-stores.ts';

export function consumerOwnerReadHandlers(): ResidentNodeReadHandlers {
  return {
    snapshot: async () => ({}),
    failures: async () => ({}),
    targets: async () => ({}),
    observations: async () => ({}),
    plane: async () => ({}),
    ports: async () => ({}),
    routes: async () => ({}),
    databases: async () => ({}),
    publications: async () => ({}),
    receipt: async () => ({}),
    log: async () => ({}),
  };
}

/** A real composed runtime service whose effect driver is never used by ingress tests. */
export function consumerOwnerRuntimeFixture() {
  const events = createRuntimeEventHub();
  return createRuntimeOwner({
    nodeId: 'fixture-node',
    bootId: 'fixture-boot',
    catalog: createRuntimeCatalog(createMemoryRuntimeCatalogStore()),
    events,
    operations: createRuntimeOperationOwner({
      store: createMemoryRuntimeOperationStore(),
      driver: {
        async observe() {
          throw new Error('fixture runtime effects are not used');
        },
        async start() {
          throw new Error('fixture runtime effects are not used');
        },
        async stop() {
          throw new Error('fixture runtime effects are not used');
        },
      },
      onChange: events.publish,
    }),
    capabilities: [],
  });
}

/** The repository's own gates, by which a first installation of DevKit in `root` is verified. */
export async function declareConsumerGates(root: string): Promise<void> {
  await mkdir(path.join(root, '.devkit'), { recursive: true });
  await writeFile(
    path.join(root, '.devkit/gate.json'),
    JSON.stringify({ schemaVersion: 1, commands: ['bun run check'] }),
  );
}

/** Synthetic transport data exercises routing, never native proof acceptance. */
export async function consumerOwnerAdmissionFixture(root: string) {
  const observed = await observeProcessInstance(process.pid);
  if (observed.state !== 'observed')
    throw new Error('fixture process instance unavailable');
  const capturedAt = new Date().toISOString();
  const digest = 'a'.repeat(64);
  const leaseId = crypto.randomUUID();
  const generation = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const profile = ConsumerUpdateIssuerProfileSchema.parse({
    schema: 'consumer-update-issuer-profile/v1',
    originRoot: path.join(root, 'origin'),
    privateKeyPath: path.join(root, 'private.pem'),
    publicKeyPath: path.join(root, 'public.pem'),
    wireSocketPath: path.join(root, 'wire.sock'),
    wireNodeConfig: '/etc/fixture-wire.json',
    stateRoot: path.join(root, 'issuer'),
    callers: ['peer-one'],
  });
  const response = ConsumerUpdateAdmissionResponseSchema.parse({
    receipt: {
      schema: 'consumer-update-authority/v2',
      consumerRoot: root,
      updaterDigest: digest,
      protocol: 'owner-file/v1',
      issuedAt: capturedAt,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      quiescenceEvidenceRef: 'transport-fixture',
      signature: 'transport-fixture',
    },
    exactProof: {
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
          nodeId: 'peer-one',
          consumerRoot: root,
          rootIdentity: { device: '1', inode: '3' },
          updaterRoot: root,
          updaterPath: path.join(root, 'update.ts'),
          updaterDigest: digest,
          workerExecutable: process.execPath,
          workerExecutableDigest: digest,
          originKeyId: digest,
          suite: {
            version: '1.2.3',
            sourceSha: 'b'.repeat(40),
            suiteDigest: 'c'.repeat(64),
          },
          issuerNode: 'issuer-one',
          controller: { pid: process.pid, instance: observed.instance },
          controllerExecutable: process.execPath,
          controllerExecutableDigest: digest,
          controllerArgv: [
            process.execPath,
            'consumer-update',
            root,
            '--issuer',
            'issuer-one',
          ],
          controllerCwd: root,
          createdAt: capturedAt,
          expiresAt: new Date(Date.now() + 270_000).toISOString(),
        },
      },
    },
  });
  return { profile, response, request: { leaseId, generation, nonce } };
}

export function consumerOwnerOutcomeFixture(mode: 'dry-run' | 'applied' = 'dry-run') {
  return ConsumerUpdateApplyOutcomeSchema.parse({
    schemaVersion: 3,
    mode,
    previous: { versions: [], sourceShas: [] },
    next: { version: '1.2.3', sourceSha: 'b'.repeat(40), suiteDigest: 'c'.repeat(64) },
    changed: {
      packageFiles: [],
      lockfiles: [],
      artifacts: [],
      receipt: '.devkit/dependencies.json',
    },
    verification: {
      invalidated: true,
      reason: 'managed package artifacts and suite identity changed',
      nextCommands: ['bun run verify'],
    },
    historicalReferences: [],
    staleReferences: [],
    digestScan: 'skipped-no-prior-suite',
  });
}
