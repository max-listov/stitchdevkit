import { afterEach, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { getReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import { createGenerationWireServiceDriver } from '../src/node/service/generation-driver.ts';
import {
  type WireAgentDeclarations,
  type WireAgentReader,
  type WireAgentSnapshot,
  wireAgentFact,
} from '../src/node/service/wire-agent-state.ts';
import {
  generationWireServices,
  prepareWireServiceSocket,
} from '../src/node/service/wire-service-generation.ts';
import { readWireServiceStatus } from '../src/node/service/wire-service-status.ts';
import { createWireStand, WIRE } from './fixtures/pm2-wire-stand.ts';
import { fakeWireAgent } from './fixtures/wire-agent-fake.ts';
import { declareArgs, node, POLICY, run, SERVICE } from './fixtures/wire-service-node.ts';

const REFUSAL = String.raw`binding.endpointPath: must match /^\/[a-zA-Z0-9/_-]+$/`;

const declarations = (
  patch: Partial<WireAgentDeclarations> = {},
): WireAgentDeclarations => ({ descriptors: [], refused: [], lanes: [], ...patch });

test('the agent fact is the agent state of the file, the reason it gave, and unknown when it could not be asked', () => {
  const file = '/services/a.json';
  const entry = (
    state: WireAgentDeclarations['descriptors'][number]['state'],
    detail: string | null,
  ) => ({ path: file, state, service: 'a.b', callers: 1, detail });
  const fact = (snapshot: Parameters<typeof wireAgentFact>[0]) =>
    wireAgentFact(snapshot, file);
  const read = (patch: Partial<WireAgentDeclarations>): WireAgentSnapshot => ({
    kind: 'read',
    declarations: declarations(patch),
  });
  expect(fact(read({ descriptors: [entry('loaded', null)] }))).toEqual({
    agent: 'loaded',
  });
  expect(fact(read({ descriptors: [entry('invalid', REFUSAL)] }))).toEqual({
    agent: 'invalid',
    agentDetail: REFUSAL,
  });
  expect(fact(read({ descriptors: [entry('missing', 'ENOENT')] }))).toEqual({
    agent: 'missing',
    agentDetail: 'ENOENT',
  });
  expect(
    fact(read({ descriptors: [entry('unrecognized', 'new loading phase')] })),
  ).toEqual({ agent: 'unknown', agentDetail: 'new loading phase' });
  expect(
    fact(
      read({
        refused: [
          { path: file, service: 'a.b', detail: 'outside the service namespaces' },
        ],
      }),
    ),
  ).toEqual({ agent: 'refused', agentDetail: 'outside the service namespaces' });
  expect(
    fact(read({ descriptors: [{ ...entry('loaded', null), path: '/other.json' }] })),
  ).toMatchObject({ agent: 'absent' });
  expect(fact({ kind: 'unavailable', reason: 'ECONNREFUSED' })).toEqual({
    agent: 'unknown',
    agentDetail: 'ECONNREFUSED',
  });
});

test('the status says what the agent did with a declaration: loaded, refused with its reason, or unknown when it cannot answer', async () => {
  const n = await node();
  try {
    await n.writeProfile(POLICY, {
      releaseLifecycleTopic: 'release.fixture.lifecycle',
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        socketPath: '/run/fixture-wire-agent.sock',
      },
    });
    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: n.root });
    const profile = await readHostAppsProfile({ profileFile: paths.profileFile });
    const status = async (agent: WireAgentReader) => {
      const answer = await readWireServiceStatus({
        profile,
        paths,
        targetRoot: n.root,
        agent,
      });
      if (answer.status !== 'read') throw new Error('status not read');
      const [service] = answer.services;
      if (!service) throw new Error('service missing');
      return service;
    };

    const refused = new Map([[SERVICE, REFUSAL]]);
    const asked: string[] = [];
    const loaded = fakeWireAgent({ configFile: n.wire });
    expect(
      await status((socket) => {
        asked.push(socket);
        return loaded(socket);
      }),
    ).toMatchObject({ agent: 'loaded', inNodeConfig: true, socket: 'listening' });
    expect(asked).toEqual(['/run/fixture-wire-agent.sock']);

    /* Written, listed and listening: the three facts that used to read as healthy. */
    const rejected = await status(fakeWireAgent({ configFile: n.wire, refused }));
    expect(rejected).toMatchObject({
      agent: 'invalid',
      agentDetail: REFUSAL,
      inNodeConfig: true,
      descriptor: 'present',
      socket: 'listening',
    });

    expect(
      await status(async () => {
        throw new Error('Local Wire transport failed');
      }),
    ).toMatchObject({ agent: 'unknown', agentDetail: 'Local Wire transport failed' });
  } finally {
    n.listener.stop(true);
  }
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

async function publishedService() {
  const f = await createWireStand();
  const candidate = await f.candidate('a'.repeat(40));
  const [binding] = await generationWireServices(
    candidate.context,
    'fixture-api',
    candidate.binding,
  );
  if (!binding) throw new Error('Binding missing');
  await prepareWireServiceSocket(binding);
  const server = createServer((connection) => connection.end());
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(binding.socketPath, resolve);
  });
  await chmod(binding.socketPath, 0o600);
  await f.driver.publish(binding, [binding.fence]);
  return { f, binding };
}

