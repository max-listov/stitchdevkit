import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  callResidentNodeRead,
  residentNodeReadRequest,
} from '../src/node/resident/node-read-client.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import {
  createFileRuntimeOperationStore,
  quarantineLegacyPm2RuntimeOperations,
  RuntimeOperationSchema,
} from '../src/runtime/operation/operation-store.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

const tempRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '../..');
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

const STAMP = '2026-12-01T10:00:00.000Z';

function legacyPm2Target(pmId = 0) {
  return {
    kind: 'pm2',
    managerScope: '/Users/example-user/.pm2',
    osUid: 501,
    pmId,
  };
}

function validProcessTarget() {
  return {
    kind: 'process',
    checkoutRoot: '/srv/example-app',
    executable: '/usr/local/bin/bun',
    args: ['run', 'start'],
  };
}

function buildOperationRecord(input: {
  operationId?: string;
  requestId?: string;
  definitionId?: string;
  status:
    | 'accepted'
    | 'running'
    | 'succeeded'
    | 'partial'
    | 'failed'
    | 'cancelled'
    | 'unknown';
  targets: Record<string, unknown>[];
  omitDefinition?: boolean;
  extraTopLevel?: Record<string, unknown>;
}) {
  const operationId = input.operationId ?? randomUUID();
  const requestId = input.requestId ?? randomUUID();
  const definitionId = input.definitionId ?? 'example-stack';
  const actions = input.targets.map((target, index) => ({
    id: index === 0 ? 'api' : `worker-${index}`,
    target,
    role: index === 0 ? 'primary' : 'additional',
    ownership: 'owned',
    desired: 'running',
    readiness: { kind: 'none' },
    port: { kind: 'none' },
    envAllowlist: [],
    secretRefs: [],
    environmentBindings: [],
    endpoints: [],
  }));
  return {
    schema: 'runtime-operation/v1',
    operationId,
    requestId,
    requestDigest: 'a'.repeat(64),
    planDigest: 'b'.repeat(64),
    definitionId,
    definitionRevision: 1,
    ...(input.omitDefinition
      ? {}
      : {
          definition: {
            schema: 'runtime-definition/v1',
            id: definitionId,
            revision: 1,
            label: 'Example Stack',
            actions,
            edges: [],
            remoteDependencies: [],
            maxParallel: 4,
          },
        }),
    run: {
      schema: 'runtime-run/v1',
      runId: randomUUID(),
      definitionId,
      definitionRevision: 1,
      planDigest: 'b'.repeat(64),
      resources: actions.map((action) => ({
        schema: 'runtime-resource/v1',
        definitionId,
        actionId: action.id,
        definitionRevision: 1,
        target: action.target,
        desired: 'running',
        port: { kind: 'none' },
        endpoints: [],
        environmentBindings: [],
        project: null,
      })),
      createdAt: STAMP,
    },
    status: input.status,
    sequence: 2,
    phases: actions.map((action) => ({
      actionId: action.id,
      phase: input.status === 'failed' ? 'failed' : 'ready',
      acquired: input.status !== 'failed',
      identity: null,
      reason: null,
      updatedAt: STAMP,
    })),
    cancelRequested: false,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...input.extraTopLevel,
  };
}

async function writeOperationFile(
  stateRoot: string,
  record: { operationId: string; requestId: string },
): Promise<{ file: string; requestFile: string }> {
  const operationsRoot = path.join(stateRoot, 'runtime-owner', 'operations');
  const requestsRoot = path.join(operationsRoot, 'requests');
  await mkdir(requestsRoot, { recursive: true });
  const file = path.join(operationsRoot, `${record.operationId}.json`);
  const requestFile = path.join(requestsRoot, `${record.requestId}.txt`);
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
  await writeFile(requestFile, `${record.operationId}\n`);
  return { file, requestFile };
}

