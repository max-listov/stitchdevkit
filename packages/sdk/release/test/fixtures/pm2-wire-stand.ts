import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { resolveProcessWireServices } from '../../src/contract/wire-kit.ts';
import type { WireService } from '../../src/contract/wire-service-contract.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import {
  createGenerationWireServiceDriver,
  type GenerationWireServiceDriver,
} from '../../src/node/service/generation-driver.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { createReleaseFixture } from '../project-fixture.ts';
import { fakeWireAgent } from './wire-agent-fake.ts';

export const WIRE: WireService = {
  id: 'fixture.api',
  descriptor: 'wire/descriptor.json',
  endpointPath: '/wire',
  socketEnvironment: 'FIXTURE_WIRE_SOCKET',
};
export function wireDescriptor(revision = '1', service = WIRE.id) {
  return {
    service,
    revision,
    maxInflight: 1,
    operations: [
      {
        id: 'status',
        path: '/status',
        effect: 'read',
        response: { kind: 'unary' },
        limits: { requestBytes: 1024, responseBytes: 1024, timeoutMs: 1000 },
      },
    ],
  };
}

export const wireApp = `
const fs = require('node:fs');
const net = require('node:net');
process.umask(0o077);
const sockets = [process.env.FIXTURE_WIRE_SOCKET, process.env.FIXTURE_EXTRA_SOCKET].filter(Boolean);
const servers = sockets.map(socket => net.createServer(connection => connection.on('data', () => process.exit(9))).listen(socket));
let closing = false;
process.on('SIGINT', () => {
  if (closing) return;
  closing = true;
  if (servers.length === 0) process.exit(0);
  let left = servers.length;
  for (const server of servers) server.close(() => { if (--left === 0) process.exit(fs.existsSync(process.env.DEVKIT_RELEASE_STATE_ROOT + '/bad-exit') ? 7 : 0); });
});
setInterval(() => {}, 1000);
`;

const roots = temporaryRoots();
export async function createWireStand(app = wireApp) {
  const fixture = await createReleaseFixture();
  // Native AF_UNIX sockets need a short real root even when the runner nests its scratch.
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
  const refusedByAgent = new Map<string, string>();
  const agent = fakeWireAgent({
    configFile: path.join(targetRoot, 'etc/wire.json'),
    refused: refusedByAgent,
  });
  let failService: string | null = null;
  const real = createGenerationWireServiceDriver(
    { nodeProfileFile: paths.profileFile },
    { node: async () => owned, agent, loadWaitMs: 0, agentPollMs: 0 },
  );
  const driver: GenerationWireServiceDriver = {
    ...real,
    async publish(binding, allowed) {
      if (binding.service.id === failService)
        throw new Error('fixture-publication-failure');
      return real.publish(binding, allowed);
    },
  };
  const supervisor = createPm2Supervisor({ wireServiceDriver: driver });
  const project = defineReleaseProject({
    ...fixture.project,
    runtimeRoot,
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
        stateRootEnv: ['RUNTIME_DATA_ROOT'],
        stopTimeoutMs: 2000,
        wireServices: [WIRE],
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
  const context = (sha: string, declaration = project): ReleaseProcessContext => ({
    project: declaration,
    sha,
    releaseRoot: path.join(runtimeRoot, 'releases', sha),
    stateRoot,
    currentLink: path.join(runtimeRoot, 'current'),
    nodeProfileFile: paths.profileFile,
  });
  async function candidate(sha: string, revision = '1', declaration = project) {
    const ctx = context(sha, declaration);
    await mkdir(path.join(ctx.releaseRoot, 'wire'), { recursive: true });
    for (const declaredProcess of declaration.processes) {
      const expression = resolveProcessWireServices(ctx, declaredProcess)
        .map((service) => `process.env[${JSON.stringify(service.socketEnvironment)}]`)
        .join(', ');
      await writeFile(
        path.join(ctx.releaseRoot, declaredProcess.executable),
        app.replace(
          'process.env.FIXTURE_WIRE_SOCKET, process.env.FIXTURE_EXTRA_SOCKET',
          expression,
        ),
      );
    }
    for (const service of declaration.processes.flatMap((process) =>
      resolveProcessWireServices(ctx, process),
    )) {
      const file = path.join(ctx.releaseRoot, service.descriptor);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(wireDescriptor(revision, service.id)));
    }
    const binding: ReleaseProcessBinding = {
      sha,
      releaseRoot: ctx.releaseRoot,
      runtimeGeneration: createRuntimeGeneration(ctx, 'fixture-api'),
      outputs: await hashOutputTrees(ctx.releaseRoot, ['wire'], { project: declaration }),
    };
    return { context: ctx, binding };
  }
  async function save(binding: ReleaseProcessBinding) {
    await writeFile(
      path.join(binding.releaseRoot, '.release.json'),
      JSON.stringify({
        sha: binding.sha,
        runtimeGenerations: { 'fixture-api': binding.runtimeGeneration },
        processActivation: { bindings: { 'fixture-api': binding } },
      }),
    );
  }
  async function commit(revision: string) {
    await mkdir(path.join(fixture.publisherRoot, 'wire'), { recursive: true });
    await writeFile(path.join(fixture.publisherRoot, 'wire/app.js'), wireApp);
    await writeFile(
      path.join(fixture.publisherRoot, WIRE.descriptor),
      JSON.stringify(wireDescriptor(revision)),
    );
    await git(fixture.publisherRoot, 'add', 'wire');
    await git(fixture.publisherRoot, 'commit', '-m', `fixture Wire ${revision}`);
    await git(fixture.publisherRoot, 'push');
    return git(fixture.publisherRoot, 'rev-parse', 'HEAD');
  }
  return {
    ...fixture,
    runtimeRoot,
    project,
    supervisor,
    driver,
    owned,
    context,
    candidate,
    save,
    commit,
    failPublication(service: string | null) {
      failService = service;
    },
    /** The agent refuses this service's declaration, with this reason, until `null`. */
    refuseDeclaration(service: string, detail: string | null) {
      if (detail === null) refusedByAgent.delete(service);
      else refusedByAgent.set(service, detail);
    },
    readDeclaration: () =>
      readFile(path.join(paths.serviceRoot, `${WIRE.id}.json`), 'utf8'),
  };
}
