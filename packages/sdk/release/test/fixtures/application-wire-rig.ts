import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createWireClient } from '@stitchwire/client';
import { writeFileExactMode } from 'stitchdevkit';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../../test/fixtures/until.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { readWireServiceStatus } from '../../src/node/service/wire-service-status.ts';
import {
  ApplicationWireResultSchema,
  applicationWireDescriptor,
} from './application-wire-contract.ts';
import { createWireStand, WIRE } from './pm2-wire-stand.ts';

const roots = temporaryRoots();
export async function createApplicationWireRig() {
  const root = await roots.forSockets('wire-accept-');
  const built = await Bun.build({
    entrypoints: [path.join(import.meta.dir, 'application-wire-owner.ts')],
    target: 'bun',
    format: 'esm',
    minify: false,
  });
  if (!built.success || !built.outputs[0])
    throw new Error(`Wire owner build failed: ${built.logs.join('; ')}`);
  const f = await createWireStand(await built.outputs[0].text());
  const token = crypto.randomUUID() + crypto.randomUUID();
  const reservation = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(null),
  });
  const port = reservation.port;
  if (!port) throw new Error('broker port missing');
  const broker = path.join(root, 'broker.json');
  await writeFileExactMode(
    broker,
    JSON.stringify({
      host: '127.0.0.1',
      port,
      nodes: ['fixture-node', 'fixture-reader'].map((id) => ({
        id,
        tokenSha256s: [createHash('sha256').update(token).digest('hex')],
      })),
      serviceNamespaces: { 'fixture-node': ['fixture.'] },
      auditPath: path.join(root, 'audit.jsonl'),
    }),
    { mode: 0o600 },
  );
  const nodeFiles: string[] = [];
  for (const nodeId of ['fixture-node', 'fixture-reader']) {
    const file =
      nodeId === 'fixture-node'
        ? path.join(f.owned.targetRoot, 'etc/wire.json')
        : path.join(root, 'reader.json');
    await writeFileExactMode(
      file,
      JSON.stringify({
        nodeId,
        agentSocket: path.join(root, `${nodeId}.sock`),
        brokers: [{ id: 'local', url: `http://127.0.0.1:${port}`, token }],
        services: {
          bindings: [],
          grants: [],
          namespaces: nodeId === 'fixture-node' ? ['fixture.'] : [],
          descriptors: [],
        },
      }),
      { mode: 0o600 },
    );
    nodeFiles.push(file);
  }
  const controller = new AbortController();
  reservation.stop(true);
  const workers = [['broker', broker], ...nodeFiles.map((file) => ['agent', file])].map(
    ([command, file]) => {
      if (!command || !file) throw new Error('Wire fixture launch incomplete');
      return runProcess(['stitchwire', command, '--config', file], process.cwd(), {
        signal: controller.signal,
        timeoutMs: 180_000,
      });
    },
  );
  const client = createWireClient({
    socketPath: path.join(root, 'fixture-reader.sock'),
    timeoutMs: 10_000,
  });
  const nodeSocket = path.join(root, 'fixture-node.sock');
  const intruder = createWireClient({ socketPath: nodeSocket, timeoutMs: 10_000 });
  const nodeAgent = createWireClient({ socketPath: nodeSocket, timeoutMs: 10_000 });
  async function close() {
    client.close();
    intruder.close();
    nodeAgent.close();
    controller.abort();
    await Promise.allSettled(workers);
  }
  try {
    await untilRead(
      async () => {
        try {
          return await client.status();
        } catch {
          return null;
        }
      },
      (state) =>
        state?.connected === true &&
        state.nodes.some((node) => node.nodeId === 'fixture-node' && node.online),
      20_000,
      'isolated Wire reader and serving node connected',
    );
  } catch (cause) {
    await close();
    const outcomes = await Promise.all(workers);
    throw new Error(
      `Wire fixture start: ${outcomes.map((one) => one.stderr).join('; ')}`,
      { cause },
    );
  }
  async function candidate(sha: string, revision: string) {
    const candidate = await f.candidate(sha, revision);
    const descriptorFile = path.join(candidate.context.releaseRoot, WIRE.descriptor);
    await writeFile(descriptorFile, JSON.stringify(applicationWireDescriptor(revision)));
    // The descriptor is part of the immutable output tree, so seal after writing it.
    candidate.binding.outputs = await hashOutputTrees(
      candidate.context.releaseRoot,
      ['wire'],
      { project: f.project },
    );
    await mkdir(path.join(f.runtimeRoot, 'state'), { recursive: true });
    return candidate;
  }
  const invoke = (revision: string, operation = 'status', caller = client) =>
    caller.invokeService({
      to: 'fixture-node',
      service: WIRE.id,
      revision,
      operation,
      payload: '{}',
      timeoutMs: 1000,
    });
  async function ready(revision: string) {
    const answer = await untilRead(
      () => invoke(revision),
      (answer) =>
        answer.outcome.status === 'response' && answer.outcome.httpStatus === 200,
      20_000,
      `Wire service revision ${revision} available`,
    );
    if (answer.outcome.status !== 'response') throw new Error('Wire response missing');
    return ApplicationWireResultSchema.parse(JSON.parse(answer.outcome.payload));
  }
  /** The serving node's agent has the declaration file in this state, as its own `status()` reports it. */
  async function agentDeclaration(file: string, state: 'loaded' | 'invalid') {
    const entry = await untilRead(
      async () =>
        (await nodeAgent.status()).services.declarations.descriptors.find(
          (candidate) => candidate.path === file,
        ),
      (candidate) => candidate?.state === state,
      20_000,
      `Wire agent reports ${file} ${state}`,
    );
    if (!entry) throw new Error('Wire agent entry missing');
    return entry;
  }
  /** What `node-wire-service-status` reports on the serving node, asking its real agent. */
  async function devkitStatus() {
    const wireServices = f.owned.profile.wireServices;
    if (!wireServices) throw new Error('Wire fixture profile has no wireServices');
    const status = await readWireServiceStatus({
      ...f.owned,
      profile: {
        ...f.owned.profile,
        releaseLifecycleTransport: {
          kind: 'stitchwire-events/v1',
          socketPath: nodeSocket,
          timeoutMs: 1_000,
          maxConcurrentNotifications: 8,
        },
      },
    });
    if (status.status !== 'read') throw new Error('Wire fixture status not read');
    return status.services;
  }
  return { f, candidate, invoke, ready, close, intruder, agentDeclaration, devkitStatus };
}

export async function withApplicationWireRig(
  action: (rig: Awaited<ReturnType<typeof createApplicationWireRig>>) => Promise<void>,
) {
  const rig = await createApplicationWireRig();
  try {
    await action(rig);
  } finally {
    await rig.close();
  }
}
