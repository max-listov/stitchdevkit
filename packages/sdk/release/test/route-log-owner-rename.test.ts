import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { lstatOrNull } from '../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { type OwnedLogSource, OwnedLogSourceSchema } from '../src/contract/owned-log.ts';
import {
  type DeploymentRouteLoggingPolicy,
  type NodeRouteLoggingOwnership,
  NodeRouteLoggingOwnershipSchema,
} from '../src/contract/route-logging.ts';
import { DeploymentRouteRoleSchema } from '../src/contract/routing.ts';
import { collectLogInventory, nodeOwnedRouteLogs } from '../src/epochs/log-files.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { readNodeIdentity, renameNodeIdentity } from '../src/host-apps/node-identity.ts';
import { initializeOwnedLogGenerations } from '../src/node/logs/log-generation-owner.ts';
import { renameRouteLogOwner } from '../src/node/logs/log-generation-rename.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
  writeOwnedLogState,
} from '../src/node/logs/log-generation-storage.ts';
import { computeProjectRouteLogDigestMappings } from '../src/node/route/logging.ts';
import { renderDeploymentRouteFragment } from '../src/node/route/render.ts';
import {
  inspectDeploymentRouteLogInventory,
  routeLogGenerationConfigDigest,
  routeLogSources,
} from '../src/node/route/route-logging.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

const tempRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '../..');
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

const T0 = '2026-10-01T10:00:00.000Z';
const T1 = '2026-10-01T11:00:00.000Z';
const SCANNER = 'if ($request_uri ~ "^/blocked") { return 444; }';
const SCANNER_SHA = createHash('sha256').update(SCANNER).digest('hex');
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'example',
  deploymentId: 'main',
  environment: 'production',
};
const POLICY: DeploymentRouteLoggingPolicy = {
  owner: 'node-owned',
  ordinary: { errorLevel: 'warn' },
  security: 'node-owned',
};
const ROLE = DeploymentRouteRoleSchema.parse({
  id: 'web',
  targetId: 'web',
  logging: POLICY,
});
const OWNER_UID = process.getuid?.() ?? 0;
const OWNER_GID = process.getgid?.() ?? 0;

function makeOwnership(base: string, nodeId: string): NodeRouteLoggingOwnership {
  return NodeRouteLoggingOwnershipSchema.parse({
    schema: 'node-route-logging-owner/v1',
    nodeId,
    logRoot: path.join(base, 'logs', 'routes'),
    securitySnippetFile: path.join(base, 'nginx', 'scanner.conf'),
    securitySnippetSha256: SCANNER_SHA,
    securityAccessFile: path.join(base, 'logs', 'security.log'),
    accessFormat: 'combined',
    securityFormat: 'combined',
    retentionSeconds: 86_400,
    maxGenerations: 8,
    maxBytes: 1_048_576,
    writerUid: OWNER_UID,
    writerGid: OWNER_GID,
  });
}

function makeEffectiveConfig(ownership: NodeRouteLoggingOwnership): string {
  const rendered = renderDeploymentRouteFragment({
    identity: IDENTITY,
    role: ROLE,
    binding: {
      domains: ['example.invalid'],
      listeners: [{ port: 8080, tls: false }],
      upstreamHost: '127.0.0.1',
      upstreamPort: 9080,
    },
    exposure: 'public',
    bindAddress: '127.0.0.1',
    loggingOwnership: ownership,
  });
  return [
    '# configuration file /etc/nginx/nginx.conf:',
    'http { include /etc/nginx/routes.conf; }',
    '# configuration file /etc/nginx/routes.conf:',
    rendered.contents,
    `# configuration file ${ownership.securitySnippetFile}:`,
    SCANNER,
    '',
  ].join('\n');
}

