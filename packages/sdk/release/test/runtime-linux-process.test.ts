import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { RuntimeDefinitionSchema } from '../src/contract/runtime-owner.ts';
import {
  readLinuxProcessIdentity,
  resolveProjectRunCommand,
} from '../src/run/project/project-run-process.ts';
import { createLinuxRuntimeProcessAdapter } from '../src/runtime/driver/linux-process.ts';
import { RuntimeOperationSchema } from '../src/runtime/operation/operation-store.ts';
import { acquireRuntimePortLease } from '../src/runtime/port-lease.ts';

const tempRoot = temporaryRoots();

async function temporaryRoot() {
  const root = await tempRoot('devkit-runtime-linux-');
  return root;
}

function boundDefinition(outputFile: string) {
  return RuntimeDefinitionSchema.parse({
    schema: 'runtime-definition/v1',
    id: 'bound-stack',
    revision: 1,
    label: 'Bound stack',
    actions: [
      {
        id: 'provider',
        target: {
          kind: 'process',
          checkoutRoot: '/tmp',
          executable: '/bin/true',
          args: [],
        },
        role: 'primary',
        ownership: 'owned',
        desired: 'running',
        readiness: { kind: 'none' },
        port: { kind: 'automatic', binding: 'http' },
        endpoints: [
          {
            id: 'api',
            binding: 'http',
            path: '/health',
            exposure: 'localhost',
          },
        ],
      },
      {
        id: 'consumer',
        target: {
          kind: 'process',
          checkoutRoot: '/tmp',
          executable: '/bin/sh',
          args: ['-c', `printf %s "$PROVIDER_URL" > "${outputFile}"; sleep 30`],
        },
        role: 'primary',
        ownership: 'owned',
        desired: 'running',
        readiness: { kind: 'none' },
        environmentBindings: [
          {
            variable: 'PROVIDER_URL',
            providerActionId: 'provider',
            providerEndpointId: 'api',
            value: 'url',
          },
        ],
      },
    ],
    edges: [
      {
        from: 'provider',
        to: 'consumer',
        condition: 'ready',
        requirement: 'required',
        timeoutMs: 1_000,
      },
    ],
  });
}