test('a service is healthy only when the agent loaded it, and the agent reason is the failure', async () => {
  const { f, binding } = await publishedService();
  await f.driver.assertPublished(binding);

  f.refuseDeclaration(WIRE.id, REFUSAL);
  const failure = await f.driver.assertPublished(binding).catch((error) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(
    `wire-service-publication-unhealthy: ${WIRE.id}: the wire agent reports invalid: ${REFUSAL}`,
  );

  f.refuseDeclaration(WIRE.id, null);
  await f.driver.assertPublished(binding);
});

test('an agent that cannot be asked leaves the service unhealthy, never a quiet success', async () => {
  const { f, binding } = await publishedService();
  const driver = createGenerationWireServiceDriver(
    { nodeProfileFile: f.owned.paths.profileFile },
    {
      node: async () => f.owned,
      agent: async () => {
        throw new Error('ECONNREFUSED');
      },
      loadWaitMs: 0,
      agentPollMs: 0,
    },
  );
  await expect(driver.assertPublished(binding)).rejects.toThrow(
    'the wire agent reports unknown: ECONNREFUSED',
  );
});

test('a declaration written a moment ago is waited for until the agent loads it, and no longer than the wait', async () => {
  const { f, binding } = await publishedService();
  let polls = 0;
  const loaded = fakeWireAgent({
    configFile: path.join(f.owned.targetRoot, 'etc/wire.json'),
  });
  const refusing = fakeWireAgent({
    configFile: path.join(f.owned.targetRoot, 'etc/wire.json'),
    refused: new Map([[WIRE.id, 'not yet']]),
  });
  const driver = (loadWaitMs: number, loadsAfter: number) =>
    createGenerationWireServiceDriver(
      { nodeProfileFile: f.owned.paths.profileFile },
      {
        node: async () => f.owned,
        agent: (socket) => (++polls > loadsAfter ? loaded(socket) : refusing(socket)),
        loadWaitMs,
        agentPollMs: 0,
      },
    );
  polls = 0;
  await driver(5_000, 2).assertPublished(binding);
  expect(polls).toBe(3);

  polls = 0;
  const started = Date.now();
  await expect(
    driver(600, Number.POSITIVE_INFINITY).assertPublished(binding),
  ).rejects.toThrow('the wire agent reports invalid: not yet');
  expect(Date.now() - started).toBeGreaterThanOrEqual(600);
  expect(polls).toBeGreaterThan(1);
});

test('a declaration rewritten a moment ago is not loaded until the agent has re-read it once', async () => {
  const { f, binding } = await publishedService();
  const file = path.join(f.owned.paths.serviceRoot, `${binding.service.id}.json`);
  const loaded = fakeWireAgent({
    configFile: path.join(f.owned.targetRoot, 'etc/wire.json'),
  });
  const driver = (loadWaitMs: number) =>
    createGenerationWireServiceDriver(
      { nodeProfileFile: f.owned.paths.profileFile },
      { node: async () => f.owned, agent: loaded, loadWaitMs, agentPollMs: 400 },
    );
  /* The agent answers `loaded` at once, as it would for the declaration this write replaced. */
  const now = new Date();
  await utimes(file, now, now);
  await expect(driver(150).assertPublished(binding)).rejects.toThrow(
    'the wire agent has not re-read the declaration since it was written',
  );
  await utimes(file, now, now);
  const started = Date.now();
  await driver(2_000).assertPublished(binding);
  expect(Date.now() - now.getTime()).toBeGreaterThanOrEqual(400);
  expect(Date.now() - started).toBeLessThan(2_000);
});

test('a service asked for by its kit is published and loaded as the one it resolves to', async () => {
  const f = await createWireStand();
  const sha = 'c'.repeat(40);
  const kit = path.join(f.runtimeRoot, 'releases', sha, 'node_modules', 'fixture-kit');
  await mkdir(kit, { recursive: true });
  await writeFile(path.join(kit, 'describe.js'), '');
  await writeFile(
    path.join(kit, 'package.json'),
    JSON.stringify({
      name: 'fixture-kit',
      version: '1.0.0',
      bin: { 'fixture-kit': './describe.js' },
      stitchdevkit: {
        wireService: {
          serviceSuffix: 'api',
          endpointPath: '/wire',
          socketEnvironment: 'FIXTURE_WIRE_SOCKET',
          descriptor: { bin: 'fixture-kit', args: ['{projectId}', '{out}'] },
        },
      },
    }),
  );
  const [declared] = f.project.processes;
  if (!declared) throw new Error('fixture process missing');
  const declaration = defineReleaseProject({
    ...f.project,
    processes: [
      { ...declared, wireServices: [{ kit: 'fixture-kit', projectId: 'fixture' }] },
    ],
  });
  const candidate = await f.candidate(sha, '1', declaration);
  const [binding] = await generationWireServices(
    candidate.context,
    'fixture-api',
    candidate.binding,
  );
  if (!binding) throw new Error('Binding missing');
  expect(binding.service).toEqual({
    ...WIRE,
    descriptor: 'wire/.wire/fixture.api.json',
  });
  const environment = getReleaseProcessBindingEnvironment(declaration, 'fixture-api', {
    sha,
    releaseRoot: candidate.context.releaseRoot,
    stateRoot: candidate.context.stateRoot,
  });
  expect(environment.FIXTURE_WIRE_SOCKET).toBe(binding.socketPath);
  await prepareWireServiceSocket(binding);
  const server = createServer((connection) => connection.end());
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(binding.socketPath, resolve);
  });
  await chmod(binding.socketPath, 0o600);
  await f.driver.publish(binding, [binding.fence]);
  await f.driver.assertPublished(binding);
  expect(JSON.parse(await f.readDeclaration()).binding).toMatchObject({
    service: 'fixture.api',
    endpointPath: '/wire',
    socketPath: binding.socketPath,
  });
  expect(await readFile(binding.descriptorFile, 'utf8')).toContain(
    '"service":"fixture.api"',
  );
});