async function seedLogFixture(base: string, nodeId: string, stateRoot: string) {
  const runtimeRoot = path.join(base, 'runtime');
  await mkdir(path.join(runtimeRoot, 'state'), { recursive: true });
  const ownership = makeOwnership(base, nodeId);
  const effectiveConfig = makeEffectiveConfig(ownership);
  const inventory = inspectDeploymentRouteLogInventory({
    identity: IDENTITY,
    routeId: ROLE.id,
    domains: ['example.invalid'],
    policy: POLICY,
    ownership,
    effectiveConfig,
    capturedAt: T0,
  });
  expect(inventory.status).toBe('verified');
  const sources = routeLogSources({
    identity: IDENTITY,
    routeId: ROLE.id,
    policy: POLICY,
    ownership,
  });
  for (const source of sources) {
    await mkdir(path.dirname(source.file), { recursive: true });
    await writeFile(source.file, 'line-1\n');
    await chmod(source.file, 0o640);
    await initializeOwnedLogGenerations({
      stateRoot,
      source,
      configDigest: routeLogGenerationConfigDigest({ source, inventory, ownership }),
      now: () => new Date(T0),
    });
  }
  const runtimeFile = path.join(runtimeRoot, 'state', 'app.out.log');
  await writeFile(runtimeFile, 'boot\n');
  await chmod(runtimeFile, 0o640);
  const runtimeSource: OwnedLogSource = OwnedLogSourceSchema.parse({
    sourceId: 'runtime-web-out',
    kind: 'runtime-out',
    scope: 'project',
    owner: 'node-owned',
    writerId: `systemd-${nodeId}`,
    file: runtimeFile,
    format: 'plain',
    semanticRevision: 'systemd-runtime-v1',
    resetCapability: 'preserve-inode',
    retentionSeconds: 86_400,
    maxGenerations: 8,
    maxBytes: 1_048_576,
    mode: 0o640,
    uid: OWNER_UID,
    gid: OWNER_GID,
  });
  await initializeOwnedLogGenerations({
    stateRoot,
    source: runtimeSource,
    configDigest: 'a'.repeat(64),
    now: () => new Date(T0),
  });
  const access = sources.find((source) => source.kind === 'access');
  const error = sources.find((source) => source.kind === 'error');
  const security = sources.find((source) => source.kind === 'security');
  if (!access || !error || !security) throw new Error('incomplete seeded sources');
  return {
    runtimeRoot,
    ownership,
    effectiveConfig,
    inventory,
    access,
    error,
    security,
    runtimeSource,
  };
}

function makeSubject(runtimeRoot: string) {
  return {
    identity: IDENTITY,
    runtimeRoot,
    systemdTargets: [],
    routes: [{ id: ROLE.id, domains: ['example.invalid'], logging: POLICY }],
  };
}