describe('Linux runtime process binding', () => {
  test('selects the installed runner by binary identity through its command symlink', async () => {
    const root = await temporaryRoot();
    const executable = path.join(root, 'stitchdevkit-node');
    await writeFile(executable, 'compiled binary');
    await symlink('stitchdevkit-node', path.join(root, 'project-runner'));

    expect(
      await resolveProjectRunCommand({
        executablePath: executable,
        sourceDirectory: '/embedded/release/run/project',
        manifestFile: '/run/stitchdevkit/launch.json',
      }),
    ).toEqual([path.join(root, 'project-runner'), '/run/stitchdevkit/launch.json']);
  });

  test('resolves the exact provider lease before spawn and keeps its value out of history', async () => {
    const root = await temporaryRoot();
    const outputFile = path.join(root, 'consumer.txt');
    const definition = boundDefinition(outputFile);
    const operationId = crypto.randomUUID();
    const lease = await acquireRuntimePortLease({
      stateRoot: root,
      operationId,
      definitionId: definition.id,
      actionId: 'provider',
      binding: 'http',
      ttlMs: 60_000,
      range: { from: 41_123, to: 41_123 },
    });
    if (lease.status !== 'leased') throw new Error('expected provider lease');
    const action = definition.actions[1];
    if (action?.target.kind !== 'process') throw new Error('expected process consumer');
    const adapter = createLinuxRuntimeProcessAdapter({
      nodeId: 'dev',
      bootId: async () => 'boot',
      stateRoot: root,
    });
    const started = await adapter.start({
      action,
      target: action.target,
      definition,
      definitionId: definition.id,
      operationId,
      actionId: action.id,
      signal: new AbortController().signal,
    });
    expect(started.status).toBe('ready');
    await until(
      async () => Boolean(await readFile(outputFile, 'utf8').catch(() => null)),
      5_000,
      'the launched process wrote its output',
    );
    const expectedUrl = `http:${'//'}127.0.0.1:41123/health`;
    expect(await readFile(outputFile, 'utf8')).toBe(expectedUrl);
    const launch = await readFile(
      path.join(root, 'runtime-owner', 'runs', operationId, action.id, 'launch.json'),
      'utf8',
    );
    expect(launch).toContain('PROVIDER_URL');
    expect(launch).not.toContain(expectedUrl);
    if (!started.identity) throw new Error('expected consumer identity');
    const processInstance = started.identity.processInstance;
    if (processInstance?.platform !== 'linux') {
      throw new Error('expected native Linux process ownership');
    }
    for (const identity of [
      { ...started.identity, processInstance: undefined },
      {
        ...started.identity,
        processInstance: {
          ...processInstance,
          startId: String(BigInt(processInstance.startId) + 1n),
        },
      },
    ]) {
      expect(
        (
          await adapter.stop({
            action,
            target: action.target,
            identity,
            force: true,
            signal: new AbortController().signal,
          })
        ).status,
      ).not.toBe('stopped');
      process.kill(Number(started.identity.startToken.split(':')[0]), 0);
    }
    expect(
      (
        await adapter.stop({
          action,
          target: action.target,
          identity: started.identity,
          force: true,
          signal: new AbortController().signal,
        })
      ).status,
    ).toBe('stopped');
  });

  test('an expired provider binding refuses before spawning the consumer', async () => {
    const root = await temporaryRoot();
    const outputFile = path.join(root, 'must-not-exist.txt');
    const definition = boundDefinition(outputFile);
    const operationId = crypto.randomUUID();
    await acquireRuntimePortLease({
      stateRoot: root,
      operationId,
      definitionId: definition.id,
      actionId: 'provider',
      binding: 'http',
      ttlMs: 1,
      range: { from: 41_124, to: 41_124 },
      now: () => new Date('2020-01-01T00:00:00.000Z'),
    });
    const action = definition.actions[1];
    if (action?.target.kind !== 'process') throw new Error('expected process consumer');
    const adapter = createLinuxRuntimeProcessAdapter({
      nodeId: 'dev',
      bootId: async () => 'boot',
      stateRoot: root,
    });
    const result = await adapter.start({
      action,
      target: action.target,
      definition,
      definitionId: definition.id,
      operationId,
      actionId: action.id,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe('failed');
    expect(result.reason).toContain('unavailable or stale');
    expect(await readFile(outputFile, 'utf8').catch(() => null)).toBeNull();
  });
});

test('native observation reports running only with matched lifetime and group; corrupt inventory is unknown', async () => {
  const root = await temporaryRoot();
  const definition = boundDefinition(path.join(root, 'unused'));
  const action = definition.actions[0];
  if (action?.target.kind !== 'process') throw new Error('expected process');
  const adapter = createLinuxRuntimeProcessAdapter({
    nodeId: 'dev',
    bootId: async () => 'boot',
    stateRoot: root,
  });
  const target = action.target;
  const observe = () =>
    adapter.observe?.({ action, target, signal: new AbortController().signal });
  expect(await observe()).toEqual({ status: 'stopped', identity: null });
  const operationRoot = path.join(root, 'runtime-owner', 'operations');
  await mkdir(operationRoot, { recursive: true });
  const operationId = crypto.randomUUID();
  const file = path.join(operationRoot, `${operationId}.json`);
  const native = await observeProcessInstance(process.pid);
  const linux = await readLinuxProcessIdentity(process.pid);
  if (native.state !== 'observed' || native.instance.platform !== 'linux' || !linux)
    throw new Error('native lifetime unavailable');
  const identity = {
    nodeId: 'dev',
    bootId: 'boot',
    targetIdentity: `process:${action.target.checkoutRoot}:${action.target.executable}:`,
    startToken: `${process.pid}:${linux.processGroupId}:${linux.birth}`,
    processInstance: native.instance,
    managerInvocation: null,
  };
  const stamp = new Date().toISOString();
  const operation = RuntimeOperationSchema.parse({
    schema: 'runtime-operation/v1',
    operationId,
    requestId: crypto.randomUUID(),
    requestDigest: 'a'.repeat(64),
    planDigest: 'b'.repeat(64),
    definitionId: definition.id,
    definitionRevision: 1,
    run: {
      schema: 'runtime-run/v1',
      runId: crypto.randomUUID(),
      definitionId: definition.id,
      definitionRevision: 1,
      planDigest: 'b'.repeat(64),
      resources: [],
      createdAt: stamp,
    },
    status: 'succeeded',
    sequence: 1,
    phases: [
      {
        actionId: action.id,
        phase: 'ready',
        acquired: true,
        identity,
        reason: null,
        updatedAt: stamp,
      },
    ],
    cancelRequested: false,
    createdAt: stamp,
    updatedAt: stamp,
  });
  const publish = async (selected: unknown) =>
    writeFile(
      file,
      JSON.stringify({
        ...operation,
        phases: [{ ...operation.phases[0], identity: selected }],
      }),
    );
  await publish(identity);
  expect(await observe()).toMatchObject({ status: 'running' });
  await publish({ ...identity, startToken: `2147483647:2147483647:${linux.birth}` });
  expect(await observe()).toEqual({ status: 'stopped', identity: null });
  await publish({ ...identity, processInstance: undefined });
  expect(await observe()).toMatchObject({
    status: 'unknown',
    reason: expect.stringContaining('unavailable'),
  });
  await publish({
    ...identity,
    processInstance: { ...native.instance, namespace: 'foreign' },
  });
  expect(await observe()).toMatchObject({ status: 'unknown' });
  await publish({
    ...identity,
    startToken: `${process.pid}:${linux.processGroupId + 1}:${linux.birth}`,
  });
  expect(await observe()).toMatchObject({
    status: 'unknown',
    reason: 'runtime-process-group-identity-mismatch',
  });
  await writeFile(file, '{ broken');
  expect(await observe()).toMatchObject({
    status: 'unknown',
    reason: expect.stringContaining('inventory-unavailable'),
  });
  await rm(operationRoot, { recursive: true });
  await writeFile(operationRoot, 'not a directory');
  expect(await observe()).toMatchObject({
    status: 'unknown',
    reason: expect.stringContaining('ENOTDIR'),
  });
});
