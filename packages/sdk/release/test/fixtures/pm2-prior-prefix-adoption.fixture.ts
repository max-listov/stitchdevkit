import { beforeAll, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import { pm2Launch } from '../../src/adapters/pm2-launch.ts';
import { PM2_LOG_WRITER_CONFIGURATION } from '../../src/adapters/pm2-log-writer.ts';
import { pm2RestartPolicy } from '../../src/adapters/pm2-restart-policy.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { resolveProcessWireServices } from '../../src/contract/wire-kit.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import { createGenerationWireServiceDriver } from '../../src/node/service/generation-driver.ts';
import { waitForWireSocket } from '../../src/node/service/socket-state.ts';
import {
  generationWireServices,
  prepareWireServiceSocket,
} from '../../src/node/service/wire-service-generation.ts';
import { wireServiceSocketPath } from '../../src/node/service/wire-service-socket.ts';
import { ProcessActivationEvidenceSchema } from '../../src/process/process-activation.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { createReleaseFixture } from '../project-fixture.ts';
import { wireDescriptor } from './pm2-wire-stand.ts';
import { fakeWireAgent } from './wire-agent-fake.ts';

const roots = temporaryRoots();

const KIT_MANIFEST = {
  serviceSuffix: 'campaigns',
  endpointPath: '/wire',
  socketEnvironment: 'CAMPAIGN_SOCKET',
  descriptor: {
    bin: 'fixture-kit',
    args: ['descriptor', '{projectId}', '--out', '{out}'],
  },
};

const WIRE_SERVER_APP = `
const net = require('node:net');
process.umask(0o077);
const socket = process.env.CAMPAIGN_SOCKET;
const server = net.createServer().listen(socket);
let closing = false;
process.on('SIGINT', () => {
  if (closing) return;
  closing = true;
  server.close(() => process.exit(0));
});
setInterval(() => {}, 1000);
`;

async function pm2(args: string[]) {
  const result = await runStageCommand({
    command: 'pm2',
    args,
    cwd: '/',
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'judge' },
  });
  if (
    result.exitCode !== 0 &&
    !(
      args[0] === 'delete' &&
      `${result.stdout}${result.stderr}`.includes('No process found')
    )
  )
    throw new Error(`Private PM2 command failed: ${result.stdout}${result.stderr}`);
}

async function installWireKit(releaseRoot: string, namespaceKey: string) {
  const kitRoot = path.join(releaseRoot, 'node_modules', 'fixture-kit');
  await mkdir(path.join(kitRoot, 'bin'), { recursive: true });
  await writeFile(path.join(kitRoot, 'bin', 'kit.js'), 'process.exit(0);\n');
  await writeFile(
    path.join(kitRoot, 'package.json'),
    JSON.stringify({
      name: 'fixture-kit',
      version: namespaceKey === 'stitchdevkit' ? '2.0.0' : '1.0.0',
      bin: { 'fixture-kit': './bin/kit.js' },
      [namespaceKey]: { wireService: KIT_MANIFEST },
    }),
  );
}

beforeAll(() => pm2(['ping']));

async function createPriorStand() {
  const fixture = await createReleaseFixture();
  const runtimeRoot =
    process.platform === 'linux'
      ? await roots.under('/tmp', 'devkit-wire-')
      : await roots.shortRoot('devkit-wire-');
  const targetRoot = path.join(fixture.root, 'node');
  const paths = hostAppsPlatformPaths({ targetRoot });
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    adapters: ['pm2'],
    nodeId: 'fixture-node',
    environment: 'test',
    stateRoot: paths.stateRoot,
    releaseLifecycleTopic: 'release.fixture.lifecycle',
    releaseLifecycleTransport: {
      kind: 'stitchwire-events/v1',
      socketPath: '/run/fixture-wire-agent.sock',
    },
    wireServices: {
      nodeConfigFile: '/etc/wire.json',
      namespaces: ['fixture.'],
      ceiling: {
        maxInflight: 4,
        requestBytes: 4096,
        responseBytes: 4096,
        timeoutMs: 5000,
      },
      policies: [{ service: 'fixture.*', readers: ['fixture-reader'], writers: [] }],
    },
  });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await writeFile(paths.profileFile, JSON.stringify(profile));
  await writeFile(
    path.join(targetRoot, 'etc/wire.json'),
    JSON.stringify({ services: { descriptors: [] } }),
  );
  const owned = { targetRoot, paths, profile };
  const agent = fakeWireAgent({
    configFile: path.join(targetRoot, 'etc/wire.json'),
    refused: new Map(),
  });
  const driver = createGenerationWireServiceDriver(
    { nodeProfileFile: paths.profileFile },
    { node: async () => owned, agent, loadWaitMs: 0, agentPollMs: 0 },
  );
  const supervisor = createPm2Supervisor({ wireServiceDriver: driver });
  const project = defineReleaseProject({
    ...fixture.project,
    runtimeRoot,
    environmentNames: { ports: ['API_PORT'] },
    processSupervisor: supervisor,
    processActivation: { targetBindingStrategy: 'disruptive' },
    processes: [
      {
        ...fixture.project.processes[0],
        name: 'fixture-api',
        cwd: '.',
        executable: 'wire/app.js',
        interpreter: process.execPath,
        outputs: ['wire'],
        stateRootEnv: [],
        portEnv: ['API_PORT'],
        stopTimeoutMs: 4000,
        wireServices: [{ kit: 'fixture-kit', projectId: 'fixture' }],
        logs: {
          out: 'logs/wire-out',
          error: 'logs/wire-err',
          combined: 'logs/wire-combined',
        },
      },
    ],
  });
  const stateRoot = path.join(runtimeRoot, 'state');
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  const context = (sha: string): ReleaseProcessContext => ({
    project,
    sha,
    releaseRoot: path.join(runtimeRoot, 'releases', sha),
    stateRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    nodeProfileFile: paths.profileFile,
    issuedPorts: { API_PORT: '3066' },
  });
  return {
    runtimeRoot,
    stateRoot,
    paths,
    project,
    supervisor,
    driver,
    context,
    readDeclaration: () =>
      readFile(path.join(paths.serviceRoot, 'fixture.campaigns.json'), 'utf8'),
  };
}