describe('renameRouteLogOwner', () => {
  test('migrates project and shared-security ledgers, updates digests, preserves runtime ledgers, and removes ledger-drift', async () => {
    const base = await tempRoot('devkit-route-log-rename-');
    const stateRoot = path.join(base, 'state');
    const seeded = await seedLogFixture(base, 'node-before', stateRoot);
    const ownershipAfter = makeOwnership(base, 'node-after');
    const subject = makeSubject(seeded.runtimeRoot);
    const runtimeStateFile = ownedLogStateFile(stateRoot, seeded.runtimeSource.sourceId);
    const runtimeBytesBefore = await readFile(runtimeStateFile, 'utf8');

    /* Negative control: pointing ownership at node-after without migrating produces ledger-drift and uninitialized security. */
    const afterSources = routeLogSources({
      identity: IDENTITY,
      routeId: ROLE.id,
      policy: POLICY,
      ownership: ownershipAfter,
    });
    const afterSecurity = afterSources.find((source) => source.kind === 'security');
    if (!afterSecurity) throw new Error('missing security source');
    const driftInventory = await collectLogInventory({
      subject,
      routeLogs: [
        ...nodeOwnedRouteLogs({
          subject,
          ownership: ownershipAfter,
          nodeStateRoot: stateRoot,
        }),
        { routeId: ROLE.id, source: afterSecurity, stateRoot },
      ],
      extraLogs: [],
    });
    expect(driftInventory.blocked.map((entry) => entry.reason)).toEqual([
      'ledger-drift',
      'ledger-drift',
    ]);
    expect(driftInventory.unavailable).toContainEqual({
      origin: 'web:security',
      reason: 'route-ledger-uninitialized',
    });

    const configDigests = computeProjectRouteLogDigestMappings({
      deployments: [
        {
          identity: IDENTITY,
          routes: [{ id: ROLE.id, domains: ['example.invalid'], logging: POLICY }],
        },
      ],
      from: 'node-before',
      to: 'node-after',
      ownership: seeded.ownership,
      effectiveConfig: seeded.effectiveConfig,
      capturedAt: T1,
    });
    const outcome = await renameRouteLogOwner({
      stateRoot,
      from: 'node-before',
      to: 'node-after',
      ownership: seeded.ownership,
      configDigests,
      now: () => new Date(T1),
    });
    expect(outcome.status).toBe('migrated');
    expect(outcome.movedSecurity).toBe(true);
    expect(outcome.updatedSources.length).toBe(3);
    expect([...outcome.rewrittenDigests].sort()).toEqual(
      [seeded.access.sourceId, seeded.error.sourceId, 'nginx-security-node-after'].sort(),
    );

    const afterInventory = inspectDeploymentRouteLogInventory({
      identity: IDENTITY,
      routeId: ROLE.id,
      domains: ['example.invalid'],
      policy: POLICY,
      ownership: ownershipAfter,
      effectiveConfig: seeded.effectiveConfig,
      capturedAt: T1,
    });
    expect(afterInventory.status).toBe('verified');
    const accessAfter = await readOwnedLogState(
      ownedLogStateFile(stateRoot, seeded.access.sourceId),
    );
    const errorAfter = await readOwnedLogState(
      ownedLogStateFile(stateRoot, seeded.error.sourceId),
    );
    const securityAfter = await readOwnedLogState(
      ownedLogStateFile(stateRoot, 'nginx-security-node-after'),
    );
    expect(accessAfter?.writerRevision).toBe('nginx-node-after');
    expect(accessAfter?.configDigest).toBe(afterInventory.writerConfigSha256);
    expect(errorAfter?.writerRevision).toBe('nginx-node-after');
    expect(errorAfter?.configDigest).toBe(afterInventory.writerConfigSha256);
    expect(securityAfter?.sourceId).toBe('nginx-security-node-after');
    expect(securityAfter?.writerRevision).toBe('nginx-node-after');
    expect(securityAfter?.configDigest).toBe(
      routeLogGenerationConfigDigest({
        source: afterSecurity,
        inventory: afterInventory,
        ownership: ownershipAfter,
      }),
    );
    expect(
      await lstatOrNull(
        path.dirname(ownedLogStateFile(stateRoot, 'nginx-security-node-before')),
      ),
    ).toBeNull();
    expect(await readFile(runtimeStateFile, 'utf8')).toBe(runtimeBytesBefore);

    const cleanInventory = await collectLogInventory({
      subject,
      routeLogs: [
        ...nodeOwnedRouteLogs({
          subject,
          ownership: ownershipAfter,
          nodeStateRoot: stateRoot,
        }),
        { routeId: ROLE.id, source: afterSecurity, stateRoot },
      ],
      extraLogs: [],
    });
    expect(cleanInventory.blocked).toEqual([]);
    expect(cleanInventory.unavailable).toEqual([]);
    expect(cleanInventory.files.map((entry) => entry.path).sort()).toEqual(
      [seeded.access.file, seeded.error.file, afterSecurity.file].sort(),
    );

    /* Repeating the rename is a no-op. */
    const repeat = await renameRouteLogOwner({
      stateRoot,
      from: 'node-before',
      to: 'node-after',
      ownership: seeded.ownership,
      configDigests,
      now: () => new Date(T1),
    });
    expect(repeat).toEqual({
      status: 'unchanged',
      updatedSources: [],
      movedSecurity: false,
      rewrittenDigests: [],
    });
  });

  test('refuses divergent ledgers before writing and rolls back on mid-batch write failure', async () => {
    const cases: ReadonlyArray<{
      name: string;
      pattern: RegExp;
      now?: string;
      corrupt: (
        stateRoot: string,
        seeded: Awaited<ReturnType<typeof seedLogFixture>>,
      ) => Promise<void>;
    }> = [
      {
        name: 'pending action',
        pattern: /route-log-rename-pending/,
        corrupt: async (stateRoot, seeded) => {
          const file = ownedLogStateFile(stateRoot, seeded.access.sourceId);
          const state = await readOwnedLogState(file);
          if (!state) throw new Error('missing state');
          await writeOwnedLogState(file, {
            ...state,
            pending: {
              action: 'rotate',
              from: seeded.access.file,
              to: `${seeded.access.file}.epoch-0`,
              recordedAt: T0,
            },
          });
        },
      },
      {
        name: 'corrupt JSON',
        pattern: /route-log-rename-ledger-corrupt/,
        corrupt: async (stateRoot, seeded) => {
          await writeFile(ownedLogStateFile(stateRoot, seeded.access.sourceId), '{bad');
        },
      },
      {
        name: 'key mismatch',
        pattern: /route-log-rename-key-mismatch/,
        corrupt: async (stateRoot, seeded) => {
          const file = ownedLogStateFile(stateRoot, seeded.access.sourceId);
          const state = await readOwnedLogState(file);
          if (!state) throw new Error('missing state');
          await writeOwnedLogState(file, { ...state, sourceId: 'nginx-access-other' });
        },
      },
      {
        name: 'security writer mismatch',
        pattern: /route-log-rename-writer-mismatch/,
        corrupt: async (stateRoot) => {
          const file = ownedLogStateFile(stateRoot, 'nginx-security-node-before');
          const state = await readOwnedLogState(file);
          if (!state) throw new Error('missing state');
          await writeOwnedLogState(file, { ...state, writerRevision: 'nginx-other' });
        },
      },
      {
        name: 'unexpected nginx writer',
        pattern: /route-log-rename-unexpected-writer/,
        corrupt: async (stateRoot, seeded) => {
          const file = ownedLogStateFile(stateRoot, seeded.access.sourceId);
          const state = await readOwnedLogState(file);
          if (!state) throw new Error('missing state');
          await writeOwnedLogState(file, { ...state, writerRevision: 'nginx-other' });
        },
      },
      {
        name: 'target security exists',
        pattern: /route-log-rename-target-exists/,
        corrupt: async (stateRoot) => {
          const oldFile = ownedLogStateFile(stateRoot, 'nginx-security-node-before');
          const state = await readOwnedLogState(oldFile);
          if (!state) throw new Error('missing state');
          const newFile = ownedLogStateFile(stateRoot, 'nginx-security-node-after');
          await mkdir(path.dirname(newFile), { recursive: true });
          await writeOwnedLogState(newFile, {
            ...state,
            sourceId: 'nginx-security-node-after',
            writerRevision: 'nginx-node-after',
          });
        },
      },
      {
        name: 'clock backwards',
        pattern: /route-log-rename-clock-backwards/,
        now: '2026-10-01T09:00:00.000Z',
        corrupt: async () => undefined,
      },
      {
        name: 'symlinked destination security directory',
        pattern: /route-log-rename-symlink/,
        corrupt: async (stateRoot) => {
          const decoy = path.join(stateRoot, 'decoy');
          await mkdir(decoy, { recursive: true });
          const targetDir = path.dirname(
            ownedLogStateFile(stateRoot, 'nginx-security-node-after'),
          );
          await symlink(decoy, targetDir);
        },
      },
    ];

    for (const entry of cases) {
      const base = await tempRoot('devkit-route-log-refuse-');
      const stateRoot = path.join(base, 'state');
      const seeded = await seedLogFixture(base, 'node-before', stateRoot);
      await entry.corrupt(stateRoot, seeded);
      const errorFile = ownedLogStateFile(stateRoot, seeded.error.sourceId);
      const errorBefore = await readFile(errorFile, 'utf8');
      await expect(
        renameRouteLogOwner({
          stateRoot,
          from: 'node-before',
          to: 'node-after',
          ownership: seeded.ownership,
          now: () => new Date(entry.now ?? T1),
        }),
        entry.name,
      ).rejects.toThrow(entry.pattern);
      expect(await readFile(errorFile, 'utf8')).toBe(errorBefore);
    }

    /* Mid-batch failure after the first write rolls every mutated ledger back to node-before. */
    const base = await tempRoot('devkit-route-log-rollback-');
    const stateRoot = path.join(base, 'state');
    const seeded = await seedLogFixture(base, 'node-before', stateRoot);
    const accessBefore = await readOwnedLogState(
      ownedLogStateFile(stateRoot, seeded.access.sourceId),
    );
    const errorBefore = await readOwnedLogState(
      ownedLogStateFile(stateRoot, seeded.error.sourceId),
    );
    const securityBefore = await readOwnedLogState(
      ownedLogStateFile(stateRoot, 'nginx-security-node-before'),
    );
    let writes = 0;
    await expect(
      renameRouteLogOwner({
        stateRoot,
        from: 'node-before',
        to: 'node-after',
        ownership: seeded.ownership,
        now: () => new Date(T1),
        writeState: async (file, state) => {
          writes++;
          if (writes === 2) throw new Error('injected-write-failure');
          await writeOwnedLogState(file, state);
        },
      }),
    ).rejects.toThrow('injected-write-failure');
    expect(
      await readOwnedLogState(ownedLogStateFile(stateRoot, seeded.access.sourceId)),
    ).toEqual(accessBefore);
    expect(
      await readOwnedLogState(ownedLogStateFile(stateRoot, seeded.error.sourceId)),
    ).toEqual(errorBefore);
    expect(
      await readOwnedLogState(ownedLogStateFile(stateRoot, 'nginx-security-node-before')),
    ).toEqual(securityBefore);
    expect(
      await lstatOrNull(
        path.join(
          stateRoot,
          'runtime',
          'log-generations',
          sha256Hex('nginx-security-node-after'),
        ),
      ),
    ).toBeNull();
  });

  test('installHostApps carries route logs on fresh rename, catch-up rename, and refuses divergence before renaming identity', async () => {
    const setupInstalled = async () => {
      const targetRoot = await tempRoot('devkit-host-route-rename-');
      const logBase = path.join(targetRoot, 'opt', 'fixture');
      const ownershipBefore = makeOwnership(logBase, 'node-before');
      const first = await installHostApps({
        packageRoot,
        targetRoot,
        buildBinary,
        nodeId: 'node-before',
        routes: {
          exposureAddresses: { localhost: '127.0.0.1' },
          credentialRoots: [],
          logging: ownershipBefore,
        },
        now: () => new Date(T0),
      });
      const seeded = await seedLogFixture(
        logBase,
        'node-before',
        first.profile.stateRoot,
      );
      const profileFile = path.join(targetRoot, 'etc/stitchdevkit/apps-profile.json');
      return { targetRoot, logBase, first, seeded, profileFile };
    };

    /* 1. Fresh rename moves identity, profile.routes.logging.nodeId, and ledgers together. */
    const fresh = await setupInstalled();
    const freshProfile = JSON.parse(await readFile(fresh.profileFile, 'utf8'));
    await writeFile(
      fresh.profileFile,
      `${JSON.stringify({ ...freshProfile, nodeId: 'node-after', renameNodeFrom: 'node-before' }, null, 2)}\n`,
    );
    const freshAfter = await installHostApps({
      packageRoot,
      targetRoot: fresh.targetRoot,
      buildBinary,
      now: () => new Date(T1),
    });
    expect(freshAfter.identity.nodeId).toBe('node-after');
    expect(freshAfter.profile.routes?.logging?.nodeId).toBe('node-after');
    expect(
      (
        await readOwnedLogState(
          ownedLogStateFile(freshAfter.profile.stateRoot, 'nginx-security-node-after'),
        )
      )?.writerRevision,
    ).toBe('nginx-node-after');
    const freshInventory = await collectLogInventory({
      subject: makeSubject(fresh.seeded.runtimeRoot),
      routeLogs: nodeOwnedRouteLogs({
        subject: makeSubject(fresh.seeded.runtimeRoot),
        ownership: makeOwnership(fresh.logBase, 'node-after'),
        nodeStateRoot: freshAfter.profile.stateRoot,
      }),
      extraLogs: [],
    });
    expect(freshInventory.blocked).toEqual([]);

    /* 2. Catch-up rename when node-identity.json already holds node-after with node-before in previousNodeIds. */
    const catchUp = await setupInstalled();
    await renameNodeIdentity({
      stateRoot: catchUp.first.profile.stateRoot,
      from: 'node-before',
      to: 'node-after',
      version: '0.316.0',
      now: () => new Date(T0),
    });
    const catchUpProfile = JSON.parse(await readFile(catchUp.profileFile, 'utf8'));
    await writeFile(
      catchUp.profileFile,
      `${JSON.stringify({ ...catchUpProfile, nodeId: 'node-after', renameNodeFrom: 'node-before' }, null, 2)}\n`,
    );
    const catchUpAfter = await installHostApps({
      packageRoot,
      targetRoot: catchUp.targetRoot,
      buildBinary,
      now: () => new Date(T1),
    });
    expect(catchUpAfter.profile.routes?.logging?.nodeId).toBe('node-after');
    expect(
      (
        await readOwnedLogState(
          ownedLogStateFile(
            catchUpAfter.profile.stateRoot,
            catchUp.seeded.access.sourceId,
          ),
        )
      )?.writerRevision,
    ).toBe('nginx-node-after');

    /* 3. Divergent ledger refuses before renameNodeIdentity mutates node-identity.json. */
    const refused = await setupInstalled();
    const accessFile = ownedLogStateFile(
      refused.first.profile.stateRoot,
      refused.seeded.access.sourceId,
    );
    const accessState = await readOwnedLogState(accessFile);
    if (!accessState) throw new Error('missing access state');
    await writeOwnedLogState(accessFile, {
      ...accessState,
      pending: {
        action: 'rotate',
        from: refused.seeded.access.file,
        to: `${refused.seeded.access.file}.epoch-0`,
        recordedAt: T0,
      },
    });
    const refusedProfile = JSON.parse(await readFile(refused.profileFile, 'utf8'));
    await writeFile(
      refused.profileFile,
      `${JSON.stringify({ ...refusedProfile, nodeId: 'node-after', renameNodeFrom: 'node-before' }, null, 2)}\n`,
    );
    await expect(
      installHostApps({
        packageRoot,
        targetRoot: refused.targetRoot,
        buildBinary,
        now: () => new Date(T1),
      }),
    ).rejects.toThrow(/route-log-rename-pending/);
    const stillBefore = await readNodeIdentity(refused.first.profile.stateRoot);
    expect(stillBefore.status).toBe('installed');
    if (stillBefore.status === 'installed') {
      expect(stillBefore.identity.nodeId).toBe('node-before');
    }

    /* 4. Unrelated lineage (renameNodeFrom absent from previousNodeIds) is refused. */
    const unrelated = await tempRoot('devkit-host-route-lineage-');
    const unrelatedLogs = path.join(unrelated, 'opt', 'fixture');
    await installHostApps({
      packageRoot,
      targetRoot: unrelated,
      buildBinary,
      nodeId: 'node-after',
      routes: {
        exposureAddresses: { localhost: '127.0.0.1' },
        credentialRoots: [],
        logging: makeOwnership(unrelatedLogs, 'node-stranger'),
      },
      now: () => new Date(T0),
    });
    const unrelatedProfileFile = path.join(
      unrelated,
      'etc/stitchdevkit/apps-profile.json',
    );
    const unrelatedProfile = JSON.parse(await readFile(unrelatedProfileFile, 'utf8'));
    await writeFile(
      unrelatedProfileFile,
      `${JSON.stringify({ ...unrelatedProfile, renameNodeFrom: 'node-stranger' }, null, 2)}\n`,
    );
    await expect(
      installHostApps({
        packageRoot,
        targetRoot: unrelated,
        buildBinary,
        now: () => new Date(T1),
      }),
    ).rejects.toThrow(/not in node identity lineage/);
  }, 120_000);
});