describe('runtime operation store and apps-install handling of historical kind=pm2 operations', () => {
  test('apps-install archives settled kind=pm2 operations, preserves current ones, and restores them on rollback', async () => {
    const targetRoot = await tempRoot.shortRoot('qa');
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
    const settledOk = buildOperationRecord({
      status: 'succeeded',
      definitionId: 'legacy-smoke',
      targets: [legacyPm2Target(0)],
    });
    const settledMixed = buildOperationRecord({
      status: 'failed',
      definitionId: 'legacy-mixed',
      targets: [legacyPm2Target(1), validProcessTarget()],
    });
    const currentOp = buildOperationRecord({
      status: 'succeeded',
      definitionId: 'current-service',
      targets: [validProcessTarget()],
    });
    const okFiles = await writeOperationFile(paths.stateRoot, settledOk);
    const mixedFiles = await writeOperationFile(paths.stateRoot, settledMixed);
    const currentFiles = await writeOperationFile(paths.stateRoot, currentOp);

    /* Induce candidate proof failure first to prove rollback restores archived files. */
    let proofAttempted = false;
    await expect(
      installHostApps({
        packageRoot,
        targetRoot,
        platform: 'linux',
        nodeId: 'archive-test-node',
        buildBinary,
        verifyCandidate: async () => {
          proofAttempted = true;
          throw new Error('induced-rollback');
        },
      }),
    ).rejects.toThrow(/candidate|induced-rollback/);
    expect(proofAttempted).toBe(true);
    expect(await Bun.file(okFiles.file).exists()).toBe(true);
    expect(await Bun.file(okFiles.requestFile).exists()).toBe(true);
    expect(await Bun.file(mixedFiles.file).exists()).toBe(true);
    expect(await Bun.file(mixedFiles.requestFile).exists()).toBe(true);

    /* Successful install archives settled legacy PM2 records and leaves current ones intact. */
    await installHostApps({
      packageRoot,
      targetRoot,
      platform: 'linux',
      nodeId: 'archive-test-node',
      buildBinary,
    });
    const archiveRoot = path.join(
      paths.stateRoot,
      'runtime-owner',
      'legacy-pm2-operations',
    );
    for (const archived of [okFiles, mixedFiles]) {
      expect(await Bun.file(archived.file).exists()).toBe(false);
      expect(await Bun.file(archived.requestFile).exists()).toBe(false);
      expect(
        await Bun.file(path.join(archiveRoot, path.basename(archived.file))).exists(),
      ).toBe(true);
      expect(
        await Bun.file(
          path.join(archiveRoot, 'requests', path.basename(archived.requestFile)),
        ).exists(),
      ).toBe(true);
    }
    expect(await Bun.file(currentFiles.file).exists()).toBe(true);
    expect(await Bun.file(currentFiles.requestFile).exists()).toBe(true);
  }, 180_000);

  test('operation-store and startResidentNodeReadService skip unquarantined settled kind=pm2 records cleanly', async () => {
    const root = await tempRoot.shortRoot('rs');
    const stateRoot = path.join(root, 'state');
    const profileFile = path.join(root, 'profile.json');
    const nodeConfigFile = path.join(root, 'wire-node.json');
    await mkdir(stateRoot, { recursive: true });
    await writeFile(nodeConfigFile, `${JSON.stringify({ services: {} })}\n`);
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'resident-upgrade-node',
        environment: 'production',
        stateRoot,
        runtimeOwnerService: {
          nodeConfigFile,
          callers: [
            {
              caller: 'controller-dev',
              scopes: ['runtime-read'],
              targets: ['current-service'],
            },
          ],
        },
      })}\n`,
    );

    const settledStatuses: Array<
      'succeeded' | 'partial' | 'failed' | 'cancelled' | 'unknown'
    > = ['succeeded', 'partial', 'failed', 'cancelled', 'unknown'];
    const legacyIds: string[] = [];
    for (const status of settledStatuses) {
      const record = buildOperationRecord({
        status,
        definitionId: `legacy-${status}`,
        targets: [legacyPm2Target(legacyIds.length)],
        omitDefinition: status === 'unknown',
      });
      legacyIds.push(record.operationId);
      await writeOperationFile(stateRoot, record);
    }

    const activeCurrent = RuntimeOperationSchema.parse(
      buildOperationRecord({
        status: 'running',
        definitionId: 'current-service',
        targets: [validProcessTarget()],
      }),
    );
    await writeOperationFile(stateRoot, activeCurrent);

    const store = createFileRuntimeOperationStore(stateRoot);
    const unsettled = await store.listUnsettled();
    expect(unsettled.map((entry) => entry.operationId)).toEqual([
      activeCurrent.operationId,
    ]);
    expect(await store.get(legacyIds[0] ?? '')).toBeNull();
    expect(await store.findRequest(randomUUID())).toBeNull();
    await store.put(
      RuntimeOperationSchema.parse(
        buildOperationRecord({
          status: 'succeeded',
          definitionId: 'current-service',
          targets: [validProcessTarget()],
        }),
      ),
    );

    const resident = await startResidentNodeReadService({
      profileFile,
      socketPath: path.join(root, 'read.sock'),
      httpSocketPath: path.join(root, 'obs.sock'),
      runtimeOwnerSocketPath: path.join(root, 'owner.sock'),
      consumerUpdateAuthoritySocketPath: path.join(root, 'auth.sock'),
      devStandSystemdUnitDir: null,
    });
    try {
      const response = await callResidentNodeRead(
        residentNodeReadRequest({ operation: 'host-apps-snapshot' }),
        { socketPath: resident.socketPath, timeoutMs: 5_000 },
      );
      expect(response.status).toBe('ok');
      if (response.status !== 'ok') throw new Error('expected ok snapshot response');
      expect(response.operation).toBe('host-apps-snapshot');
    } finally {
      await resident.close();
    }
  }, 120_000);

  test('negative controls: active/unsettled kind=pm2 operations and genuine corruption are neither quarantined nor silently skipped', async () => {
    const failingCases: Array<{
      label: string;
      write: (stateRoot: string) => Promise<string>;
    }> = [
      {
        label: 'accepted pm2 operation',
        write: async (stateRoot) =>
          (
            await writeOperationFile(
              stateRoot,
              buildOperationRecord({ status: 'accepted', targets: [legacyPm2Target(0)] }),
            )
          ).file,
      },
      {
        label: 'running pm2 operation',
        write: async (stateRoot) =>
          (
            await writeOperationFile(
              stateRoot,
              buildOperationRecord({ status: 'running', targets: [legacyPm2Target(0)] }),
            )
          ).file,
      },
      {
        label: 'corrupt JSON operation file',
        write: async (stateRoot) => {
          const opsDir = path.join(stateRoot, 'runtime-owner', 'operations');
          await mkdir(opsDir, { recursive: true });
          const file = path.join(opsDir, `${randomUUID()}.json`);
          await writeFile(file, '{broken-json');
          return file;
        },
      },
      {
        label: 'settled operation with unknown non-pm2 target kind',
        write: async (stateRoot) =>
          (
            await writeOperationFile(
              stateRoot,
              buildOperationRecord({
                status: 'succeeded',
                targets: [{ kind: 'bogus-manager', name: 'x' }],
              }),
            )
          ).file,
      },
      {
        label: 'settled operation with malformed pm2 target',
        write: async (stateRoot) =>
          (
            await writeOperationFile(
              stateRoot,
              buildOperationRecord({
                status: 'succeeded',
                targets: [
                  {
                    kind: 'pm2',
                    managerScope: '/Users/example-user/.pm2',
                    osUid: 501,
                    pmId: 0,
                    unexpectedExtra: true,
                  },
                ],
              }),
            )
          ).file,
      },
      {
        label: 'settled pm2 operation with extra top-level corruption',
        write: async (stateRoot) =>
          (
            await writeOperationFile(
              stateRoot,
              buildOperationRecord({
                status: 'succeeded',
                targets: [legacyPm2Target(0)],
                extraTopLevel: { corruptExtra: true },
              }),
            )
          ).file,
      },
    ];

    for (const entry of failingCases) {
      const stateRoot = await tempRoot.shortRoot('op');
      const file = await entry.write(stateRoot);
      const archived = await quarantineLegacyPm2RuntimeOperations(stateRoot);
      expect(archived.quarantined).toEqual([]);
      expect(await Bun.file(file).exists()).toBe(true);
      const store = createFileRuntimeOperationStore(stateRoot);
      await expect(store.listUnsettled()).rejects.toThrow();
    }

    /* Resident reader startup also fails closed on an active/running legacy PM2 operation. */
    const activeRoot = await tempRoot.shortRoot('ra');
    const activeStateRoot = path.join(activeRoot, 'state');
    const activeProfileFile = path.join(activeRoot, 'profile.json');
    const activeNodeConfig = path.join(activeRoot, 'wire-node.json');
    await mkdir(activeStateRoot, { recursive: true });
    await writeFile(activeNodeConfig, `${JSON.stringify({ services: {} })}\n`);
    await writeFile(
      activeProfileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'resident-active-pm2-node',
        environment: 'production',
        stateRoot: activeStateRoot,
        runtimeOwnerService: {
          nodeConfigFile: activeNodeConfig,
          callers: [
            {
              caller: 'controller-dev',
              scopes: ['runtime-read'],
              targets: ['example-stack'],
            },
          ],
        },
      })}\n`,
    );
    await writeOperationFile(
      activeStateRoot,
      buildOperationRecord({ status: 'running', targets: [legacyPm2Target(0)] }),
    );
    await expect(
      startResidentNodeReadService({
        profileFile: activeProfileFile,
        socketPath: path.join(activeRoot, 'read.sock'),
        httpSocketPath: path.join(activeRoot, 'obs.sock'),
        runtimeOwnerSocketPath: path.join(activeRoot, 'owner.sock'),
        consumerUpdateAuthoritySocketPath: path.join(activeRoot, 'auth.sock'),
        devStandSystemdUnitDir: null,
      }),
    ).rejects.toThrow();
  });
});