test('disruptive activation adopts a prior-prefix PM2 predecessor with published Wire service and stopTimeoutMs', async () => {
  const stand = await createPriorStand();
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const ctxA = stand.context(shaA);
  const ctxB = stand.context(shaB);

  try {
    // Prepare release A with a prior wire-kit namespace key and PRIOR_RELEASE_* environment.
    await mkdir(path.join(ctxA.releaseRoot, 'wire/.wire'), { recursive: true });
    await installWireKit(ctxA.releaseRoot, 'prior-devkit');
    await writeFile(path.join(ctxA.releaseRoot, 'wire/app.js'), WIRE_SERVER_APP);
    await writeFile(
      path.join(ctxA.releaseRoot, 'wire/.wire/fixture.campaigns.json'),
      JSON.stringify(wireDescriptor('1', 'fixture.campaigns')),
    );
    const declaredProcess = stand.project.processes[0];
    if (!declaredProcess) throw new Error('Declared fixture process missing');
    const [serviceA] = resolveProcessWireServices(
      { releaseRoot: ctxA.releaseRoot, allowPriorManifestKey: true },
      declaredProcess,
    );
    if (!serviceA) throw new Error('Prior wire service missing');
    const socketA = wireServiceSocketPath({
      sha: shaA,
      stateRoot: stand.stateRoot,
      process: 'fixture-api',
      service: serviceA,
    });
    const generationA = createRuntimeGeneration(ctxA, 'fixture-api');
    const outputsA = await hashOutputTrees(ctxA.releaseRoot, ['wire'], {
      project: stand.project,
    });
    const priorEnvA = {
      PRIOR_RELEASE_SHA: shaA,
      PRIOR_RELEASE_ROOT: ctxA.releaseRoot,
      PRIOR_RELEASE_STATE_ROOT: stand.stateRoot,
      API_PORT: '3066',
      CAMPAIGN_SOCKET: socketA,
    };
    const bindingA: ReleaseProcessBinding = {
      sha: shaA,
      releaseRoot: ctxA.releaseRoot,
      outputs: outputsA,
      runtimeGeneration: generationA,
      releaseEnvironment: priorEnvA,
    };
    await writeFile(
      path.join(ctxA.releaseRoot, '.release.json'),
      JSON.stringify({
        sha: shaA,
        runtimeGenerations: { 'fixture-api': generationA },
        processActivation: { bindings: { 'fixture-api': bindingA } },
      }),
    );

    // Start release A directly in PM2 with ONLY PRIOR_RELEASE_* (no DEVKIT_RELEASE_*) and publish its Wire service.
    const [wireA] = await generationWireServices(ctxA, 'fixture-api', bindingA);
    if (!wireA) throw new Error('Prior generation wire service missing');
    await prepareWireServiceSocket(wireA);
    const launchA = pm2Launch(generationA.boot);
    const ecoFile = path.join(stand.stateRoot, 'prior-ecosystem.json');
    await writeFile(
      ecoFile,
      JSON.stringify({
        apps: [
          {
            ...PM2_LOG_WRITER_CONFIGURATION,
            ...pm2RestartPolicy(generationA.process.restart),
            name: 'fixture-api',
            script: launchA.script,
            args: launchA.args,
            interpreter: launchA.interpreter,
            cwd: generationA.boot.cwd,
            kill_timeout: generationA.process.stopTimeoutMs,
            out_file: path.join(stand.stateRoot, generationA.process.logs.out),
            error_file: path.join(stand.stateRoot, generationA.process.logs.error),
            log_file: path.join(stand.stateRoot, generationA.process.logs.combined),
            env: priorEnvA,
          },
        ],
      }),
    );
    await pm2(['start', ecoFile]);
    await waitForWireSocket(wireA.socketPath);
    const publishedA = await stand.driver.publish(wireA, [wireA.fence]);
    expect(publishedA.status).toBe('published');
    expect(await stand.readDeclaration()).toContain(socketA);

    // Inspect and plan: release A is authenticated with definitionCanonical=true, yet forces reconcile.
    const before = await stand.supervisor.inspect(ctxB);
    expect(before['fixture-api']?.releaseSha).toBe(shaA);
    expect(before['fixture-api']?.definitionCanonical).toBe(true);
    expect(before['fixture-api']?.releaseEnvironment).toEqual(priorEnvA);

    // Prepare candidate B with canonical `stitchdevkit.wireService` and `DEVKIT_RELEASE_*`.
    await mkdir(path.join(ctxB.releaseRoot, 'wire/.wire'), { recursive: true });
    await installWireKit(ctxB.releaseRoot, 'stitchdevkit');
    await writeFile(path.join(ctxB.releaseRoot, 'wire/app.js'), WIRE_SERVER_APP);
    await writeFile(
      path.join(ctxB.releaseRoot, 'wire/.wire/fixture.campaigns.json'),
      JSON.stringify(wireDescriptor('2', 'fixture.campaigns')),
    );
    const [serviceB] = resolveProcessWireServices(
      { releaseRoot: ctxB.releaseRoot },
      declaredProcess,
    );
    if (!serviceB) throw new Error('Canonical wire service missing');
    const socketB = wireServiceSocketPath({
      sha: shaB,
      stateRoot: stand.stateRoot,
      process: 'fixture-api',
      service: serviceB,
    });
    const generationB = createRuntimeGeneration(ctxB, 'fixture-api');
    const outputsB = await hashOutputTrees(ctxB.releaseRoot, ['wire'], {
      project: stand.project,
    });
    const canonicalEnvB = {
      DEVKIT_RELEASE_SHA: shaB,
      DEVKIT_RELEASE_ROOT: ctxB.releaseRoot,
      DEVKIT_RELEASE_STATE_ROOT: stand.stateRoot,
      API_PORT: '3066',
      CAMPAIGN_SOCKET: socketB,
    };
    const bindingB: ReleaseProcessBinding = {
      sha: shaB,
      releaseRoot: ctxB.releaseRoot,
      outputs: outputsB,
      runtimeGeneration: generationB,
      releaseEnvironment: canonicalEnvB,
    };
    await writeFile(
      path.join(ctxB.releaseRoot, '.release.json'),
      JSON.stringify({
        sha: shaB,
        runtimeGenerations: { 'fixture-api': generationB },
      }),
    );

    const plan = await stand.supervisor.plan(ctxB, {
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: ['fixture-api'],
      bindings: { 'fixture-api': bindingB },
    });
    expect(plan['fixture-api']).toEqual({
      action: 'reconcile',
      reason: 'definition-drift',
    });

    let switched = false;
    const result = await stand.supervisor.activate(ctxB, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      before,
      bindings: { 'fixture-api': bindingB },
      async switchCurrent() {
        switched = true;
      },
    });
    expect(switched).toBe(true);
    expect(result.after['fixture-api']?.releaseSha).toBe(shaB);
    expect(result.after['fixture-api']?.definitionCanonical).toBe(true);
    expect(result.after['fixture-api']?.releaseEnvironment).toEqual(canonicalEnvB);
    expect(
      result.operations?.find((op) => op.id === 'inspect')?.predecessorStopTimeouts?.[0],
    ).toMatchObject({
      name: 'fixture-api',
      releaseSha: shaA,
      effectiveTimeoutMs: 4000,
      requiredTimeoutMs: 4000,
      verdict: 'accepted',
    });

    // Wire declaration now points exclusively to release B's socket, and assertHealthy passes.
    const declarationB = await stand.readDeclaration();
    expect(declarationB).toContain(socketB);
    expect(declarationB).not.toContain(socketA);

    const evidence = ProcessActivationEvidenceSchema.parse({
      schemaVersion: 1,
      planDigest: 'c'.repeat(64),
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      bindings: { 'fixture-api': bindingB },
      before,
      after: result.after,
      operations: result.operations ?? [],
      activatedAt: new Date().toISOString(),
    });
    await stand.supervisor.assertHealthy(ctxB, { evidence });

    // Confirm the live PM2 row carries DEVKIT_RELEASE_* and no PRIOR_RELEASE_* leftovers.
    const jlist = await runStageCommand({
      command: 'pm2',
      args: ['jlist'],
      cwd: '/',
      descendants: 'terminate-after-leader',
      timeoutMs: 10000,
      output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
    });
    const rows = z
      .array(z.looseObject({ name: z.string(), pm2_env: z.looseObject({}) }))
      .parse(JSON.parse(jlist.stdout));
    const live = rows.find((row) => row.name === 'fixture-api');
    expect(live?.pm2_env.DEVKIT_RELEASE_SHA).toBe(shaB);
    expect(live?.pm2_env.PRIOR_RELEASE_SHA).toBeUndefined();

    // Rolling back to retained prior-prefix release A restores PRIOR_RELEASE_* and its Wire socket.
    await writeFile(
      path.join(ctxB.releaseRoot, '.release.json'),
      JSON.stringify({
        sha: shaB,
        runtimeGenerations: { 'fixture-api': generationB },
        processActivation: { bindings: { 'fixture-api': bindingB } },
      }),
    );
    const ctxRollbackA: ReleaseProcessContext = {
      ...ctxA,
      activation: {
        purpose: 'rollback',
        sha: shaA,
        invocationId: '00000000-0000-4000-8000-000000000001',
        attemptId: '00000000-0000-4000-8000-000000000002',
        activationId: '00000000-0000-4000-8000-000000000003',
      },
    };
    const beforeRollback = await stand.supervisor.inspect(ctxRollbackA);
    let rollbackSwitched = false;
    const rollbackResult = await stand.supervisor.activate(ctxRollbackA, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      before: beforeRollback,
      bindings: { 'fixture-api': bindingA },
      async switchCurrent() {
        rollbackSwitched = true;
      },
    });
    expect(rollbackSwitched).toBe(true);
    expect(rollbackResult.after['fixture-api']?.releaseSha).toBe(shaA);
    expect(rollbackResult.after['fixture-api']?.releaseEnvironment).toEqual(priorEnvA);
    expect(await stand.readDeclaration()).toContain(socketA);
    const rollbackEvidence = ProcessActivationEvidenceSchema.parse({
      schemaVersion: 1,
      planDigest: 'd'.repeat(64),
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      bindings: { 'fixture-api': bindingA },
      before: beforeRollback,
      after: rollbackResult.after,
      operations: rollbackResult.operations ?? [],
      activatedAt: new Date().toISOString(),
    });
    await stand.supervisor.assertHealthy(ctxRollbackA, { evidence: rollbackEvidence });
  } finally {
    await pm2(['delete', 'all']);
  }
}, 45000);

