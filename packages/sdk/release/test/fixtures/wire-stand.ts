import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../../src/adapters/index.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { resolveProcessWireServices } from '../../src/contract/wire-kit.ts';
import type { WireService } from '../../src/contract/wire-service-contract.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { wireServiceProcesses } from '../../src/engine/wire-kit-descriptors.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { createReleaseFixture } from '../project-fixture.ts';
import { boundReleaseProject } from './bound-release-project.ts';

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

const wireApp = `
const net = require('node:net');
process.umask(0o077);
const sockets = [process.env.FIXTURE_WIRE_SOCKET].filter(Boolean);
const servers = sockets.map(socket => net.createServer(connection => connection.on('data', () => process.exit(9))).listen(socket));
process.on('SIGTERM', () => {
  if (servers.length === 0) process.exit(0);
  let left = servers.length;
  for (const server of servers) server.close(() => { if (--left === 0) process.exit(0); });
});
setInterval(() => {}, 1000);
`;

const roots = temporaryRoots();
export async function createWireStand(app = wireApp) {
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
  const supervisor = createSystemdSupervisor({
    processes: {
      'fixture-api': {
        unit: 'fixture-api.service',
        boot: {
          launcher: process.execPath,
          user: 'fixture',
          group: 'fixture',
          wireServices: [WIRE],
          probe: { kind: 'application-state', timeoutMs: 1_000 },
        },
      },
    },
  });
  const project = boundReleaseProject({
    ...fixture.project,
    runtimeRoot,
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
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
    const wireOwners = wireServiceProcesses(declaration);
    for (const declaredProcess of wireOwners) {
      const expression = resolveProcessWireServices(ctx, declaredProcess)
        .map((service) => `process.env[${JSON.stringify(service.socketEnvironment)}]`)
        .join(', ');
      await writeFile(
        path.join(ctx.releaseRoot, declaredProcess.executable),
        app.replace('process.env.FIXTURE_WIRE_SOCKET', expression),
      );
    }
    for (const service of wireOwners.flatMap((process) =>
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
  return {
    ...fixture,
    runtimeRoot,
    project,
    supervisor,
    owned,
    context,
    candidate,
    readDeclaration: () =>
      readFile(path.join(paths.serviceRoot, `${WIRE.id}.json`), 'utf8'),
  };
}
