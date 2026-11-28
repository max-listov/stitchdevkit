import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readlink, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { ZodError } from 'zod';
import { nativeScopeCommand } from '../../../../test/fixtures/linux-cgroup.ts';
import {
  linuxTest,
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { canonicalDigest } from '../../src/index.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { createPm2Supervisor } from '../src/adapters/index.ts';
import { maintenanceInstance } from '../src/adapters/pm2-manager-identity.ts';
import {
  Pm2PredecessorMaintenanceReceiptSchema,
  Pm2PredecessorMaintenanceRequestSchema,
} from '../src/adapters/pm2-predecessor-maintenance-contract.ts';
import { maintenancePredecessors } from '../src/adapters/pm2-predecessor-maintenance-preflight.ts';
import {
  maintenanceReceiptPath,
  persistMaintenanceReceipt,
  readMaintenanceReceipt,
} from '../src/adapters/pm2-predecessor-maintenance-state.ts';
import { assertPm2PredecessorResourcesReleased } from '../src/adapters/pm2-predecessor-resources.ts';
import { Pm2PredecessorResourcesSchema } from '../src/adapters/pm2-resource-contract.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { releaseProcessContextFor } from '../src/engine/release-process-context.ts';
import {
  capturePm2PredecessorMaintenance,
  inspectPm2PredecessorMaintenance,
  runPm2PredecessorMaintenance,
} from '../src/pm2-predecessor-maintenance.ts';
import { createReleaseFixture } from './project-fixture.ts';

/** No PM2_HOME mutation, daemon access or subprocess mocks: native success lives in the separate native qualifier. */
async function recoveryFixture() {
  const f = await createReleaseFixture();
  const observed = await observeProcessInstance(process.pid);
  if (observed.state !== 'observed' || observed.instance.platform !== 'linux')
    throw new Error('Recovery qualification requires an observed Linux test process');
  const osUid = process.getuid?.();
  if (osUid === undefined)
    throw new Error('Recovery qualification requires a native UID');
  const resourceContent = {
    schema: 'pm2-predecessor-resources/v2',
    leader: { pid: process.pid, instance: observed.instance },
    processGroupId: process.pid,
    networkNamespace: await readlink('/proc/self/ns/net'),
    members: [{ pid: process.pid, instance: observed.instance }],
    topology: [
      {
        pid: process.pid,
        parentPid: 1,
        processGroupId: process.pid,
        sessionId: process.pid,
        startId: observed.instance.startId,
        command: 'synthetic',
        exited: false,
      },
    ],
    groups: [{ processGroupId: process.pid, sessionId: process.pid }],
    scope: {
      path: '/synthetic-unissued',
      device: '0',
      inode: '1',
      cgroupNamespace: 'synthetic',
      mountNamespace: 'synthetic',
    },
    foreignMembers: [],
    listeners: [],
    capturedAt: new Date().toISOString(),
  };
  const project = defineReleaseProject({
    ...f.project,
    processSupervisor: createPm2Supervisor(),
  });
  const options = ReleaseOptionsSchema.parse({
    ...f.options,
    project,
    command: 'deploy',
    processMode: 'supervisor',
    candidateDigest: '1'.repeat(64),
  });
  // This is explicitly unissued contract data. A real execution must still reject its missing sealed candidate.
  const request = Pm2PredecessorMaintenanceRequestSchema.parse({
    schema: 'pm2-predecessor-maintenance/v2',
    id: randomUUID(),
    candidateSha: options.sha,
    candidateDigest: options.candidateDigest,
    runnerSha256: options.runnerSha256,
    scope: {
      managerScope: path.join(f.root, 'never-created-daemon'),
      osUid,
      daemonPid: process.pid,
      daemonInstance: observed.instance,
      executable: process.execPath,
      version: '7.0.3',
      sourceDigest: '2'.repeat(64),
      logFile: path.join(f.root, 'never-created-journal'),
    },
    acceptsDisruptiveInterruption: true,
    reason: 'unissued durable recovery test',
    capturedAt: new Date().toISOString(),
    processes: [
      {
        name: 'fixture-api',
        pid: process.pid,
        pmId: 0,
        sha: 'a'.repeat(40),
        generationDigest: '3'.repeat(64),
        instanceDigest: '4'.repeat(64),
        instance: observed.instance,
        resources: { ...resourceContent, digest: canonicalDigest(resourceContent) },
        requiredTimeoutMs: 3000,
      },
    ],
  });
  const receipt = Pm2PredecessorMaintenanceReceiptSchema.parse({
    schema: 'pm2-predecessor-maintenance-receipt/v2',
    request,
    requestDigest: canonicalDigest(request),
    status: 'running',
    updatedAt: new Date().toISOString(),
    processes: [{ name: 'fixture-api', status: 'queued' }],
  });
  return { options, request, receipt, root: f.root };
}

linuxTest(
  'Linux native scope: maintenance request contract rejects broader grants, duplicate rows and unauthenticated resource bytes',
  async () => {
    const { request } = await recoveryFixture();
    expect(
      Pm2PredecessorMaintenanceRequestSchema.safeParse({
        ...request,
        acceptsDisruptiveInterruption: false,
      }).success,
    ).toBe(false);
    expect(
      Pm2PredecessorMaintenanceRequestSchema.safeParse({
        ...request,
        processes: [...request.processes, ...request.processes],
      }).success,
    ).toBe(false);
    expect(
      Pm2PredecessorMaintenanceRequestSchema.safeParse({
        ...request,
        scope: { ...request.scope, executable: 'pm2' },
      }).success,
    ).toBe(false);
    expect(
      Pm2PredecessorMaintenanceRequestSchema.safeParse({
        ...request,
        scope: { ...request.scope, version: '7.0.99' },
      }).success,
    ).toBe(false);
    const first = request.processes[0];
    if (!first) throw new Error('Expected contract process');
    expect(
      Pm2PredecessorMaintenanceRequestSchema.safeParse({
        ...request,
        processes: [
          { ...first, resources: { ...first.resources, digest: '0'.repeat(64) } },
        ],
      }).success,
    ).toBe(false);
  },
);

linuxTest(
  'Linux native scope: capture and queued execution reject a missing real candidate before consulting any daemon scope',
  async () => {
    const { options, request } = await recoveryFixture();
    const context = releaseProcessContextFor(options);
    expect(context.releaseRoot).toBe(createReleaseLayout(options).releaseRoot);
    expect(context.stateRoot).toBe(createReleaseLayout(options).stateRoot);
    await expect(
      capturePm2PredecessorMaintenance({
        options,
        processes: ['fixture-api'],
        acceptsDisruptiveInterruption: true,
        reason: 'missing candidate control',
      }),
    ).rejects.toThrow('Candidate receipt is missing');
    await expect(
      maintenancePredecessors(options, request.scope, ['fixture-api']),
    ).rejects.toThrow('Candidate receipt is missing');
    await expect(
      capturePm2PredecessorMaintenance({
        options: { ...options, command: 'rehearse' },
        processes: ['fixture-api'],
        acceptsDisruptiveInterruption: true,
        reason: 'wrong command control',
      }),
    ).rejects.toThrow('requires-disruptive-deploy');
    expect(await Bun.file(request.scope.logFile).exists()).toBe(false);
    await expect(stat(request.scope.managerScope)).rejects.toThrow('ENOENT');
  },
);

linuxTest(
  'Linux native scope: native lifetime proof accepts the live test epoch and refuses both absent and still-alive originals',
  async () => {
    const { request } = await recoveryFixture();
    const expected = request.processes[0];
    if (!expected) throw new Error('Expected contract process');
    expect(await maintenanceInstance(process.pid)).toEqual(expected.instance);
    await expect(maintenanceInstance(2147483647)).rejects.toThrow(
      'native-instance-unavailable',
    );
    await expect(
      assertPm2PredecessorResourcesReleased(expected.resources),
    ).rejects.toThrow('leader-still-present');
  },
);

linuxTest(
  'Linux native scope: public maintenance API does not manufacture a receipt or consult a daemon for a mismatched candidate',
  async () => {
    const { options, request } = await recoveryFixture();
    expect(await inspectPm2PredecessorMaintenance({ options, request })).toMatchObject({
      status: 'not-started',
      receipt: null,
      requestDigest: canonicalDigest(request),
    });
    await expect(
      runPm2PredecessorMaintenance({
        options: { ...options, candidateDigest: '0'.repeat(64) },
        request,
      }),
    ).rejects.toThrow('candidate-identity-mismatch');
    expect(await Bun.file(maintenanceReceiptPath(options, request.id)).exists()).toBe(
      false,
    );
  },
);

linuxTest(
  'Linux native scope: queued recovery persists privately and cannot bypass candidate validation on resume',
  async () => {
    const { options, request, receipt } = await recoveryFixture();
    await persistMaintenanceReceipt(options, receipt);
    expect((await stat(maintenanceReceiptPath(options, request.id))).mode & 0o777).toBe(
      0o600,
    );
    expect(await readMaintenanceReceipt(options, request)).toEqual(receipt);
    expect((await inspectPm2PredecessorMaintenance({ options, request })).status).toBe(
      'resumable',
    );
    await expect(runPm2PredecessorMaintenance({ options, request })).rejects.toThrow(
      'Candidate receipt is missing',
    );
    expect((await readMaintenanceReceipt(options, request))?.processes).toEqual([
      { name: 'fixture-api', status: 'queued' },
    ]);
  },
);

linuxTest(
  'Linux native scope: an issued restart requires manual recovery before any candidate or scope read can replay it',
  async () => {
    const { options, request, receipt } = await recoveryFixture();
    const row = receipt.processes[0];
    if (!row) throw new Error('Expected receipt row');
    row.status = 'issued';
    await persistMaintenanceReceipt(options, receipt);
    expect((await inspectPm2PredecessorMaintenance({ options, request })).status).toBe(
      'manual-required',
    );
    await expect(runPm2PredecessorMaintenance({ options, request })).rejects.toThrow(
      'manual-recovery-required',
    );
    expect(await readMaintenanceReceipt(options, request)).toEqual(receipt);
    expect(await Bun.file(request.scope.logFile).exists()).toBe(false);
  },
);

linuxTest(
  'Linux native scope: a manual-required receipt stays manual even after every row restarted; completion does not bypass a stale candidate',
  async () => {
    const { options, request, receipt } = await recoveryFixture();
    const row = receipt.processes[0];
    const captured = request.processes[0];
    if (!row || !captured) throw new Error('Expected recovery row');
    row.status = 'restarted';
    row.exit = { code: 0, signal: 'SIGINT' };
    row.after = {
      pid: process.pid,
      instanceDigest: captured.instanceDigest,
      instance: captured.instance,
    };
    receipt.status = 'manual-required';
    receipt.failure = 'Final readback failed after confirmed restarts';
    await persistMaintenanceReceipt(options, receipt);
    expect((await inspectPm2PredecessorMaintenance({ options, request })).status).toBe(
      'manual-required',
    );
    receipt.status = 'completed';
    delete receipt.failure;
    await persistMaintenanceReceipt(options, receipt);
    expect((await inspectPm2PredecessorMaintenance({ options, request })).status).toBe(
      'completed',
    );
    await expect(runPm2PredecessorMaintenance({ options, request })).rejects.toThrow(
      'Candidate receipt is missing',
    );
  },
);

linuxTest(
  'Linux native scope: receipt recovery refuses a different grant, broken request digest, selection drift and invalid disk bytes',
  async () => {
    const { options, request, receipt } = await recoveryFixture();
    await persistMaintenanceReceipt(options, receipt);
    await expect(
      readMaintenanceReceipt(options, { ...request, reason: 'different grant' }),
    ).rejects.toThrow('receipt-identity-mismatch');
    const file = maintenanceReceiptPath(options, request.id);
    for (const changed of [
      { ...receipt, requestDigest: '0'.repeat(64) },
      { ...receipt, processes: [] },
      { ...receipt, processes: [{ name: 'another-process', status: 'queued' }] },
    ]) {
      await writeFile(file, JSON.stringify(changed));
      await expect(
        inspectPm2PredecessorMaintenance({ options, request }),
      ).rejects.toThrow('receipt-identity-mismatch');
    }
    await writeFile(file, 'not JSON');
    await expect(readMaintenanceReceipt(options, request)).rejects.toBeInstanceOf(
      SyntaxError,
    );
    const directoryRequest = { ...request, id: randomUUID() };
    await mkdir(maintenanceReceiptPath(options, directoryRequest.id));
    await expect(readMaintenanceReceipt(options, directoryRequest)).rejects.toThrow(
      'EISDIR',
    );
    await writeFile(file, JSON.stringify({ ...receipt, status: 'pretend-success' }));
    await expect(readMaintenanceReceipt(options, request)).rejects.toBeInstanceOf(
      ZodError,
    );
    expect((await readFile(file, 'utf8')).includes('pretend-success')).toBe(true);
  },
);

testRequiring(missingFrom(needs.linux(), needs.root()))(
  'Linux native scope: an owned completed process group positively releases its original lifetime',
  async () => {
    const modulePath = Bun.resolveSync(
      '../src/adapters/pm2-predecessor-resources.ts',
      import.meta.dir,
    );
    const code = `import { capturePm2PredecessorResources } from ${JSON.stringify(modulePath)}; console.log(JSON.stringify(await capturePm2PredecessorResources(process.pid)));`;
    const child = await runProcess(
      await nativeScopeCommand(
        [process.execPath, '-e', code],
        await temporaryRoots()('pm2-recovery-scope-'),
      ),
      path.resolve(devkitPackageRoot, '../..'),
      { timeoutMs: 10000 },
    );
    if (child.exitCode !== 0)
      throw new Error(`Owned lifetime capture failed: ${child.stderr}`);
    const resources = Pm2PredecessorResourcesSchema.parse(JSON.parse(child.stdout));
    expect(resources.leader.pid).not.toBe(process.pid);
    expect(resources.processGroupId).toBe(resources.leader.pid);
    expect(
      (await assertPm2PredecessorResourcesReleased(resources)).scopeUnknownRemaining,
    ).toBe(0);
  },
);

linuxTest(
  'Linux isolated runner only: an absent owned PM2 scope is refused without bootstrap',
  async () => {
    const { options, request, root } = await recoveryFixture();
    const managerScope = path.join(root, 'absent-pm2');
    const modulePath = Bun.resolveSync(
      '../src/adapters/pm2-predecessor-maintenance-preflight.ts',
      import.meta.dir,
    );
    const child = await runProcess(
      [
        process.execPath,
        '-e',
        `import assert from 'node:assert/strict';
import {stat} from 'node:fs/promises';
import {maintenanceScope,assertMaintenanceScope,maintenanceRows} from ${JSON.stringify(modulePath)};
const home=${JSON.stringify(managerScope)};
const request=${JSON.stringify(request)};
const options=${JSON.stringify(options)};
await assert.rejects(stat(home),{code:'ENOENT'});
await assert.rejects(maintenanceScope(),{code:'ENOENT'});
await assert.rejects(assertMaintenanceScope(request.scope),{code:'ENOENT'});
await assert.rejects(maintenanceRows(options,request.scope),{code:'ENOENT'});
await assert.rejects(stat(home),{code:'ENOENT'});
console.log('absent private PM2 scope refused without bootstrap');`,
      ],
      root,
      { environmentWith: { PM2_HOME: managerScope }, timeoutMs: 10000 },
    );
    expect(child.exitCode, child.stderr).toBe(0);
    expect(child.stdout).toContain('absent private PM2 scope refused without bootstrap');
  },
);