test('negative control: prior-prefix PM2 row without matching retained .release.json is refused before Wire or stop', async () => {
  const stand = await createPriorStand();
  const shaA = 'c'.repeat(40);
  const shaB = 'd'.repeat(40);
  const ctxA = stand.context(shaA);
  const ctxB = stand.context(shaB);

  try {
    await mkdir(path.join(ctxA.releaseRoot, 'wire'), { recursive: true });
    await writeFile(
      path.join(ctxA.releaseRoot, 'wire/app.js'),
      'setInterval(() => {}, 1000);\n',
    );
    const generationA = createRuntimeGeneration(ctxA, 'fixture-api');
    const launchA = pm2Launch(generationA.boot);
    const ecoFile = path.join(stand.stateRoot, 'unproven-ecosystem.json');
    await writeFile(
      ecoFile,
      JSON.stringify({
        apps: [
          {
            ...PM2_LOG_WRITER_CONFIGURATION,
            ...pm2RestartPolicy(generationA.process.restart),
            name: 'fixture-api',
            script: launchA.script,
            args: launchA.args,
            interpreter: launchA.interpreter,
            cwd: generationA.boot.cwd,
            kill_timeout: generationA.process.stopTimeoutMs,
            out_file: path.join(stand.stateRoot, generationA.process.logs.out),
            error_file: path.join(stand.stateRoot, generationA.process.logs.error),
            log_file: path.join(stand.stateRoot, generationA.process.logs.combined),
            env: {
              PRIOR_RELEASE_SHA: shaA,
              PRIOR_RELEASE_ROOT: ctxA.releaseRoot,
              PRIOR_RELEASE_STATE_ROOT: stand.stateRoot,
            },
          },
        ],
      }),
    );
    await pm2(['start', ecoFile]);
    await expect(stand.supervisor.inspect(ctxB)).rejects.toThrow(
      'Historical runtime generation is unproven',
    );
  } finally {
    await pm2(['delete', 'all']);
  }
}, 30000);
